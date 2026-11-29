'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  activateNodeWithReceipt
} = require('../security/node-activation');

const START = 1795906200;

function fixture({
  chainId = 5546n,
  receiptStatus = 1,
  active = true,
  lifetime = 259200
} = {}) {
  let transactions = 0;

  const wallet = {
    address: '0x0000000000000000000000000000000000000001'
  };

  const provider = {
    getNetwork: async () => ({ chainId }),
    getBlock: async () => ({
      timestamp: START
    })
  };

  const node = {
    connect(signer) {
      assert.equal(signer, wallet);
      return {
        activateNode: async () => {
          transactions++;
          return {
            hash: '0x1234',
            wait: async () => ({
              status: receiptStatus,
              blockNumber: 500
            })
          };
        }
      };
    },
    async getNodeActivationAt() {
      return [
        BigInt(START),
        BigInt(START + lifetime)
      ];
    },
    async isNodeRewardActiveAt() {
      return active;
    }
  };

  return {
    wallet,
    provider,
    node,
    nowMs: () => (START + 60) * 1000,
    transactions: () => transactions
  };
}

test('confirmed activation creates matching 72-hour dates', async () => {
  const f = fixture();
  const result = await activateNodeWithReceipt(f);

  assert.equal(f.transactions(), 1);
  assert.equal(result.blockNumber, 500);
  assert.equal(
    Date.parse(result.expiresAt) -
    Date.parse(result.issuedAt),
    72 * 60 * 60 * 1000
  );
});

test('wrong chain blocks transaction', async () => {
  const f = fixture({ chainId: 1n });

  await assert.rejects(
    activateNodeWithReceipt(f),
    /Incorrect Nexus activation chain/
  );

  assert.equal(f.transactions(), 0);
});

test('failed transaction cannot authorize', async () => {
  await assert.rejects(
    activateNodeWithReceipt(
      fixture({ receiptStatus: 0 })
    ),
    /transaction failed/
  );
});

test('unverified activation cannot authorize', async () => {
  await assert.rejects(
    activateNodeWithReceipt(
      fixture({ active: false })
    ),
    /does not establish valid/
  );
});

test('incorrect activation lifetime cannot authorize', async () => {
  await assert.rejects(
    activateNodeWithReceipt(
      fixture({ lifetime: 3600 })
    ),
    /does not establish valid/
  );
});
