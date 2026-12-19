'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixtureStorage = require('../../node-operator/runtime/test/private-renewal-fixture');
const os = require('node:os');
const path = require('node:path');
const { Wallet, Interface } = require('ethers');

const {
  NODE_STAKING
} = require('../security/node-activation-checkpoint');

const {
  activateAndStageNodeRenewal
} = require('../security/activate-and-stage-node-renewal');

const {
  createValidatorRewardAuthorization
} = require('../security/validator-reward-authorization');

const FINALIZER =
  '0xF100000000000000000000000000000000000001';

const TX_HASH = '0x' + 'a1'.repeat(32);
const BLOCK_HASH = '0x' + 'b2'.repeat(32);

const NOW = Math.floor(Date.now() / 1000);
const START = NOW - 60;
const AUTH = 72 * 3600;

const iface = new Interface([
  'function activateNode()',
  'event NodeActivationRenewed(address indexed account,uint64 activatedAt,uint64 expiresAt)'
]);

async function fixture(tier, expired = false) {
  const directory = fixtureStorage.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-activate-renew-')
  );

  const owner = Wallet.createRandom();
  const oldSession = Wallet.createRandom();
  const nodeId = `${tier.toLowerCase()}-tx-test`;

  fixtureStorage.writeFileSync(
    path.join(directory, 'operator.json'),
    JSON.stringify({
      tier,
      operatorAddress: owner.address,
      nodeIdentity: { publicId: nodeId },
      contracts: { nodeStaking: NODE_STAKING },
      service: { dataDirectory: directory }
    })
  );

  const authPath = path.join(
    directory,
    tier === 'Operator'
      ? 'authorization.json'
      : 'validator-reward-approval-authorization.json'
  );

  const keyPath = path.join(
    directory,
    tier === 'Operator'
      ? 'signing-key'
      : 'validator-session.key'
  );

  const oldStart = NOW - 3600 - (expired ? AUTH : 0);

  let authorization;

  if (tier === 'Operator') {
    const delegation = {
      version: 1,
      purpose: 'operator-heartbeat',
      chainId: 5546,
      operatorAddress: owner.address,
      nodeId,
      sessionAddress: oldSession.address,
      issuedAt:
        new Date(oldStart * 1000).toISOString(),
      expiresAt:
        new Date((oldStart + AUTH) * 1000).toISOString()
    };

    authorization = {
      version: 1,
      delegation,
      delegationSignature:
        await owner.signMessage(JSON.stringify(delegation))
    };
  } else {
    const signed =
      await createValidatorRewardAuthorization({
        signer: owner,
        validatorAddress: owner.address,
        nodeId,
        finalizationContract: FINALIZER,
        activationStartedAtSeconds: oldStart,
        activationExpiresAtSeconds:
          oldStart + AUTH,
        nowMs: oldStart * 1000,
        sessionWallet: oldSession
      });

    authorization = signed.authorization;
  }

  fixtureStorage.writeFileSync(
    authPath,
    JSON.stringify(authorization),
    { mode: 0o600 }
  );

  fixtureStorage.writeFileSync(
    keyPath,
    oldSession.privateKey,
    { mode: 0o600 }
  );

  const event = iface.encodeEventLog(
    'NodeActivationRenewed',
    [owner.address, START, START + AUTH]
  );

  const receipt = {
    status: 1,
    to: NODE_STAKING,
    blockNumber: 120,
    blockHash: BLOCK_HASH,
    logs: [{
      address: NODE_STAKING,
      topics: event.topics,
      data: event.data
    }]
  };

  const transaction = {
    from: owner.address,
    to: NODE_STAKING,
    chainId: 5546n,
    data: iface.encodeFunctionData('activateNode', [])
  };

  let sendCount = 0;
  let confirmationsWaited = null;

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
        hash: BLOCK_HASH,
        number: 120,
        timestamp: START
      };
    }
  };

  const contract = {
    target: NODE_STAKING,

    async nodeTier() {
      return tier === 'Operator' ? 1n : 2n;
    },

    async isNodeRewardActiveAt() { return !expired || sendCount > 0; },

    async getNodeActivationAt() {
      if (expired && sendCount === 0) return [BigInt(oldStart), BigInt(oldStart + AUTH)];
      return [
        BigInt(START),
        BigInt(START + AUTH)
      ];
    },

    async activateNode() {
      sendCount++;

      return {
        hash: TX_HASH,
        async wait(confirmations) {
          confirmationsWaited = confirmations;
          return receipt;
        }
      };
    }
  };

  const options = {
    provider,
    signer: owner,
    tier,
    directory,
    nodeId,
    nodeStaking: NODE_STAKING,
    finalizationContract: FINALIZER,
    activeAuthorizationPath: authPath,
    activeKeyPath: keyPath,
    activationContract: contract,
    clock: () => NOW * 1000,
    requestConfirmation: async () => true
  };

  return {
    directory,
    authPath,
    keyPath,
    receipt,
    provider,
    options,
    sendCount: () => sendCount,
    confirmationsWaited: () => confirmationsWaited
  };
}

