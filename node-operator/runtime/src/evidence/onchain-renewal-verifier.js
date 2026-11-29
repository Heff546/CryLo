'use strict';

const { ethers } = require('ethers');

const {
  createProvider
} = require('../contracts/provider');

const ACTIVATION_SECONDS = 72 * 60 * 60;

const ABI = [
  'function nodeTier(address) view returns (uint8)',
  'function getNodeActivationAt(address,uint64) view returns (uint64,uint64)',
  'function isNodeRewardActiveAt(address,uint64) view returns (bool)'
];

async function verifyOnChainNodeRenewal({
  rpcUrl,
  operatorAddress,
  nodeStaking,
  issuedAt,
  expiresAt,
  nowMs = Date.now(),
  provider: suppliedProvider,
  contract: suppliedContract
}) {
  const owner = ethers.getAddress(operatorAddress);
  const address = ethers.getAddress(nodeStaking);

  const issued = Date.parse(issuedAt);
  const expires = Date.parse(expiresAt);

  if (
    !Number.isSafeInteger(issued) ||
    !Number.isSafeInteger(expires) ||
    new Date(issued).toISOString() !== issuedAt ||
    new Date(expires).toISOString() !== expiresAt ||
    issued % 1000 !== 0 ||
    expires - issued !== ACTIVATION_SECONDS * 1000 ||
    issued > nowMs ||
    expires <= nowMs
  ) {
    throw new Error('Invalid renewal activation period');
  }

  const provider =
    suppliedProvider ||
    createProvider(rpcUrl, {
      timeout: 15000,
      staticNetwork: false
    });

  const network = await provider.getNetwork();

  if (BigInt(network.chainId) !== 5546n) {
    throw new Error('Wrong Nexus chain for renewal');
  }

  const [code, latestBlock] = await Promise.all([
    provider.getCode(address),
    provider.getBlock('latest')
  ]);

  if (
    !code ||
    code === '0x' ||
    !latestBlock ||
    !Number.isSafeInteger(Number(latestBlock.timestamp))
  ) {
    throw new Error('NodeStaking deployment unavailable');
  }

  const chainTimestamp = Number(latestBlock.timestamp);

  if (
    chainTimestamp < issued / 1000 ||
    chainTimestamp > Math.floor(nowMs / 1000) + 300
  ) {
    throw new Error(
      'Nexus chain does not confirm the renewal time'
    );
  }

  const node =
    suppliedContract ||
    new ethers.Contract(address, ABI, provider);

  const queryTime =
    BigInt(Math.floor(nowMs / 1000));

  const [
    checkpoint,
    active,
    tier
  ] = await Promise.all([
    node.getNodeActivationAt(owner, queryTime),
    node.isNodeRewardActiveAt(owner, queryTime),
    node.nodeTier(owner)
  ]);

  if (
    BigInt(checkpoint[0]) !== BigInt(issued / 1000) ||
    BigInt(checkpoint[1]) !== BigInt(expires / 1000) ||
    active !== true ||
    ![1n, 2n].includes(BigInt(tier))
  ) {
    throw new Error(
      'On-chain activation does not match the renewed authorization'
    );
  }

  return true;
}

module.exports = {
  verifyOnChainNodeRenewal
};
