'use strict';

const { assertWindowsPrivatePath, protectNewDirectory, writeNewPrivateFile } = require('./renewal-private-storage');

const fs = require('node:fs');
const path = require('node:path');

const {
  Wallet,
  getAddress,
  verifyTypedData
} = require('ethers');

const {
  typedDataFor
} = require('./validator-reward-authorization');

const AUTH_MS = 72 * 60 * 60 * 1000;
const WINDOW_MS = 20 * 60 * 1000;

function securePath(file, isDirectory = false) {
  assertWindowsPrivatePath(file, isDirectory);
  const stat = fs.lstatSync(file);

  if (
    stat.isSymbolicLink() ||
    (isDirectory ? !stat.isDirectory() : !stat.isFile()) ||
    (process.platform !== 'win32' &&
      (stat.mode & 0o077) !== 0) ||
    (typeof process.getuid === 'function' &&
      stat.uid !== process.getuid())
  ) {
    throw new Error('Unsafe Validator credential path');
  }
}

function syncDirectory(directory) {
  if (process.platform === 'win32') return;

  const fd = fs.openSync(directory, 'r');

  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readCredentials(authPath, keyPath) {
  assertWindowsPrivatePath(path.dirname(authPath), true);
  assertWindowsPrivatePath(path.dirname(keyPath), true);
  securePath(authPath);
  securePath(keyPath);

  const authorization = JSON.parse(
    fs.readFileSync(authPath, 'utf8')
  );

  const privateKey = fs.readFileSync(
    keyPath, 'utf8'
  ).trim();

  return { authorization, privateKey };
}

function verifyCredentials({
  authorization,
  privateKey,
  owner,
  nodeId,
  finalizer
}) {
  if (
    authorization?.version !== 2 ||
    !authorization.delegation ||
    Object.hasOwn(authorization, 'sessionPrivateKey')
  ) {
    throw new Error('Invalid Validator authorization');
  }

  const delegation = authorization.delegation;
  const typed = typedDataFor(delegation);
  const session = new Wallet(privateKey);

  if (
    getAddress(delegation.validatorAddress) !== owner ||
    delegation.nodeId !== nodeId ||
    getAddress(delegation.finalizationContract) !== finalizer
  ) {
    throw new Error(
      'Validator wallet, node, or finalization contract mismatch'
    );
  }

  if (
    session.address !==
    getAddress(delegation.sessionAddress)
  ) {
    throw new Error(
      'Validator authorization signing-key mismatch'
    );
  }

  const recovered = getAddress(
    verifyTypedData(
      typed.domain,
      typed.types,
      typed.value,
      authorization.delegationSignature
    )
  );

  if (recovered !== owner) {
    throw new Error(
      'Validator EIP712 signature mismatch'
    );
  }

  return {
    sessionAddress: session.address,
    issuedAt: delegation.issuedAt,
    expiresAt: delegation.expiresAt,
    issuedMs: Date.parse(delegation.issuedAt),
    expiresMs: Date.parse(delegation.expiresAt)
  };
}

function currentCredentialPaths(
  directory,
  activeAuthorizationPath,
  activeKeyPath
) {
  const markerPath = path.join(
    directory,
    'active-validator-session.json'
  );

  if (!fs.existsSync(markerPath)) {
    return {
      authorizationPath:
        path.resolve(activeAuthorizationPath),
      signingKeyPath:
        path.resolve(activeKeyPath)
    };
  }

  securePath(markerPath);

  const marker = JSON.parse(
    fs.readFileSync(markerPath, 'utf8')
  );

  const sessionAddress = getAddress(
    marker.sessionAddress
  );

  const relativeDirectory = path.join(
    'renewal-sessions',
    `validator-${sessionAddress.toLowerCase()}`
  );

  if (
    marker.version !== 1 ||
    marker.tier !== 'Validator' ||
    marker.relativeDirectory !== relativeDirectory
  ) {
    throw new Error(
      'Invalid committed Validator session'
    );
  }

  const selectedDirectory = path.join(
    directory,
    relativeDirectory
  );

  securePath(selectedDirectory, true);

  const authorizationPath = path.join(
    selectedDirectory,
    'authorization.json'
  );

  const signingKeyPath = path.join(
    selectedDirectory,
    'session.key'
  );

  securePath(authorizationPath);
  securePath(signingKeyPath);

  const document = JSON.parse(
    fs.readFileSync(authorizationPath, 'utf8')
  );

  if (
    getAddress(document.delegation.sessionAddress) !==
    sessionAddress
  ) {
    throw new Error(
      'Committed Validator session identity mismatch'
    );
  }

  return { authorizationPath, signingKeyPath };
}

function writeProtected(file, value) {
  writeNewPrivateFile(file, value);
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);

  const fd = fs.openSync(file, process.platform === 'win32' ? 'r+' : 'r');

  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function stageValidatorRenewal({
  directory,
  activeAuthorizationPath,
  activeKeyPath,
  validatorAddress,
  expectedNodeId,
  canonicalNodeStaking,
  finalizationContract,
  authorization,
  sessionPrivateKey,
  nowMs = Date.now()
}) {
  if (
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0
  ) {
    throw new Error('Invalid renewal clock');
  }

  const root = path.resolve(directory);
  securePath(root, true);

  const config = JSON.parse(
    fs.readFileSync(
      path.join(root, 'operator.json'),
      'utf8'
    )
  );

  const owner = getAddress(validatorAddress);
  const staking = getAddress(canonicalNodeStaking);
  const finalizer = getAddress(finalizationContract);

  if (
    config.tier !== 'Validator' ||
    getAddress(config.operatorAddress) !== owner ||
    config.nodeIdentity?.publicId !== expectedNodeId ||
    getAddress(config.contracts.nodeStaking) !== staking
  ) {
    throw new Error(
      'Validator configuration identity mismatch'
    );
  }

  const activePaths = currentCredentialPaths(
    root,
    activeAuthorizationPath,
    activeKeyPath
  );

  const currentFiles = readCredentials(
    activePaths.authorizationPath,
    activePaths.signingKeyPath
  );

  const previous = verifyCredentials({
    ...currentFiles,
    owner,
    nodeId: expectedNodeId,
    finalizer
  });

  const renewed = verifyCredentials({
    authorization,
    privateKey: sessionPrivateKey,
    owner,
    nodeId: expectedNodeId,
    finalizer
  });

  const boundary =
    (Math.floor(nowMs / WINDOW_MS) + 1) *
    WINDOW_MS;

  if (
    previous.expiresMs <= nowMs ||
    renewed.issuedMs > nowMs ||
    renewed.issuedMs < nowMs - 300000 ||
    renewed.expiresMs - renewed.issuedMs !== AUTH_MS ||
    renewed.expiresMs <= previous.expiresMs ||
    renewed.sessionAddress === previous.sessionAddress ||
    previous.expiresMs <= boundary + 60000
  ) {
    throw new Error(
      'Validator renewal must extend a valid active 72-hour session'
    );
  }

  const pending = path.join(
    root,
    'pending-validator-renewal'
  );

  const lock = path.join(
    root,
    '.validator-renewal-staging-lock'
  );

  // Exclusive lock prevents two Electron staging operations
  // from replacing one another's pending credentials.
  fs.mkdirSync(lock, { mode: 0o700 });

  let temp = null;

  try {
    try {
      fs.lstatSync(pending);
      throw new Error(
        'Pending Validator renewal already exists'
      );
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    temp = fs.mkdtempSync(
      path.join(root, '.validator-renewal-')
    );

    protectNewDirectory(temp);

    const transition = {
      version: 1,
      chainId: 5546,
      validatorAddress: owner,
      nodeStaking: staking,
      finalizationContract: finalizer,
      handoffNotBefore:
        new Date(boundary).toISOString(),
      previousExpiresAt: previous.expiresAt,
      renewedExpiresAt: renewed.expiresAt
    };

    writeProtected(
      path.join(temp, 'authorization.json'),
      JSON.stringify(authorization, null, 2) + '\n'
    );

    writeProtected(
      path.join(temp, 'session.key'),
      sessionPrivateKey.trim() + '\n'
    );

    writeProtected(
      path.join(temp, 'transition.json'),
      JSON.stringify(transition, null, 2) + '\n'
    );

    syncDirectory(temp);

    fs.renameSync(temp, pending);
    temp = null;

    syncDirectory(root);

    return Object.freeze({
      status: 'STAGED',
      sessionAddress: renewed.sessionAddress,
      pendingDirectory: pending,
      handoffNotBefore:
        transition.handoffNotBefore,
      renewedExpiresAt: renewed.expiresAt
    });
  } finally {
    if (temp !== null) {
      fs.rmSync(temp, {
        recursive: true,
        force: true
      });
    }

    fs.rmdirSync(lock);
  }
}

module.exports = Object.freeze({
  stageValidatorRenewal
});
