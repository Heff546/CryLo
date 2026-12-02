'use strict';

const { assertWindowsPrivatePath } = require('./windows-private-acl');

const fs = require('node:fs/promises');
const path = require('node:path');
const { getAddress, verifyMessage } = require('ethers');

const {
  loadAuthorization
} = require('./authorization-loader');

const {
  loadSigningKey
} = require('./signing-key-loader');

const {
  resolveSelectedSession
} = require('./renewal-session-store');

const WINDOW_MS = 20 * 60 * 1000;

async function evaluatePendingRenewal({
  directory,
  expectedNodeStaking,
  nowMs = Date.now(),
  verifyOnChainActivation
}) {
  const dir = path.resolve(directory);
  const pending = path.join(dir, 'pending-renewal');

  let pendingStat;

  try {
    pendingStat = await fs.lstat(pending);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { status: 'NO_PENDING' };
    }
    throw error;
  }

  if (
    !pendingStat.isDirectory() ||
    pendingStat.isSymbolicLink() ||
    (process.platform !== 'win32' && (pendingStat.mode & 0o077) !== 0)
  ) {
    throw new Error('Unsafe pending renewal directory');
  }

  if (process.platform === 'win32') {
    assertWindowsPrivatePath(dir, true);
    assertWindowsPrivatePath(pending, true);
  }

  const config = JSON.parse(
    await fs.readFile(
      path.join(dir, 'operator.json'),
      'utf8'
    )
  );

  if (config.tier !== 'Operator') {
    throw new Error(
      'Validator renewal requires its separate EIP-712 signing handoff'
    );
  }

  const owner = getAddress(config.operatorAddress);
  const nodeId = config.nodeIdentity?.publicId;
  const canonical = getAddress(expectedNodeStaking);

  if (
    getAddress(config.contracts.nodeStaking) !== canonical ||
    typeof nodeId !== 'string' ||
    !nodeId
  ) {
    throw new Error('Node deployment or identity mismatch');
  }

  const pendingFiles = [
    'authorization.json',
    'signing-key',
    'transition.json'
  ];

  for (const name of pendingFiles) {
    const stat = await fs.lstat(path.join(pending, name));

    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) ||
      (typeof process.getuid === 'function' &&
       stat.uid !== process.getuid())
    ) {
      throw new Error('Unsafe pending renewal file');
    }
    if (process.platform === 'win32') assertWindowsPrivatePath(path.join(pending, name));
  }

  const transition = JSON.parse(
    await fs.readFile(
      path.join(pending, 'transition.json'),
      'utf8'
    )
  );

  const current = resolveSelectedSession({
    directory: dir,
    tier: 'Operator',
    defaultAuthorizationPath:
      path.join(dir, 'authorization.json'),
    defaultSigningKeyPath:
      path.join(dir, 'signing-key')
  });

  if (process.platform === 'win32') {
    assertWindowsPrivatePath(path.dirname(current.authorizationPath), true);
    assertWindowsPrivatePath(current.authorizationPath);
  }
  const oldAuth = JSON.parse(
    await fs.readFile(
      current.authorizationPath,
      'utf8'
    )
  );

  const oldDelegation = oldAuth.delegation;

  await loadSigningKey({
    keyPath: current.signingKeyPath,
    expectedSignerAddress:
      oldDelegation.sessionAddress
  });

  if (
    oldAuth.version !== 1 ||
    oldDelegation?.version !== 1 ||
    oldDelegation.purpose !== 'operator-heartbeat' ||
    oldDelegation.chainId !== 5546 ||
    oldDelegation.nodeId !== nodeId ||
    getAddress(oldDelegation.operatorAddress) !== owner ||
    getAddress(verifyMessage(
      JSON.stringify(oldDelegation),
      oldAuth.delegationSignature
    )) !== owner
  ) {
    throw new Error('Previous authorization is invalid');
  }

  const renewed = await loadAuthorization({
    authorizationPath:
      path.join(pending, 'authorization.json'),
    expectedOperatorAddress: owner,
    expectedNodeId: nodeId
  });

  await loadSigningKey({
    keyPath: path.join(pending, 'signing-key'),
    expectedSignerAddress: renewed.sessionAddress
  });

  if (
    current.selected &&
    current.sessionAddress === renewed.sessionAddress
  ) {
    return { status: 'ALREADY_COMMITTED' };
  }

  const boundary = Date.parse(
    transition.handoffNotBefore
  );

  if (
    transition.version !== 1 ||
    transition.chainId !== 5546 ||
    getAddress(transition.operatorAddress) !== owner ||
    getAddress(transition.nodeStaking) !== canonical ||
    !Number.isSafeInteger(boundary) ||
    boundary % WINDOW_MS !== 0 ||
    boundary <= Date.parse(oldDelegation.issuedAt) ||
    transition.previousExpiresAt !== oldDelegation.expiresAt ||
    transition.renewedExpiresAt !== renewed.expiresAt ||
    Date.parse(renewed.expiresAt) <=
      Date.parse(oldDelegation.expiresAt)
  ) {
    throw new Error('Renewal transition metadata is invalid');
  }

  if (nowMs < boundary) {
    return {
      status: 'WAITING_FOR_BOUNDARY',
      handoffNotBefore: transition.handoffNotBefore
    };
  }

  if (nowMs >= Date.parse(renewed.expiresAt)) {
    throw new Error('Pending renewal has expired');
  }

  // Refuse to abandon any unfinished or unsigned peer window.
  const peerFile = path.join(
    config.service.dataDirectory,
    'verification',
    'operator-peer-windows.json'
  );

  let peerState;

  try {
    peerState = JSON.parse(
      await fs.readFile(peerFile, 'utf8')
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    peerState = { version: 2, peers: {}, finalized: [] };
  }

  if (
    peerState.version !== 2 ||
    !peerState.peers ||
    Array.isArray(peerState.peers) ||
    !Array.isArray(peerState.finalized)
  ) {
    throw new Error('Invalid persisted peer-window state');
  }

  if (Object.keys(peerState.peers).length > 0) {
    return {
      status: 'WAITING_FOR_WINDOW_FINALIZATION',
      remainingWindows:
        Object.keys(peerState.peers).length
    };
  }

  if (typeof verifyOnChainActivation !== 'function') {
    throw new Error(
      'Independent on-chain activation verification is required'
    );
  }

  const verified = await verifyOnChainActivation({
    operatorAddress: owner,
    nodeStaking: canonical,
    issuedAt: renewed.issuedAt,
    expiresAt: renewed.expiresAt
  });

  if (verified !== true) {
    throw new Error(
      'Pending renewal has not been verified on-chain'
    );
  }

  return {
    status: 'READY',
    authorizationPath: renewed.authorizationPath,
    signingKeyPath: path.join(pending, 'signing-key'),
    sessionAddress: renewed.sessionAddress,
    handoffNotBefore: transition.handoffNotBefore
  };
}

module.exports = { evaluatePendingRenewal };
