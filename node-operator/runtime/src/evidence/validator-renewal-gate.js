'use strict';

const { assertWindowsPrivatePath } = require('./windows-private-acl');

const fs = require('node:fs/promises');
const path = require('node:path');
const { Wallet, getAddress } = require('ethers');

const {
  verifyValidatorRewardApprovalAuthorization
} = require('./validator-reward-approval-authorization');

const {
  resolveSelectedSession
} = require('./renewal-session-store');

const WINDOW_MS = 20 * 60 * 1000;
const AUTH_MS = 72 * 60 * 60 * 1000;

async function readProtectedFile(file) {
  const stat = await fs.lstat(file);

  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (process.platform !== 'win32' &&
      (stat.mode & 0o077) !== 0) ||
    (typeof process.getuid === 'function' &&
      stat.uid !== process.getuid())
  ) {
    throw new Error('Unsafe Validator credential file');
  }

  if (process.platform === 'win32') {
    assertWindowsPrivatePath(path.dirname(file), true);
    assertWindowsPrivatePath(file);
  }
  return fs.readFile(file, 'utf8');
}

async function evaluateValidatorRenewal({
  directory,
  activeAuthorizationPath,
  activeKeyPath,
  expectedNodeStaking,
  finalizationContract,
  nowMs = Date.now(),
  verifyOnChainActivation
}) {
  if (!Number.isSafeInteger(nowMs)) {
    throw new Error('Invalid renewal clock');
  }

  const config = JSON.parse(
    await fs.readFile(
      path.join(directory, 'operator.json'),
      'utf8'
    )
  );

  if (config.tier !== 'Validator') {
    throw new Error('Validator registration required');
  }

  const owner = getAddress(config.operatorAddress);
  const nodeId = config.nodeIdentity?.publicId;
  const staking = getAddress(expectedNodeStaking);
  const finalizer = getAddress(finalizationContract);

  if (
    !nodeId ||
    getAddress(config.contracts.nodeStaking) !== staking
  ) {
    throw new Error('Validator contract identity mismatch');
  }

  const pending = path.join(
    directory,
    'pending-validator-renewal'
  );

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
    (process.platform !== 'win32' &&
      (pendingStat.mode & 0o077) !== 0)
  ) {
    throw new Error('Unsafe Validator renewal directory');
  }

  if (process.platform === 'win32') {
    assertWindowsPrivatePath(path.resolve(directory), true);
    assertWindowsPrivatePath(pending, true);
  }
  const current = resolveSelectedSession({
    directory,
    tier: 'Validator',
    defaultAuthorizationPath:
      activeAuthorizationPath,
    defaultSigningKeyPath:
      activeKeyPath
  });

  const activeAuth = JSON.parse(
    await readProtectedFile(
      current.authorizationPath
    )
  );

  const renewedAuth = JSON.parse(
    await readProtectedFile(
      path.join(pending, 'authorization.json')
    )
  );

  const oldKey = (
    await readProtectedFile(
      current.signingKeyPath
    )
  ).trim();

  const newKey = (
    await readProtectedFile(
      path.join(pending, 'session.key')
    )
  ).trim();

  const transition = JSON.parse(
    await readProtectedFile(
      path.join(pending, 'transition.json')
    )
  );

  const oldSession = new Wallet(oldKey);
  const newSession = new Wallet(newKey);

  const expected = {
    expectedValidatorAddress: owner,
    expectedValidatorNodeId: nodeId,
    expectedFinalizationContract: finalizer,
    nowMs
  };

  const old = verifyValidatorRewardApprovalAuthorization({
    authorization: activeAuth,
    ...expected,
    expectedSessionAddress: oldSession.address
  });

  const renewed = verifyValidatorRewardApprovalAuthorization({
    authorization: renewedAuth,
    ...expected,
    expectedSessionAddress: newSession.address
  });

  if (
    current.selected &&
    current.sessionAddress === newSession.address
  ) {
    return { status: 'ALREADY_COMMITTED' };
  }

  const oldExpiry = Date.parse(old.expiresAt);
  const newIssue = Date.parse(renewed.issuedAt);
  const newExpiry = Date.parse(renewed.expiresAt);

  const boundary = Date.parse(
    transition.handoffNotBefore
  );

  if (
    !Number.isSafeInteger(boundary) ||
    !Number.isSafeInteger(newIssue) ||
    !Number.isSafeInteger(newExpiry) ||
    newExpiry - newIssue !== AUTH_MS ||
    newIssue > nowMs ||
    newExpiry <= oldExpiry ||
    oldExpiry <= boundary + 60000 ||
    boundary % WINDOW_MS !== 0 ||
    transition.version !== 1 ||
    transition.chainId !== 5546 ||
    getAddress(transition.validatorAddress) !== owner ||
    getAddress(transition.nodeStaking) !== staking ||
    getAddress(transition.finalizationContract) !== finalizer ||
    transition.previousExpiresAt !== old.expiresAt ||
    transition.renewedExpiresAt !== renewed.expiresAt
  ) {
    throw new Error('Invalid Validator renewal transition');
  }

  if (nowMs < boundary) {
    return {
      status: 'WAITING_FOR_BOUNDARY',
      handoffNotBefore:
        transition.handoffNotBefore
    };
  }

  if (typeof verifyOnChainActivation !== 'function') {
    throw new Error(
      'On-chain Validator activation verification required'
    );
  }

  const active = await verifyOnChainActivation({
    operatorAddress: owner,
    nodeStaking: staking,
    issuedAt: renewed.issuedAt,
    expiresAt: renewed.expiresAt
  });

  if (active !== true) {
    throw new Error(
      'Validator renewal is not confirmed on-chain'
    );
  }

  // No files are modified, and no approval queue is reset.
  return {
    status: 'READY',
    sessionAddress: newSession.address,
    handoffNotBefore:
      transition.handoffNotBefore,
    authorizationPath:
      path.join(pending, 'authorization.json'),
    signingKeyPath:
      path.join(pending, 'session.key')
  };
}

module.exports = {
  evaluateValidatorRenewal
};