for (const tier of ['Operator', 'Validator']) {
  test(
    `${tier}: confirmed transaction stages renewal without restart`,
    async () => {
      const f = await fixture(tier);

      try {
        const previousAuth =
          fs.readFileSync(f.authPath);

        const previousKey =
          fs.readFileSync(f.keyPath);

        const result =
          await activateAndStageNodeRenewal(f.options);

        assert.equal(result.status, 'STAGED');
        assert.equal(result.transactionSent, true);
        assert.equal(result.serviceRestarted, false);
        assert.equal(f.sendCount(), 1);
        assert.equal(f.confirmationsWaited(), 2);

        assert.deepEqual(
          fs.readFileSync(f.authPath),
          previousAuth
        );

        assert.deepEqual(
          fs.readFileSync(f.keyPath),
          previousKey
        );

        await assert.rejects(
          activateAndStageNodeRenewal(f.options),
          /already pending/
        );

        assert.equal(f.sendCount(), 1);

        console.log(
          `${tier.toUpperCase()}_ONE_ACTIVATION_TRANSACTION: PASS`
        );
        console.log(
          `${tier.toUpperCase()}_TWO_CONFIRMATIONS: PASS`
        );
        console.log(
          `${tier.toUpperCase()}_ACTIVE_CREDENTIALS_PRESERVED: PASS`
        );
        console.log(
          `${tier.toUpperCase()}_DUPLICATE_GAS_SPEND_BLOCKED: PASS`
        );
      } finally {
        fs.rmSync(f.directory, {
          recursive: true,
          force: true
        });
      }
    }
  );

  test(
    `${tier}: cancellation sends no transaction`,
    async () => {
      const f = await fixture(tier);

      try {
        const result =
          await activateAndStageNodeRenewal({
            ...f.options,
            requestConfirmation: async () => false
          });

        assert.equal(result.status, 'CANCELLED');
        assert.equal(result.transactionSent, false);
        assert.equal(f.sendCount(), 0);

        console.log(
          `${tier.toUpperCase()}_CANCEL_NO_GAS_SPEND: PASS`
        );
      } finally {
        fs.rmSync(f.directory, {
          recursive: true,
          force: true
        });
      }
    }
  );

  test(
    `${tier}: wrong chain sends no transaction`,
    async () => {
      const f = await fixture(tier);

      try {
        f.provider.getNetwork =
          async () => ({ chainId: 546n });

        await assert.rejects(
          activateAndStageNodeRenewal(f.options),
          /Wrong Nexus chain/
        );

        assert.equal(f.sendCount(), 0);

        console.log(
          `${tier.toUpperCase()}_WRONG_CHAIN_NO_GAS_SPEND: PASS`
        );
      } finally {
        fs.rmSync(f.directory, {
          recursive: true,
          force: true
        });
      }
    }
  );
}

