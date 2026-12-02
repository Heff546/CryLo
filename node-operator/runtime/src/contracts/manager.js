'use strict';

const { ethers } = require('ethers');
const { loadContractAbi } = require('./abi-loader');
const { normalizeAddress } = require('./node');

function createRewardManagerContract(
  provider,
  contractAddress,
  options = {}
) {
  if (!provider) {
    throw new TypeError('Provider is required');
  }

  const address = normalizeAddress(contractAddress);
  const { abi } = loadContractAbi(
    'RewardManager',
    options
  );

  return new ethers.Contract(address, abi, provider);
}

async function readRewardManagerLinks(contract) {
  if (!contract) {
    throw new TypeError('RewardManager contract is required');
  }

  const manager = new ethers.Contract(
    contract.target,
    [
      'function rewardVault() view returns(address)',
      'function staking() view returns(address)',
      'function dailyRewardLedger() view returns(address)'
    ],
    contract.runner
  );

  const [rewardVault, staking, dailyRewardLedger] =
    await Promise.all([
      manager.rewardVault(),
      manager.staking(),
      manager.dailyRewardLedger()
    ]);

  const ledger = new ethers.Contract(
    dailyRewardLedger,
    [
      'function nodeStaking() view returns(address)',
      'function validatorRewardFinalization() view returns(address)'
    ],
    contract.runner
  );

  const [nodeStaking, finalizerAddress] =
    await Promise.all([
      ledger.nodeStaking(),
      ledger.validatorRewardFinalization()
    ]);

  const finalizer = new ethers.Contract(
    finalizerAddress,
    [
      'function nodeStaking() view returns(address)'
    ],
    contract.runner
  );

  const finalizerNode = await finalizer.nodeStaking();

  if (normalizeAddress(finalizerNode) !==
      normalizeAddress(nodeStaking)) {
    throw new Error(
      'ValidatorRewardFinalization NodeStaking mismatch'
    );
  }

  return {
    nodeStaking: normalizeAddress(nodeStaking),
    rewardVault: normalizeAddress(rewardVault),
    staking: normalizeAddress(staking),
    dailyRewardLedger: normalizeAddress(dailyRewardLedger),
    validatorRewardFinalization: normalizeAddress(finalizerAddress)
  };
}

module.exports = {
  createRewardManagerContract,
  readRewardManagerLinks
};
