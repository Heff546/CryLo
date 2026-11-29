'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const {
  NODE_STAKING,
  resolveConfirmedNodeActivation
} = require('../security/node-activation-checkpoint');

const ABI = [
  'function activateNode()',
  'event NodeActivationRenewed(address indexed account,uint64 activatedAt,uint64 expiresAt)'
];

const iface = new ethers.Interface(ABI);

const OWNER =
  '0x1111111111111111111111111111111111111111';

const TX_HASH = '0x' + 'a1'.repeat(32);
const BLOCK_HASH = '0x' + 'b2'.repeat(32);
const START = 1800000000;
const END = START + 72 * 3600;

function fixture(changes = {}) {
  const event = iface.encodeEventLog(
    'NodeActivationRenewed',
    [OWNER, START, END]
  );

  const log = {
    address: NODE_STAKING,
    topics: event.topics,
    data: event.data
  };

  const receipt = {
    status: 1,
    to: NODE_STAKING,
    blockNumber: 120,
    blockHash: BLOCK_HASH,
    logs: [log]
  };

  const transaction = {
    from: OWNER,
    to: NODE_STAKING,
    chainId: 5546n,
    data: iface.encodeFunctionData(
      'activateNode', []
    )
  };

  const provider = {
    async getNetwork() {
      return { chainId: 5546n };
    },
    async getCode() {
      return '0x60016000';
    },
    async getTransactionReceipt() {
      return receipt;
    },
    async getTransaction() {
      return transaction;
    },
    async getBlockNumber() {
      return 121;
    },
    async getBlock() {
      return {
        number: 120,
        hash: BLOCK_HASH,
        timestamp: START
      };
    }
  };

  const contract = {
    async nodeTier() {
      return 2n;
    },
    async getNodeActivationAt() {
      return [BigInt(START), BigInt(END)];
    }
  };

  const args = {
    provider,
    contract,
    transactionHash: TX_HASH,
    walletAddress: OWNER,
    expectedTier: 'Validator',
    nodeStaking: NODE_STAKING,
    nowMs: (START + 60) * 1000
  };

  return {
    provider,
    contract,
    receipt,
    transaction,
    args: { ...args, ...changes }
  };
}

test('uses confirmed block checkpoint for 72-hour renewal',
  async () => {
    const f = fixture();

    const result =
      await resolveConfirmedNodeActivation(f.args);

    assert.equal(result.issuedSeconds, START);
    assert.equal(result.expiresSeconds, END);
    assert.equal(result.confirmations, 2);

    assert.equal(
      Date.parse(result.expiresAt) -
        Date.parse(result.issuedAt),
      72 * 3600000
    );

    console.log('NEXUS_CHAIN_5546: PASS');
    console.log('CANONICAL_NODE_STAKING: PASS');
    console.log('TRANSACTION_RECEIPT: VERIFIED');
    console.log('BLOCK_TIMESTAMP_BOUND: PASS');
    console.log('ONCHAIN_72_HOUR_CHECKPOINT: PASS');
  }
);

test('rejects wrong activating wallet', async () => {
  const f = fixture();

  f.transaction.from =
    '0x2222222222222222222222222222222222222222';

  await assert.rejects(
    resolveConfirmedNodeActivation(f.args),
    /wallet or contract mismatch/
  );
});

test('rejects non-activation transaction', async () => {
  const f = fixture();
  f.transaction.data = '0x12345678';

  await assert.rejects(
    resolveConfirmedNodeActivation(f.args),
    /not activateNode/
  );
});

test('rejects missing activation event', async () => {
  const f = fixture();
  f.receipt.logs = [];

  await assert.rejects(
    resolveConfirmedNodeActivation(f.args),
    /activation event required/
  );
});

test('rejects insufficient confirmations', async () => {
  const f = fixture();

  f.provider.getBlockNumber =
    async () => 120;

  await assert.rejects(
    resolveConfirmedNodeActivation(f.args),
    /insufficient activation confirmations/
  );
});

test('rejects stale on-chain checkpoint', async () => {
  const f = fixture();

  f.contract.getNodeActivationAt =
    async () => [
      BigInt(START + 120),
      BigInt(END + 120)
    ];

  await assert.rejects(
    resolveConfirmedNodeActivation(f.args),
    /checkpoint mismatch/
  );
});

test('rejects wrong registration tier', async () => {
  const f = fixture();

  f.contract.nodeTier =
    async () => 1n;

  await assert.rejects(
    resolveConfirmedNodeActivation(f.args),
    /tier mismatch/
  );
});

test('rejects wrong Nexus chain', async () => {
  const f = fixture();

  f.provider.getNetwork =
    async () => ({ chainId: 546n });

  await assert.rejects(
    resolveConfirmedNodeActivation(f.args),
    /wrong Nexus chain/
  );
});

test('rejects noncanonical NodeStaking', async () => {
  const f = fixture({
    nodeStaking:
      '0x3333333333333333333333333333333333333333'
  });

  await assert.rejects(
    resolveConfirmedNodeActivation(f.args),
    /noncanonical/
  );
});

test('rejects expired activation', async () => {
  const f = fixture({
    nowMs: END * 1000
  });

  await assert.rejects(
    resolveConfirmedNodeActivation(f.args),
    /activation event does not match/
  );
});
