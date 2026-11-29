'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  verifyOnChainNodeRenewal
} = require('../src/evidence/onchain-renewal-verifier');

const NOW =
  Math.floor(Date.now() / 1000) * 1000;

const ISSUED = NOW - 60000;
const EXPIRES = ISSUED + 72 * 3600000;

function fixture({
  chainId = 5546n,
  active = true,
  tier = 1n,
  activationStart = ISSUED / 1000,
  activationEnd = EXPIRES / 1000,
  deployed = true,
  blockTimestamp = NOW / 1000
} = {}) {
  const provider = {
    getNetwork: async () => ({ chainId }),
    getCode: async () => deployed ? '0x60016000' : '0x',
    getBlock: async () => ({
      timestamp: blockTimestamp
    })
  };

  const contract = {
    getNodeActivationAt: async () => [
      BigInt(activationStart),
      BigInt(activationEnd)
    ],
    isNodeRewardActiveAt: async () => active,
    nodeTier: async () => tier
  };

  return {
    rpcUrl: 'https://rpc.crylo.network',
    operatorAddress:
      '0x0000000000000000000000000000000000000001',
    nodeStaking:
      '0xf2eeCc937E65553C79fB0e81a5B2cDc4C08c6609',
    issuedAt: new Date(ISSUED).toISOString(),
    expiresAt: new Date(EXPIRES).toISOString(),
    nowMs: NOW,
    provider,
    contract
  };
}

test('accepts matching 72-hour on-chain activation', async () => {
  assert.equal(
    await verifyOnChainNodeRenewal(fixture()),
    true
  );
});

test('rejects incorrect network', async () => {
  await assert.rejects(
    verifyOnChainNodeRenewal(
      fixture({ chainId: 1n })
    ),
    /Wrong Nexus chain/
  );
});

test('rejects missing contract deployment', async () => {
  await assert.rejects(
    verifyOnChainNodeRenewal(
      fixture({ deployed: false })
    ),
    /deployment unavailable/
  );
});

test('rejects mismatched activation checkpoints', async () => {
  await assert.rejects(
    verifyOnChainNodeRenewal(
      fixture({ activationEnd: EXPIRES / 1000 + 60 })
    ),
    /does not match/
  );
});

test('rejects inactive or unregistered node', async () => {
  await assert.rejects(
    verifyOnChainNodeRenewal(
      fixture({ active: false })
    ),
    /does not match/
  );

  await assert.rejects(
    verifyOnChainNodeRenewal(
      fixture({ tier: 0n })
    ),
    /does not match/
  );
});

test('rejects chain history older than activation', async () => {
  await assert.rejects(
    verifyOnChainNodeRenewal(
      fixture({
        blockTimestamp: ISSUED / 1000 - 1
      })
    ),
    /does not confirm/
  );
});
