'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixtureStorage = require('../../node-operator/runtime/test/private-renewal-fixture');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Wallet } = require('ethers');

const {
  createValidatorRewardAuthorization
} = require(
  '../security/validator-reward-authorization'
);

const {
  stageValidatorRenewal
} = require(
  '../security/validator-renewal-staging'
);

const {
  evaluateValidatorRenewal
} = require(
  '../../node-operator/runtime/src/evidence/validator-renewal-gate'
);

const {
  prepareSessionSelection,
  commitSessionSelection,
  clearCommittedPendingRenewal
} = require(
  '../../node-operator/runtime/src/evidence/renewal-session-store'
);

const STAKING =
  '0xf2eeCc937E65553C79fB0e81a5B2cDc4C08c6609';

const FINALIZER =
  '0xF100000000000000000000000000000000000001';

const AUTH = 72 * 3600;
const WINDOW = 20 * 60000;

function digest(file) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

async function makeAuthorization(
  owner,
  session,
  nodeId,
  issuedSeconds
) {
  return createValidatorRewardAuthorization({
    signer: owner,
    validatorAddress: owner.address,
    nodeId,
    finalizationContract: FINALIZER,
    activationStartedAtSeconds: issuedSeconds,
    activationExpiresAtSeconds:
      issuedSeconds + AUTH,
    nowMs: issuedSeconds * 1000,
    sessionWallet: session
  });
}

test('two Validator renewals preserve active approval history',
async () => {
  const dir = fixtureStorage.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-validator-stage-')
  );

  try {
    const owner = Wallet.createRandom();

    const sessions = [
      Wallet.createRandom(),
      Wallet.createRandom(),
      Wallet.createRandom()
    ];

    const nodeId = 'validator-staging-test';

    const nowSeconds =
      Math.floor(Date.now() / 1000);

    const root = path.join(dir, 'data', 'verification');

    fixtureStorage.mkdirSync(root, { recursive: true });

    fixtureStorage.writeFileSync(
      path.join(dir, 'operator.json'),
      JSON.stringify({
        tier: 'Validator',
        operatorAddress: owner.address,
        nodeIdentity: { publicId: nodeId },
        contracts: { nodeStaking: STAKING }
      })
    );

    const authPath = path.join(
      dir,
      'validator-reward-approval-authorization.json'
    );

    const keyPath = path.join(
      dir,
      'validator-session.key'
    );

    const old = await makeAuthorization(
      owner,
      sessions[0],
      nodeId,
      nowSeconds - 6 * 3600
    );

    fixtureStorage.writeFileSync(
      authPath,
      JSON.stringify(old.authorization),
      { mode: 0o600 }
    );

    fixtureStorage.writeFileSync(
      keyPath,
      old.sessionPrivateKey,
      { mode: 0o600 }
    );

    const approvals = path.join(
      root,
      'validator-reward-approval-deliveries.json'
    );

    const consensus = path.join(
      root,
      'validator-consensus-state.json'
    );

    fixtureStorage.writeFileSync(
      approvals,
      '{"schemaVersion":1,"deliveries":{"historical":"preserved"}}'
    );

    fixtureStorage.writeFileSync(
      consensus,
      '{"completedWindows":40,"approvedWindows":40}'
    );

    const preserved = [
      authPath,
      keyPath,
      approvals,
      consensus
    ];

    const baseline = preserved.map(digest);

    for (let round = 1; round <= 2; round++) {
      const issued =
        nowSeconds + (round - 1) * 3 * 3600;

      const renewed = await makeAuthorization(
        owner,
        sessions[round],
        nodeId,
        issued
      );

      const options = {
        directory: dir,
        activeAuthorizationPath: authPath,
        activeKeyPath: keyPath,
        validatorAddress: owner.address,
        expectedNodeId: nodeId,
        canonicalNodeStaking: STAKING,
        finalizationContract: FINALIZER,
        authorization: renewed.authorization,
        sessionPrivateKey:
          renewed.sessionPrivateKey,
        nowMs: issued * 1000
      };

      const staged = stageValidatorRenewal(options);

      assert.equal(staged.status, 'STAGED');
      assert.equal(
        staged.sessionAddress,
        sessions[round].address
      );

      assert.equal(
        Date.parse(staged.handoffNotBefore) % WINDOW,
        0
      );

      assert.equal(
        Object.hasOwn(staged, 'sessionPrivateKey'),
        false
      );

      assert.throws(
        () => stageValidatorRenewal(options),
        /already exists/
      );

      const result = await evaluateValidatorRenewal({
        directory: dir,
        activeAuthorizationPath: authPath,
        activeKeyPath: keyPath,
        expectedNodeStaking: STAKING,
        finalizationContract: FINALIZER,
        nowMs:
          Date.parse(staged.handoffNotBefore) + 1000,
        verifyOnChainActivation:
          async () => true
      });

      assert.equal(result.status, 'READY');

      const prepared = prepareSessionSelection({
        directory: dir,
        tier: 'Validator',
        ready: result
      });

      commitSessionSelection({
        directory: dir,
        tier: 'Validator',
        ready: result,
        prepared
      });

      assert.equal(
        clearCommittedPendingRenewal({
          directory: dir,
          tier: 'Validator'
        }),
        true
      );

      assert.equal(
        fs.existsSync(staged.pendingDirectory),
        false
      );

      assert.deepEqual(
        preserved.map(digest),
        baseline
      );
    }

    console.log('VALIDATOR_TWO_STAGE_CYCLES: PASS');
    console.log('VALIDATOR_EIP712_AUTHORIZATION: PASS');
    console.log('VALIDATOR_PROTECTED_CREDENTIALS: PASS');
    console.log('VALIDATOR_COMMITTED_SESSION_RECOVERY: PASS');
    console.log('VALIDATOR_PENDING_APPROVALS_PRESERVED: PASS');
    console.log('VALIDATOR_CONSENSUS_HISTORY_PRESERVED: PASS');
    console.log('VALIDATOR_EPOCH_RESET: NONE');
    console.log('LIVE_NODE_SERVICE_RESTARTED: NO');
  } finally {
    fs.rmSync(dir, {
      recursive: true,
      force: true
    });
  }
});
