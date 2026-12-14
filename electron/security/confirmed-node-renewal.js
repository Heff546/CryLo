'use strict';

const {
  Wallet,
  getAddress,
  hexlify,
  randomBytes,
  verifyMessage
} = require('ethers');

const {
  NODE_STAKING,
  resolveConfirmedNodeActivation
} = require('./node-activation-checkpoint');

const {
  stageNodeRenewal
} = require('./node-renewal-staging');

const {
  createValidatorRewardAuthorization
} = require('./validator-reward-authorization');

const {
  stageValidatorRenewal
} = require('./validator-renewal-staging');

const { commitExpiredSession } = require('./expired-node-recovery');

async function stageFromConfirmedActivation({
  provider,
  checkpointContract,
  transactionHash,
  signer,
  tier,
  directory,
  nodeId,
  nodeStaking = NODE_STAKING,
  finalizationContract,
  activeAuthorizationPath,
  activeKeyPath,
  nowMs = Date.now(),
  expiredRecovery = null
}) {
  if (
    tier !== 'Operator' &&
    tier !== 'Validator'
  ) {
    throw new Error('Unsupported renewal node tier');
  }

  if (
    !signer ||
    typeof signer.getAddress !== 'function' ||
    typeof signer.signMessage !== 'function' ||
    typeof signer.signTypedData !== 'function'
  ) {
    throw new Error(
      'Bound Nexus wallet signing capability required'
    );
  }

  if (
    !directory ||
    !nodeId ||
    !provider
  ) {
    throw new Error(
      'Renewal directory, node identity and Nexus provider required'
    );
  }

  const owner = getAddress(
    await signer.getAddress()
  );

  const checkpoint =
    await resolveConfirmedNodeActivation({
      provider,
      ...(checkpointContract
        ? { contract: checkpointContract }
        : {}),
      transactionHash,
      walletAddress: owner,
      expectedTier: tier,
      nodeStaking,
      nowMs,
      minConfirmations: 2
    });

  // Authorization dates must originate from
  // the verified blockchain checkpoint.
  const issuedAt = checkpoint.issuedAt;
  const expiresAt = checkpoint.expiresAt;

  if (tier === 'Operator') {
    const session = Wallet.createRandom();

    const delegation = {
      version: 1,
      purpose: 'operator-heartbeat',
      chainId: 5546,
      operatorAddress: owner,
      nodeId,
      sessionAddress: session.address,
      issuedAt,
      expiresAt,
      sessionId: hexlify(randomBytes(32)),
      nonce: hexlify(randomBytes(32))
    };

    const message = JSON.stringify(delegation);
    const signature = await signer.signMessage(message);

    if (
      getAddress(verifyMessage(message, signature)) !==
      owner
    ) {
      throw new Error(
        'Operator delegation signature mismatch'
      );
    }

    const authorization = {
      version: 1,
      delegation,
      delegationSignature: signature,
      createdBy: 'CryLo Electron',
      createdAt: issuedAt
    };

    const staged = expiredRecovery ? commitExpiredSession({
      ...expiredRecovery, checkpoint, authorization, signingKey: session.privateKey, nowMs
    }) : stageNodeRenewal({
      directory,
      walletAddress: owner,
      expectedNodeId: nodeId,
      canonicalNodeStaking: checkpoint.nodeStaking,
      authorization,
      signingKey: session.privateKey,
      nowMs
    });

    return Object.freeze({
      // stageNodeRenewal throws if staging fails.
      // Normalize its successful result for Electron.
      status: expiredRecovery ? 'RECOVERED' : 'STAGED',
      tier,
      walletAddress: owner,
      sessionAddress: session.address,
      transactionHash: checkpoint.transactionHash,
      blockNumber: checkpoint.blockNumber,
      confirmations: checkpoint.confirmations,
      issuedAt,
      expiresAt,
      handoffNotBefore: staged.handoffNotBefore
    });
  }

  if (
    !finalizationContract ||
    !activeAuthorizationPath ||
    !activeKeyPath
  ) {
    throw new Error(
      'Validator finalization contract and active credential paths required'
    );
  }

  const session = Wallet.createRandom();

  const signed =
    await createValidatorRewardAuthorization({
      signer,
      validatorAddress: owner,
      nodeId,
      finalizationContract,
      activationStartedAtSeconds:
        checkpoint.issuedSeconds,
      activationExpiresAtSeconds:
        checkpoint.expiresSeconds,
      nowMs,
      sessionWallet: session
    });

  const staged = expiredRecovery ? commitExpiredSession({
    ...expiredRecovery, checkpoint, authorization: signed.authorization,
    signingKey: signed.sessionPrivateKey, nowMs
  }) : stageValidatorRenewal({
    directory,
    activeAuthorizationPath,
    activeKeyPath,
    validatorAddress: owner,
    expectedNodeId: nodeId,
    canonicalNodeStaking:
      checkpoint.nodeStaking,
    finalizationContract,
    authorization: signed.authorization,
    sessionPrivateKey:
      signed.sessionPrivateKey,
    nowMs
  });

  // Do not return private keys or signing credentials
  // through Electron IPC.
  return Object.freeze({
    status: staged.status,
    tier,
    walletAddress: owner,
    sessionAddress: staged.sessionAddress,
    transactionHash: checkpoint.transactionHash,
    blockNumber: checkpoint.blockNumber,
    confirmations: checkpoint.confirmations,
    issuedAt,
    expiresAt,
    handoffNotBefore: staged.handoffNotBefore
  });
}

module.exports = Object.freeze({
  stageFromConfirmedActivation
});