for (const tier of ['Operator', 'Validator']) {
  test(`${tier}: expired session recovery atomically selects a new verified credential`, async () => {
    const f = await fixture(tier, true);
    try {
      const oldAuth = fs.readFileSync(f.authPath);
      const oldKey = fs.readFileSync(f.keyPath);
      let stops = 0;
      const result = await activateAndStageNodeRenewal({
        ...f.options, stopForExpiredRecovery: async () => { stops++; return true; }
      });
      assert.equal(result.status, 'RECOVERED');
      assert.equal(f.sendCount(), 1);
      assert.equal(f.confirmationsWaited(), 2);
      assert.equal(stops, 1);
      const { resolveSelectedSession } = require('../../node-operator/runtime/src/evidence/renewal-session-store');
      const selected = resolveSelectedSession({
        directory: f.directory, tier,
        defaultAuthorizationPath: f.authPath, defaultSigningKeyPath: f.keyPath
      });
      assert.equal(selected.selected, true);
      assert.equal(selected.sessionAddress, result.sessionAddress);
      const auth = JSON.parse(fs.readFileSync(selected.authorizationPath, 'utf8'));
      const key = new Wallet(fs.readFileSync(selected.signingKeyPath, 'utf8').trim());
      assert.equal(key.address, result.sessionAddress);
      assert.equal(auth.delegation.expiresAt, result.expiresAt);
      assert.equal(auth.delegation.issuedAt, result.issuedAt);
      assert.deepEqual(fs.readFileSync(f.authPath), oldAuth);
      assert.deepEqual(fs.readFileSync(f.keyPath), oldKey);
      assert.equal(fs.existsSync(path.join(f.directory, tier === 'Operator' ?
        'pending-renewal' : 'pending-validator-renewal')), false);
      assert.equal(Object.hasOwn(result, 'sessionPrivateKey'), false);
      await assert.rejects(activateAndStageNodeRenewal({
        ...f.options, stopForExpiredRecovery: async () => true
      }), /selection changed|has not expired/);
      assert.equal(f.sendCount(), 1);
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
  });

  for (const scenario of ['cancel', 'service not stopped', 'active checkpoint', 'pending', 'wrong key', 'active local credentials']) {
    test(`${tier}: recovery refuses ${scenario} before sending a transaction`, async () => {
      const f = await fixture(tier, scenario !== 'active local credentials');
      try {
        let stops = 0;
        const opts = { ...f.options, stopForExpiredRecovery: async () => { stops++; return scenario !== 'service not stopped'; } };
        if (scenario === 'cancel') opts.requestConfirmation = async () => false;
        if (scenario === 'active checkpoint') opts.activationContract.isNodeRewardActiveAt = async () => true;
        if (scenario === 'pending') fixtureStorage.mkdirSync(path.join(f.directory,
          tier === 'Operator' ? 'pending-renewal' : 'pending-validator-renewal'), { mode: 0o700 });
        if (scenario === 'wrong key') fs.writeFileSync(f.keyPath, Wallet.createRandom().privateKey);
        if (scenario === 'cancel') {
          assert.equal((await activateAndStageNodeRenewal(opts)).status, 'CANCELLED');
          assert.equal(stops, 0);
        } else {
          await assert.rejects(activateAndStageNodeRenewal(opts));
        }
        assert.equal(f.sendCount(), 0);
        assert.equal(fs.existsSync(path.join(f.directory, 'active-' + tier.toLowerCase() + '-session.json')), false);
      } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
    });
  }
}

test('Operator: recovery preserves unfinished peer windows and sends no transaction', async () => {
  const f = await fixture('Operator', true);
  try {
    const dir = path.join(f.directory, 'verification');
    fixtureStorage.mkdirSync(dir, { mode: 0o700 });
    const peer = path.join(dir, 'operator-peer-windows.json');
    const contents = JSON.stringify({ version: 2, peers: { unfinished: {} }, finalized: [] });
    fixtureStorage.writeFileSync(peer, contents, { mode: 0o600 });
    await assert.rejects(activateAndStageNodeRenewal({
      ...f.options, stopForExpiredRecovery: async () => true
    }), /Unfinished peer windows/);
    assert.equal(f.sendCount(), 0);
    assert.equal(fs.readFileSync(peer, 'utf8'), contents);
  } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
});

for (const tier of ['Operator', 'Validator']) {
  for (const caseName of ['resume', 'cancel', 'one confirmation', 'ambiguous event',
    'wrong transaction', 'changed activation']) {
    test(`${tier}: existing activation ${caseName} never submits another transaction`, async () => {
      const f = await fixture(tier, true);
      try {
        const oldAuth = fs.readFileSync(f.authPath);
        const oldKey = fs.readFileSync(f.keyPath);
        let changed = false, consent = false, stopped = false;
        f.options.activationContract.getNodeActivationAt = async () => [
          BigInt(START + (changed ? 1 : 0)), BigInt(START + AUTH + (changed ? 1 : 0))
        ];
        f.options.activationContract.isNodeRewardActiveAt = async () => true;
        f.provider.getBlock = async number => {
          if (number === BLOCK_HASH) return { hash: BLOCK_HASH, number: 120, timestamp: START };
          const height = number === 'latest' ? 125 : number;
          return { number: height, timestamp: height < 120 ? START - (120 - height) :
            height <= 121 ? START : START + height - 121 };
        };
        f.provider.getLogs = async filter => {
          assert.equal(filter.address, NODE_STAKING);
          assert.equal(filter.fromBlock, 120);
          assert.equal(filter.toBlock, 121);
          const log = { ...f.receipt.logs[0], blockNumber: 120, transactionHash: TX_HASH };
          return caseName === 'ambiguous event' ? [log, log] : [log];
        };
        if (caseName === 'one confirmation') f.provider.getBlockNumber = async () => 120;
        if (caseName === 'wrong transaction') {
          const tx = await f.provider.getTransaction();
          f.provider.getTransaction = async () => ({ ...tx, data: '0x12345678' });
        }
        const opts = {
          ...f.options, stopForExpiredRecovery: async () => { stopped = true; return true; },
          requestConfirmation: async details => {
            assert.equal(details.resumeExistingActivation, true);
            consent = true;
            if (caseName === 'changed activation') changed = true;
            return caseName !== 'cancel';
          }
        };
        if (caseName === 'resume') {
          const result = await activateAndStageNodeRenewal(opts);
          assert.equal(result.status, 'RECOVERED');
          assert.equal(result.transactionSent, false);
          assert.equal(result.transactionHash, TX_HASH);
          assert.equal(result.expiresAt, new Date((START + AUTH) * 1000).toISOString());
          assert.equal(consent, true);
          assert.equal(stopped, true);
          assert.equal(fs.existsSync(path.join(f.directory, 'active-' + tier.toLowerCase() + '-session.json')), true);
        } else if (caseName === 'cancel') {
          assert.equal((await activateAndStageNodeRenewal(opts)).status, 'CANCELLED');
          assert.equal(stopped, false);
        } else {
          await assert.rejects(activateAndStageNodeRenewal(opts));
          assert.equal(fs.existsSync(path.join(f.directory, 'active-' + tier.toLowerCase() + '-session.json')), false);
        }
        assert.equal(f.sendCount(), 0);
        assert.deepEqual(fs.readFileSync(f.authPath), oldAuth);
        assert.deepEqual(fs.readFileSync(f.keyPath), oldKey);
      } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
    });
  }
}

