'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getAddress, Wallet } = require('ethers');

const DEFINITIONS = Object.freeze({
  Operator: {
    pending: 'pending-renewal',
    key: 'signing-key',
    marker: 'active-operator-session.json'
  },
  Validator: {
    pending: 'pending-validator-renewal',
    key: 'session.key',
    marker: 'active-validator-session.json'
  }
});

function definition(tier) {
  const value = DEFINITIONS[tier];

  if (!value) {
    throw new Error('Unsupported node tier');
  }

  return value;
}

function requireSafePath(file, directory = false) {
  const stat = fs.lstatSync(file);

  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile())
  ) {
    throw new Error('Unsafe renewal storage path');
  }

  if (
    process.platform !== 'win32' &&
    (stat.mode & 0o077) !== 0
  ) {
    throw new Error('Unsafe renewal storage permissions');
  }

  if (
    typeof process.getuid === 'function' &&
    stat.uid !== process.getuid()
  ) {
    throw new Error('Renewal storage owner mismatch');
  }
}

function syncDirectory(dir) {
  if (process.platform === 'win32') return;

  const fd = fs.openSync(dir, 'r');

  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function sessionDirectoryName(tier, address) {
  return `${tier.toLowerCase()}-${getAddress(address).toLowerCase()}`;
}

function sessionPaths(directory, tier, sessionAddress) {
  const type = definition(tier);
  const name = sessionDirectoryName(tier, sessionAddress);

  const relativeDirectory = path.join(
    'renewal-sessions',
    name
  );

  const sessionDirectory = path.join(
    path.resolve(directory),
    relativeDirectory
  );

  return Object.freeze({
    relativeDirectory,
    sessionDirectory,
    authorizationPath:
      path.join(sessionDirectory, 'authorization.json'),
    signingKeyPath:
      path.join(sessionDirectory, type.key)
  });
}

function resolveSelectedSession({
  directory,
  tier,
  defaultAuthorizationPath,
  defaultSigningKeyPath
}) {
  const type = definition(tier);
  const root = path.resolve(directory);
  const marker = path.join(root, type.marker);

  if (!fs.existsSync(marker)) {
    return Object.freeze({
      selected: false,
      authorizationPath: path.resolve(
        defaultAuthorizationPath
      ),
      signingKeyPath: path.resolve(
        defaultSigningKeyPath
      )
    });
  }

  requireSafePath(marker);

  const record = JSON.parse(
    fs.readFileSync(marker, 'utf8')
  );

  const selected = sessionPaths(
    root,
    tier,
    record.sessionAddress
  );

  if (
    record.version !== 1 ||
    record.tier !== tier ||
    record.relativeDirectory !==
      selected.relativeDirectory
  ) {
    throw new Error(
      'Invalid committed renewal selection'
    );
  }

  requireSafePath(selected.sessionDirectory, true);
  requireSafePath(selected.authorizationPath);
  requireSafePath(selected.signingKeyPath);

  return Object.freeze({
    selected: true,
    sessionAddress: getAddress(record.sessionAddress),
    ...selected
  });
}

function prepareSessionSelection({
  directory,
  tier,
  ready
}) {
  const type = definition(tier);
  const root = path.resolve(directory);

  if (
    process.platform === 'win32'
  ) {
    throw new Error(
      'Windows renewal promotion requires verified ACL enforcement'
    );
  }

  if (
    ready?.status !== 'READY' ||
    typeof ready.sessionAddress !== 'string'
  ) {
    throw new Error(
      'Verified renewal handoff is required'
    );
  }

  const pending = path.join(root, type.pending);

  const sourceAuth = path.join(
    pending, 'authorization.json'
  );

  const sourceKey = path.join(
    pending, type.key
  );

  if (
    path.resolve(ready.authorizationPath) !== sourceAuth ||
    path.resolve(ready.signingKeyPath) !== sourceKey
  ) {
    throw new Error(
      'Renewal gate paths do not match pending credentials'
    );
  }

  requireSafePath(pending, true);
  requireSafePath(sourceAuth);
  requireSafePath(sourceKey);

  const selected = sessionPaths(
    root, tier, ready.sessionAddress
  );

  const sessionsRoot = path.join(
    root, 'renewal-sessions'
  );

  fs.mkdirSync(sessionsRoot, {
    recursive: true,
    mode: 0o700
  });

  fs.chmodSync(sessionsRoot, 0o700);
  requireSafePath(sessionsRoot, true);

  if (!fs.existsSync(selected.sessionDirectory)) {
    const temp = fs.mkdtempSync(
      path.join(sessionsRoot, '.prepare-')
    );

    try {
      fs.chmodSync(temp, 0o700);

      for (const [source, name] of [
        [sourceAuth, 'authorization.json'],
        [sourceKey, type.key]
      ]) {
        const target = path.join(temp, name);

        fs.copyFileSync(
          source,
          target,
          fs.constants.COPYFILE_EXCL
        );

        fs.chmodSync(target, 0o600);

        const fd = fs.openSync(target, 'r');

        try {
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      }

      syncDirectory(temp);

      fs.renameSync(
        temp,
        selected.sessionDirectory
      );

      syncDirectory(sessionsRoot);
    } catch (error) {
      fs.rmSync(temp, {
        recursive: true,
        force: true
      });

      throw error;
    }
  }

  requireSafePath(selected.sessionDirectory, true);

  for (const [source, target] of [
    [sourceAuth, selected.authorizationPath],
    [sourceKey, selected.signingKeyPath]
  ]) {
    requireSafePath(target);

    if (
      !fs.readFileSync(source).equals(
        fs.readFileSync(target)
      )
    ) {
      throw new Error(
        'Prepared renewal credentials differ from staged credentials'
      );
    }
  }

  return Object.freeze({
    tier,
    sessionAddress:
      getAddress(ready.sessionAddress),
    ...selected
  });
}

function commitSessionSelection({
  directory,
  tier,
  ready,
  prepared
}) {
  const type = definition(tier);
  const root = path.resolve(directory);

  if (
    ready?.status !== 'READY' ||
    prepared?.tier !== tier ||
    getAddress(ready.sessionAddress) !==
      prepared.sessionAddress
  ) {
    throw new Error(
      'Unverified session selection cannot be committed'
    );
  }

  const pending = path.join(root, type.pending);

  for (const [name, target] of [
    ['authorization.json', prepared.authorizationPath],
    [type.key, prepared.signingKeyPath]
  ]) {
    const source = path.join(pending, name);

    requireSafePath(source);
    requireSafePath(target);

    if (
      !fs.readFileSync(source).equals(
        fs.readFileSync(target)
      )
    ) {
      throw new Error(
        'Pending credentials changed before commit'
      );
    }
  }

  const marker = path.join(root, type.marker);

  const record = {
    version: 1,
    tier,
    sessionAddress: prepared.sessionAddress,
    relativeDirectory: prepared.relativeDirectory
  };

  const temp = path.join(
    root,
    `.${type.marker}.${process.pid}.${Date.now()}.tmp`
  );

  try {
    fs.writeFileSync(
      temp,
      JSON.stringify(record, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' }
    );

    const fd = fs.openSync(temp, 'r');

    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    fs.renameSync(temp, marker);
    syncDirectory(root);
  } finally {
    fs.rmSync(temp, { force: true });
  }

  // The committed pointer is now authoritative.
  // No heartbeat, consensus, or reward files are touched.
  return resolveSelectedSession({
    directory: root,
    tier,
    defaultAuthorizationPath:
      prepared.authorizationPath,
    defaultSigningKeyPath:
      prepared.signingKeyPath
  });
}

function clearCommittedPendingRenewal({
  directory,
  tier
}) {
  const type = definition(tier);
  const root = path.resolve(directory);
  const pending = path.join(root, type.pending);

  if (!fs.existsSync(pending)) {
    return false;
  }

  if (process.platform === 'win32') {
    throw new Error(
      'Windows renewal cleanup requires verified ACL enforcement'
    );
  }

  const selected = resolveSelectedSession({
    directory: root,
    tier,
    defaultAuthorizationPath:
      path.join(root, 'authorization.json'),
    defaultSigningKeyPath:
      path.join(root, type.key)
  });

  if (!selected.selected) {
    throw new Error(
      'Cannot clear an uncommitted renewal'
    );
  }

  requireSafePath(pending, true);

  const expectedNames = [
    'authorization.json',
    type.key,
    'transition.json'
  ].sort();

  const actualNames = fs.readdirSync(pending).sort();

  if (
    JSON.stringify(actualNames) !==
    JSON.stringify(expectedNames)
  ) {
    throw new Error(
      'Pending renewal contains unexpected files'
    );
  }

  for (const name of expectedNames) {
    requireSafePath(path.join(pending, name));
  }

  for (const [source, target] of [
    [
      path.join(pending, 'authorization.json'),
      selected.authorizationPath
    ],
    [
      path.join(pending, type.key),
      selected.signingKeyPath
    ]
  ]) {
    if (
      !fs.readFileSync(source).equals(
        fs.readFileSync(target)
      )
    ) {
      throw new Error(
        'Pending renewal does not match committed credentials'
      );
    }
  }

  const authorization = JSON.parse(
    fs.readFileSync(
      selected.authorizationPath,
      'utf8'
    )
  );

  const transition = JSON.parse(
    fs.readFileSync(
      path.join(pending, 'transition.json'),
      'utf8'
    )
  );

  const session = new Wallet(
    fs.readFileSync(
      selected.signingKeyPath,
      'utf8'
    ).trim()
  );

  if (
    session.address !== selected.sessionAddress ||
    getAddress(
      authorization.delegation.sessionAddress
    ) !== selected.sessionAddress ||
    transition.renewedExpiresAt !==
      authorization.delegation.expiresAt
  ) {
    throw new Error(
      'Committed renewal identity mismatch'
    );
  }

  const consumed = path.join(
    root,
    'renewal-sessions',
    `.consumed-${tier.toLowerCase()}-${process.pid}-${Date.now()}`
  );

  if (fs.existsSync(consumed)) {
    throw new Error(
      'Renewal cleanup destination already exists'
    );
  }

  // Remove the pending name atomically only after the
  // committed session has been fully verified.
  fs.renameSync(pending, consumed);
  syncDirectory(root);

  fs.rmSync(consumed, {
    recursive: true,
    force: true
  });

  syncDirectory(
    path.join(root, 'renewal-sessions')
  );

  return true;
}

module.exports = Object.freeze({
  resolveSelectedSession,
  prepareSessionSelection,
  commitSessionSelection,
  clearCommittedPendingRenewal
});
