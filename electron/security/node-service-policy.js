'use strict';

const LIFETIME_MS = 72 * 60 * 60 * 1000;

async function assertNodeServiceMayStart({
  config,
  authorization,
  runtime,
  ethers,
  nowMs = Date.now()
}) {
  if (
    !config ||
    !authorization ||
    !runtime ||
    !ethers
  ) {
    throw new Error('Missing node authorization requirements');
  }

  const operatorAddress = ethers.getAddress(
    config.operatorAddress
  );

  const configuredContract = ethers.getAddress(
    config.contracts.nodeStaking
  );

  const currentContract = ethers.getAddress(
    runtime.contracts.NodeStaking
  );

  if (configuredContract !== currentContract) {
    throw new Error(
      'Node Service references a different NodeStaking contract'
    );
  }

  const delegation = authorization.delegation;

  let recovered;
  if (config.tier === 'Validator') {
    if (authorization.version !== 2 ||
        delegation?.nodeId !== config.nodeIdentity?.publicId ||
        ethers.getAddress(delegation.validatorAddress) !== operatorAddress) {
      throw new Error('Node authorization identity mismatch');
    }
    const typed = require('./validator-reward-authorization').typedDataFor(delegation);
    recovered = ethers.getAddress(ethers.verifyTypedData(typed.domain, typed.types,
      typed.value, authorization.delegationSignature));
  } else {
    if (authorization.version !== 1 || delegation?.version !== 1 ||
        delegation.purpose !== 'operator-heartbeat' || delegation.chainId !== 5546 ||
        delegation.nodeId !== config.nodeIdentity?.publicId ||
        ethers.getAddress(delegation.operatorAddress) !== operatorAddress) {
      throw new Error('Node authorization identity mismatch');
    }
    recovered = ethers.getAddress(ethers.verifyMessage(JSON.stringify(delegation),
      authorization.delegationSignature));
  }

  if (recovered !== operatorAddress) {
    throw new Error('Invalid node authorization signature');
  }

  const issuedMs = Date.parse(delegation.issuedAt);
  const expiresMs = Date.parse(delegation.expiresAt);

  if (
    !Number.isFinite(issuedMs) ||
    !Number.isFinite(expiresMs) ||
    issuedMs > nowMs + 300000 ||
    expiresMs <= nowMs ||
    expiresMs - issuedMs !== LIFETIME_MS
  ) {
    throw new Error('Node authorization expired or invalid');
  }

  const network = await runtime.provider.getNetwork();

  if (network.chainId !== 5546n) {
    throw new Error('Incorrect Nexus chain');
  }

  const abi =
    require('../src/abis/CryLoNodeStaking.json').abi;

  const node = new ethers.Contract(
    currentContract,
    abi,
    runtime.provider
  );

  const nowSeconds = Math.floor(nowMs / 1000);

  const [
    activation,
    active,
    tier
  ] = await Promise.all([
    node.getNodeActivationAt(
      operatorAddress,
      nowSeconds
    ),
    node.isNodeRewardActiveAt(
      operatorAddress,
      nowSeconds
    ),
    node.nodeTier(operatorAddress)
  ]);

  const requiredTier =
    config.tier === 'Operator'
      ? '1'
      : config.tier === 'Validator'
        ? '2'
        : null;

  if (
    !requiredTier ||
    String(tier) !== requiredTier ||
    active !== true ||
    Number(activation[0]) * 1000 !== issuedMs ||
    Number(activation[1]) * 1000 !== expiresMs
  ) {
    throw new Error(
      'Current on-chain node activation does not match the signed authorization'
    );
  }

  return true;
}

module.exports = {
  assertNodeServiceMayStart
};
