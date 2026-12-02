'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixtureStorage = require('./private-renewal-fixture');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Wallet } = require('ethers');

const {
  evaluateValidatorRenewal
} = require('../src/evidence/validator-renewal-gate');

const {
  validatorRewardApprovalDelegationTypedData
} = require('../src/evidence/validator-reward-approval-eip712');

const STAKING =
  '0xf2eeCc937E65553C79fB0e81a5B2cDc4C08c6609';

const FINALIZER =
  '0xF100000000000000000000000000000000000001';

const NOW =
  Date.parse('2026-11-28T12:07:00.000Z');

const WINDOW = 20 * 60000;
const AUTH = 72 * 3600000;

function hash(file) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

async function authorization(owner, session, nodeId, issued) {
  const delegation = {
    version: 2,
    purpose: 'validator-reward-approval',
    chainId: 5546,
    validatorAddress: owner.address,
    nodeId,
    sessionAddress: session.address,
    finalizationContract: FINALIZER,
    issuedAt: new Date(issued).toISOString(),
    expiresAt: new Date(issued + AUTH).toISOString()
  };

  const typed =
    validatorRewardApprovalDelegationTypedData(delegation);

  return {
    version: 2,
    delegation,
    delegationSignature:
      await owner.signTypedData(
        typed.domain,
        typed.types,
        typed.value
      )
  };
}

test('Validator renewal preserves pending approvals and epoch evidence',
async () => {
  const dir = fixtureStorage.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-validator-renewal-')
  );

  try {
    const owner = Wallet.createRandom();
    const oldSession = Wallet.createRandom();
    const newSession = Wallet.createRandom();

    const nodeId =
      'validator-' + owner.address.slice(2).toLowerCase();

    const boundary =
      (Math.floor(NOW / WINDOW) + 1) * WINDOW;

    const pending = path.join(
      dir, 'pending-validator-renewal'
    );

    const data = path.join(
      dir, 'data', 'verification'
    );

    fixtureStorage.mkdirSync(pending, { mode: 0o700 });
    fixtureStorage.mkdirSync(data, { recursive: true });

    const activeAuth = path.join(
      dir, 'validator-authorization.json'
    );

    const activeKey = path.join(
      dir, 'validator-session.key'
    );

    const deliveries = path.join(
      data, 'validator-reward-approval-deliveries.json'
    );

    const consensus = path.join(
      data, 'validator-consensus-state.json'
    );

    fixtureStorage.writeFileSync(
      path.join(dir, 'operator.json'),
      JSON.stringify({
        tier: 'Validator',
        operatorAddress: owner.address,
        nodeIdentity: { publicId: nodeId },
        contracts: { nodeStaking: STAKING }
      })
    );

    fixtureStorage.writeFileSync(
      activeAuth,
      JSON.stringify(await authorization(
        owner, oldSession, nodeId, NOW - 24 * 3600000
      )),
      { mode: 0o600 }
    );

    fixtureStorage.writeFileSync(
      activeKey,
      oldSession.privateKey,
      { mode: 0o600 }
    );

    const renewed = await authorization(
      owner, newSession, nodeId, NOW
    );

    fixtureStorage.writeFileSync(
      path.join(pending, 'authorization.json'),
      JSON.stringify(renewed),
      { mode: 0o600 }
    );

    fixtureStorage.writeFileSync(
      path.join(pending, 'session.key'),
      newSession.privateKey,
      { mode: 0o600 }
    );

    fixtureStorage.writeFileSync(
      path.join(pending, 'transition.json'),
      JSON.stringify({
        version: 1,
        chainId: 5546,
        validatorAddress: owner.address,
        nodeStaking: STAKING,
        finalizationContract: FINALIZER,
        handoffNotBefore:
          new Date(boundary).toISOString(),
        previousExpiresAt:
          new Date(NOW - 24 * 3600000 + AUTH).toISOString(),
        renewedExpiresAt:
          new Date(NOW + AUTH).toISOString()
      }),
      { mode: 0o600 }
    );

    fixtureStorage.writeFileSync(deliveries,
      '{"schemaVersion":1,"deliveries":{"pending":"preserved"}}'
    );

    fixtureStorage.writeFileSync(consensus,
      '{"completedWindows":40,"approvedWindows":40}'
    );

    const preserved = [
      activeAuth,
      activeKey,
      deliveries,
      consensus
    ];

    const before = preserved.map(hash);

    let chainChecks = 0;

    const args = {
      directory: dir,
      activeAuthorizationPath: activeAuth,
      activeKeyPath: activeKey,
      expectedNodeStaking: STAKING,
      finalizationContract: FINALIZER,
      verifyOnChainActivation: async () => {
        chainChecks++;
        return true;
      }
    };

    const waiting = await evaluateValidatorRenewal({
      ...args,
      nowMs: NOW
    });

    assert.equal(
      waiting.status,
      'WAITING_FOR_BOUNDARY'
    );

    assert.equal(chainChecks, 0);

    const ready = await evaluateValidatorRenewal({
      ...args,
      nowMs: boundary + 1000
    });

    assert.equal(ready.status, 'READY');
    assert.equal(ready.sessionAddress, newSession.address);
    assert.equal(chainChecks, 1);

    for (let i = 0; i < preserved.length; i++) {
      assert.equal(hash(preserved[i]), before[i]);
    }

    await assert.rejects(
      evaluateValidatorRenewal({
        ...args,
        nowMs: boundary + 1000,
        verifyOnChainActivation: async () => false
      }),
      /not confirmed on-chain/
    );

    await assert.rejects(
      evaluateValidatorRenewal({
        ...args,
        nowMs: boundary + 1000,
        finalizationContract:
          Wallet.createRandom().address
      }),
      /finalization contract mismatch/
    );

    console.log('VALIDATOR_EIP712_SIGNATURE: PASS');
    console.log('VALIDATOR_SESSION_KEY: PASS');
    console.log('PREVIOUS_AUTHORIZATION_PRESERVED: PASS');
    console.log('PENDING_APPROVALS_PRESERVED: PASS');
    console.log('CONSENSUS_HISTORY_PRESERVED: PASS');
    console.log('SAFE_BOUNDARY_REQUIRED: PASS');
    console.log('ONCHAIN_VERIFICATION_REQUIRED: PASS');
    console.log('SESSION_SWITCH: NOT PERFORMED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
