'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { readRewardManagerLinks } = require('../src/contracts/manager');

const NODE = '0x1111111111111111111111111111111111111111';
const VAULT = '0x2222222222222222222222222222222222222222';
const STAKING = '0x3333333333333333333333333333333333333333';
const MANAGER = '0x4444444444444444444444444444444444444444';
const LEDGER = '0x5555555555555555555555555555555555555555';
const FINALIZER = '0x6666666666666666666666666666666666666666';
const OTHER = '0x7777777777777777777777777777777777777777';

const iface = new ethers.Interface([
  'function rewardVault() view returns(address)',
  'function staking() view returns(address)',
  'function dailyRewardLedger() view returns(address)',
  'function nodeStaking() view returns(address)',
  'function validatorRewardFinalization() view returns(address)'
]);

function fixture({ finalizerNode = NODE, reject = null } = {}) {
  const links = [
    [MANAGER, 'rewardVault', VAULT],
    [MANAGER, 'staking', STAKING],
    [MANAGER, 'dailyRewardLedger', LEDGER],
    [LEDGER, 'nodeStaking', NODE],
    [LEDGER, 'validatorRewardFinalization', FINALIZER],
    [FINALIZER, 'nodeStaking', finalizerNode]
  ];
  const responses = new Map(links.map(([target, method, value]) => [
    target + ':' + iface.encodeFunctionData(method),
    { method, value }
  ]));
  const calls = [];
  const runner = {
    async call(tx) {
      const key = ethers.getAddress(tx.to) + ':' + tx.data;
      const response = responses.get(key);
      assert.ok(response, 'Unexpected contract call: ' + key);
      calls.push(key);
      if (key === reject) throw new Error('Simulated RPC failure');
      return iface.encodeFunctionResult(response.method, [response.value]);
    }
  };
  return { contract: new ethers.Contract(MANAGER, iface, runner), calls,
    expectedCalls: [...responses.keys()] };
}

test('reads authoritative RewardManager links via ledger and finalizer', async () => {
  const f = fixture();
  assert.deepEqual(await readRewardManagerLinks(f.contract), {
    nodeStaking: NODE, rewardVault: VAULT, staking: STAKING,
    dailyRewardLedger: LEDGER, validatorRewardFinalization: FINALIZER
  });
  assert.deepEqual(f.calls.sort(), f.expectedCalls.sort());
});

test('rejects mismatched finalizer NodeStaking', async () => {
  const f = fixture({ finalizerNode: OTHER });
  await assert.rejects(readRewardManagerLinks(f.contract),
    /ValidatorRewardFinalization NodeStaking mismatch/);
});

test('fails closed when the authoritative ledger cannot be read', async () => {
  const f = fixture({ reject: LEDGER + ':' + iface.encodeFunctionData('nodeStaking') });
  await assert.rejects(readRewardManagerLinks(f.contract), /Simulated RPC failure/);
});

test('rejects a missing RewardManager contract', async () => {
  await assert.rejects(() => readRewardManagerLinks(null),
    /RewardManager contract is required/);
});
