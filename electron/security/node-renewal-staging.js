'use strict';

const { assertWindowsPrivatePath, protectNewDirectory, writeNewPrivateFile } = require('./renewal-private-storage');

const fs = require('node:fs');
const path = require('node:path');
const {
  Wallet,
  getAddress,
  verifyMessage
} = require('ethers');

const WINDOW_MS = 20 * 60 * 1000;
const AUTH_MS = 72 * 60 * 60 * 1000;

function verifyAuthorization(
  authorization,
  privateKey,
  expectedAddress,
  expectedNodeId
) {
  const d = authorization?.delegation;

  if (
    authorization?.version !== 1 ||
    d?.version !== 1 ||
    d?.purpose !== 'operator-heartbeat' ||
    d?.chainId !== 5546 ||
    d?.nodeId !== expectedNodeId ||
    getAddress(d.operatorAddress) !== expectedAddress
  ) {
    throw new Error('Node authorization identity mismatch');
  }

  const signer = new Wallet(privateKey);

  if (
    getAddress(signer.address) !==
    getAddress(d.sessionAddress)
  ) {
    throw new Error('Session key does not match authorization');
  }

  if (
    getAddress(
      verifyMessage(
        JSON.stringify(d),
        authorization.delegationSignature
      )
    ) !== expectedAddress
  ) {
    throw new Error('Node authorization signature invalid');
  }

  const issued = Date.parse(d.issuedAt);
  const expires = Date.parse(d.expiresAt);

  if (
    !Number.isSafeInteger(issued) ||
    !Number.isSafeInteger(expires) ||
    new Date(issued).toISOString() !== d.issuedAt ||
    new Date(expires).toISOString() !== d.expiresAt ||
    expires - issued !== AUTH_MS
  ) {
    throw new Error('Invalid 72-hour authorization period');
  }

  return { issued, expires };
}

