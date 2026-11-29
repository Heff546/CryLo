'use strict';

const ACTIVATION_SECONDS = 72 * 60 * 60;

async function activateNodeWithReceipt({
  node,
  wallet,
  provider,
  nowMs = () => Date.now()
}) {
  if (!node || !wallet?.address || !provider) {
    throw new Error('Missing node activation dependencies');
  }

  const network = await provider.getNetwork();

  if (network.chainId !== 5546n) {
    throw new Error('Incorrect Nexus activation chain');
  }

  // The wallet owner, never the service session key,
  // must authorize activation on-chain.
  const tx = await node.connect(wallet).activateNode();
  const receipt = await tx.wait();

  if (
    receipt?.status !== 1 ||
    !Number.isSafeInteger(receipt.blockNumber)
  ) {
    throw new Error('Node activation transaction failed');
  }

  const block = await provider.getBlock(receipt.blockNumber);

  if (!block || !Number.isSafeInteger(block.timestamp)) {
    throw new Error('Activation block unavailable');
  }

  const blockTime = BigInt(block.timestamp);

  const [activatedAt, expiresAt] =
    await node.getNodeActivationAt(
      wallet.address,
      blockTime,
      { blockTag: receipt.blockNumber }
    );

  const active = await node.isNodeRewardActiveAt(
    wallet.address,
    blockTime,
    { blockTag: receipt.blockNumber }
  );

  if (
    active !== true ||
    activatedAt !== blockTime ||
    expiresAt - activatedAt !== BigInt(ACTIVATION_SECONDS)
  ) {
    throw new Error(
      'Confirmed transaction does not establish valid 72-hour node activation'
    );
  }

  const issuedMs = Number(activatedAt) * 1000;
  const expiresMs = Number(expiresAt) * 1000;

  if (
    !Number.isSafeInteger(issuedMs) ||
    !Number.isSafeInteger(expiresMs) ||
    issuedMs > nowMs() + 300000 ||
    expiresMs <= nowMs()
  ) {
    throw new Error('Invalid on-chain activation time');
  }

  return Object.freeze({
    issuedAt: new Date(issuedMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
    txHash: tx.hash,
    blockNumber: receipt.blockNumber
  });
}

module.exports = {
  activateNodeWithReceipt
};
