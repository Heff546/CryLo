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

async function fixture(tier) {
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
      contracts: { nodeStaking: NODE_STAKING }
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

  const oldStart = NOW - 3600;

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

    async getNodeActivationAt() {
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