function stageNodeRenewal({
  directory,
  walletAddress,
  expectedNodeId,
  canonicalNodeStaking,
  authorization,
  signingKey,
  nowMs = Date.now()
}) {
  const owner = getAddress(walletAddress);
  const dir = path.resolve(directory);
  assertWindowsPrivatePath(dir, true);

  const config = JSON.parse(
    fs.readFileSync(path.join(dir, 'operator.json'), 'utf8')
  );

  if (
    getAddress(config.operatorAddress) !== owner ||
    getAddress(config.contracts.nodeStaking) !==
      getAddress(canonicalNodeStaking) ||
    config.nodeIdentity?.publicId !== expectedNodeId
  ) {
    throw new Error(
      'Node configuration does not match the current Nexus deployment'
    );
  }

  let currentAuthPath =
    path.join(dir, 'authorization.json');

  let currentKeyPath =
    path.join(dir, 'signing-key');

  let selectedAddress = null;

  const markerPath =
    path.join(dir, 'active-operator-session.json');

  if (fs.existsSync(markerPath)) {
    assertWindowsPrivatePath(markerPath);
    const markerStat = fs.lstatSync(markerPath);

    if (
      !markerStat.isFile() ||
      markerStat.isSymbolicLink() ||
      (process.platform !== 'win32' &&
        (markerStat.mode & 0o077) !== 0) ||
      (typeof process.getuid === 'function' &&
        markerStat.uid !== process.getuid())
    ) {
      throw new Error(
        'Unsafe committed Operator session marker'
      );
    }

    const marker = JSON.parse(
      fs.readFileSync(markerPath, 'utf8')
    );

    selectedAddress =
      getAddress(marker.sessionAddress);

    const relative = path.join(
      'renewal-sessions',
      `operator-${selectedAddress.toLowerCase()}`
    );

    if (
      marker.version !== 1 ||
      marker.tier !== 'Operator' ||
      marker.relativeDirectory !== relative
    ) {
      throw new Error(
        'Invalid committed Operator session'
      );
    }

    const selectedDirectory =
      path.join(dir, relative);

    currentAuthPath =
      path.join(
        selectedDirectory,
        'authorization.json'
      );

    currentKeyPath =
      path.join(selectedDirectory, 'signing-key');

    for (const [file, isDirectory] of [
      [selectedDirectory, true],
      [currentAuthPath, false],
      [currentKeyPath, false]
    ]) {
      assertWindowsPrivatePath(file, isDirectory);
      const stat = fs.lstatSync(file);

      if (
        stat.isSymbolicLink() ||
        (isDirectory
          ? !stat.isDirectory()
          : !stat.isFile()) ||
        (process.platform !== 'win32' &&
          (stat.mode & 0o077) !== 0) ||
        (typeof process.getuid === 'function' &&
          stat.uid !== process.getuid())
      ) {
        throw new Error(
          'Unsafe committed Operator credential path'
        );
      }
    }
  }

  assertWindowsPrivatePath(path.dirname(currentKeyPath), true);
  assertWindowsPrivatePath(currentAuthPath);
  assertWindowsPrivatePath(currentKeyPath);
  const currentAuthorization = JSON.parse(
    fs.readFileSync(currentAuthPath, 'utf8')
  );

  const currentKey = fs.readFileSync(
    currentKeyPath,
    'utf8'
  ).trim();

  if (
    selectedAddress !== null &&
    getAddress(
      currentAuthorization.delegation.sessionAddress
    ) !== selectedAddress
  ) {
    throw new Error(
      'Committed Operator session identity mismatch'
    );
  }

  const current = verifyAuthorization(
    currentAuthorization,
    currentKey,
    owner,
    expectedNodeId
  );

  const renewed = verifyAuthorization(
    authorization,
    signingKey,
    owner,
    expectedNodeId
  );

  const nextBoundary =
    (Math.floor(nowMs / WINDOW_MS) + 1) * WINDOW_MS;

  if (current.expires <= nowMs) {
    throw new Error(
      'Existing authorization has expired; normal startup is required'
    );
  }

  if (renewed.issued > nowMs + 300000 ||
      renewed.expires <= current.expires) {
    throw new Error(
      'Renewal does not extend the current authorization'
    );
  }

  // Do not stage a seamless handoff when the original
  // authorization expires before the safe transition.
  if (current.expires <= nextBoundary + 60000) {
    throw new Error(
      'Existing authorization expires too close to the next safe boundary'
    );
  }

  const pending = path.join(dir, 'pending-renewal');

  if (fs.existsSync(pending)) {
    throw new Error(
      'A renewal is already pending; resolve it before another renewal'
    );
  }

  const temporary = fs.mkdtempSync(
    path.join(dir, '.pending-renewal-')
  );

  try {
    protectNewDirectory(temporary);

    writeNewPrivateFile(
      path.join(temporary, 'signing-key'), signingKey.trim() + '\n'
    );

    writeNewPrivateFile(
      path.join(temporary, 'authorization.json'), JSON.stringify(authorization, null, 2) + '\n'
    );

    writeNewPrivateFile(
      path.join(temporary, 'transition.json'),
      JSON.stringify({
        version: 1,
        chainId: 5546,
        operatorAddress: owner,
        nodeStaking: getAddress(canonicalNodeStaking),
        handoffNotBefore:
          new Date(nextBoundary).toISOString(),
        previousExpiresAt:
          new Date(current.expires).toISOString(),
        renewedExpiresAt:
          new Date(renewed.expires).toISOString()
      }, null, 2) + '\n'
    );

    // Publish the complete pending bundle atomically.
    fs.renameSync(temporary, pending);
  } catch (error) {
    fs.rmSync(temporary, {
      recursive: true,
      force: true
    });
    throw error;
  }

  return Object.freeze({
    staged: true,
    pendingDirectory: pending,
    handoffNotBefore:
      new Date(nextBoundary).toISOString(),
    renewedExpiresAt:
      new Date(renewed.expires).toISOString()
  });
}

module.exports = {
  stageNodeRenewal,
  verifyAuthorization
};
