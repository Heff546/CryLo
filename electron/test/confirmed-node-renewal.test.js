'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixtureStorage = require('../../node-operator/runtime/test/private-renewal-fixture');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  Wallet,
  Interface
} = require('ethers');

const {
  NODE_STAKING
} = require('../security/node-activation-checkpoint');

const {
  stageFromConfirmedActivation
} = require('../security/confirmed-node-renewal');

const {
  createValidatorRewardAuthorization
} = require('../security/validator-reward-authorization');

const FINALIZER =
  '0xF100000000000000000000000000000000000001';

const TX_HASH = '0x' + 'a1'.repeat(32);
const BLOCK_HASH = '0x' + 'b2'.repeat(32);

const NOW = Math.floor(Date.now() / 1000);
const START = NOW - 60;
const OLD_START = NOW - 3600;
const AUTH_SECONDS = 72 * 3600;

const iface = new Interface([
  'function activateNode()',
  'event NodeActivationRenewed(address indexed account,uint64 activatedAt,uint64 expiresAt)'
]);

function digest(file) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

function writePrivate(file, contents) {
  fixtureStorage.writeFileSync(file, contents, {
    mode: 0o600
  });
}

async function createFixture(tier) {
  const dir = fixtureStorage.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-confirmed-renewal-')
  );

  const owner = Wallet.createRandom();
  const previous = Wallet.createRandom();
  const nodeId = `${tier.toLowerCase()}-confirmed-test`;

  fixtureStorage.writeFileSync(
    path.join(dir, 'operator.json'),
    JSON.stringify({
      tier,
      operatorAddress: owner.address,
      nodeIdentity: {
        publicId: nodeId
      },
      contracts: {
        nodeStaking: NODE_STAKING
      }
    })
  );

  const authPath = path.join(
    dir,
    tier === 'Operator'
      ? 'authorization.json'
      : 'validator-reward-approval-authorization.json'
  );

  const keyPath = path.join(
    dir,
    tier === 'Operator'
      ? 'signing-key'
      : 'validator-session.key'
  );

  let oldAuthorization;

  if (tier === 'Operator') {
    const delegation = {
      version: 1,
      purpose: 'operator-heartbeat',
      chainId: 5546,
      operatorAddress: owner.address,
      nodeId,
      sessionAddress: previous.address,
      issuedAt:
        new Date(OLD_START * 1000).toISOString(),
      expiresAt:
        new Date(
          (OLD_START + AUTH_SECONDS) * 1000
        ).toISOString()
    };

    oldAuthorization = {
      version: 1,
      delegation,
      delegationSignature:
        await owner.signMessage(
          JSON.stringify(delegation)
        )
    };
  } else {
    const signed =
      await createValidatorRewardAuthorization({
        signer: owner,
        validatorAddress: owner.address,
        nodeId,
        finalizationContract: FINALIZER,
        activationStartedAtSeconds: OLD_START,
        activationExpiresAtSeconds:
          OLD_START + AUTH_SECONDS,
        nowMs: OLD_START * 1000,
        sessionWallet: previous
      });

    oldAuthorization = signed.authorization;
  }

  writePrivate(
    authPath,
    JSON.stringify(oldAuthorization)
  );

  writePrivate(
    keyPath,
    previous.privateKey
  );

  const evidence = path.join(
    dir,
    'epoch-progress.json'
  );

  fixtureStorage.writeFileSync(
    evidence,
    JSON.stringify({
      completedWindows: 40,
      currentWindow: 41
    })
  );

  const event = iface.encodeEventLog(
    'NodeActivationRenewed',
    [
      owner.address,
      START,
      START + AUTH_SECONDS
    ]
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
        hash: BLOCK_HASH,
        number: 120,
        timestamp: START
      };
    }
  };

  const checkpointContract = {
    async nodeTier() {
      return tier === 'Operator' ? 1n : 2n;
    },
    async getNodeActivationAt() {
      return [
        BigInt(START),
        BigInt(START + AUTH_SECONDS)
      ];
    }
  };

  const pending = path.join(
    dir,
    tier === 'Operator'
      ? 'pending-renewal'
      : 'pending-validator-renewal'
  );

  return {
    dir,
    tier,
    owner,
    previous,
    nodeId,
    provider,
    checkpointContract,
    receipt,
    pending,
    authPath,
    keyPath,
    evidence,

    options: {
      provider,
      checkpointContract,
      transactionHash: TX_HASH,
      signer: owner,
      tier,
      directory: dir,
      nodeId,
      nodeStaking: NODE_STAKING,
      finalizationContract: FINALIZER,
      activeAuthorizationPath: authPath,
      activeKeyPath: keyPath,
      nowMs: NOW * 1000
    }
  };
}

for (const tier of ['Operator', 'Validator']) {
  test(
    `${tier} stages credentials from confirmed activation`,
    async () => {
      const f = await createFixture(tier);

      try {
        const preserved = [
          f.authPath,
          f.keyPath,
          f.evidence
        ];

        const hashes = preserved.map(digest);

        const result =
          await stageFromConfirmedActivation(
            f.options
          );

        assert.equal(result.status, 'STAGED');
        assert.equal(result.tier, tier);
        assert.equal(
          result.walletAddress,
          f.owner.address
        );

        assert.equal(
          result.issuedAt,
          new Date(START * 1000).toISOString()
        );

        assert.equal(
          result.expiresAt,
          new Date(
            (START + AUTH_SECONDS) * 1000
          ).toISOString()
        );

        assert.equal(
          result.confirmations,
          2
        );

        assert.equal(
          Object.hasOwn(
            result,
            'sessionPrivateKey'
          ),
          false
        );

        assert.equal(
          Object.hasOwn(
            result,
            'signingKey'
          ),
          false
        );

        const stagedAuth = JSON.parse(
          fs.readFileSync(
            path.join(
              f.pending,
              'authorization.json'
            ),
            'utf8'
          )
        );

        assert.equal(
          stagedAuth.delegation.issuedAt,
          result.issuedAt
        );

        assert.equal(
          stagedAuth.delegation.expiresAt,
          result.expiresAt
        );

        assert.equal(
          stagedAuth.delegation.sessionAddress,
          result.sessionAddress
        );

        assert.deepEqual(
          preserved.map(digest),
          hashes
        );

        await assert.rejects(
          stageFromConfirmedActivation(
            f.options
          ),
          /(?:already pending|already exists)/i
        );

        console.log(
          `${tier.toUpperCase()}_CHECKPOINT_BOUND: PASS`
        );
        console.log(
          `${tier.toUpperCase()}_SIGNED_CREDENTIALS_STAGED: PASS`
        );
        console.log(
          `${tier.toUpperCase()}_ACTIVE_FILES_PRESERVED: PASS`
        );
        console.log(
          `${tier.toUpperCase()}_DUPLICATE_STAGING_BLOCKED: PASS`
        );
      } finally {
        fs.rmSync(f.dir, {
          recursive: true,
          force: true
        });
      }
    }
  );

  test(
    `${tier} refuses staging without a verified transaction`,
    async () => {
      const f = await createFixture(tier);

      try {
        f.receipt.logs = [];

        await assert.rejects(
          stageFromConfirmedActivation(
            f.options
          ),
          /activation event required/
        );

        assert.equal(
          fs.existsSync(f.pending),
          false
        );

        console.log(
          `${tier.toUpperCase()}_UNVERIFIED_TX_BLOCKED: PASS`
        );
      } finally {
        fs.rmSync(f.dir, {
          recursive: true,
          force: true
        });
      }
    }
  );
}
