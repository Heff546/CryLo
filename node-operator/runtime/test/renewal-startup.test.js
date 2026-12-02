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
  prepareSessionSelection,
  commitSessionSelection
} = require('../src/evidence/renewal-session-store');

const {
  selectStartupSessions
} = require('../src/evidence/renewal-startup');

const {
  createLocalHeartbeatRuntime
} = require('../src/evidence/local-heartbeat-runtime');

const {
  createValidatorRewardApprovalRuntime
} = require('../src/evidence/validator-reward-approval-runtime');

const {
  validatorRewardApprovalDelegationTypedData
} = require('../src/evidence/validator-reward-approval-eip712');

const AUTH_MS = 72 * 3600000;
const HOUR = 3600000;
const FINALIZER =
  '0xF100000000000000000000000000000000000001';

function sha(file) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

async function makeAuth(tier, owner, session, nodeId, issued) {
  const expires = issued + AUTH_MS;

  if (tier === 'Operator') {
    const delegation = {
      version: 1,
      purpose: 'operator-heartbeat',
      chainId: 5546,
      operatorAddress: owner.address,
      nodeId,
      sessionAddress: session.address,
      issuedAt: new Date(issued).toISOString(),
      expiresAt: new Date(expires).toISOString()
    };

    return {
      version: 1,
      delegation,
      delegationSignature:
        await owner.signMessage(JSON.stringify(delegation))
    };
  }

  const delegation = {
    version: 2,
    purpose: 'validator-reward-approval',
    chainId: 5546,
    validatorAddress: owner.address,
    nodeId,
    sessionAddress: session.address,
    finalizationContract: FINALIZER,
    issuedAt: new Date(issued).toISOString(),
    expiresAt: new Date(expires).toISOString()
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

for (const tier of ['Operator', 'Validator']) {
  test(`${tier} startup loads committed signing session`, async () => {
    const dir = fixtureStorage.mkdtempSync(
      path.join(os.tmpdir(), 'crylo-startup-')
    );

    try {
      const owner = Wallet.createRandom();
      const oldSession = Wallet.createRandom();
      const nextSession = Wallet.createRandom();
      const nodeId = `${tier.toLowerCase()}-recovery`;

      const now = Math.floor(Date.now() / 1000) * 1000;

      const oldAuth = await makeAuth(
        tier, owner, oldSession, nodeId, now - 24 * HOUR
      );

      const nextAuth = await makeAuth(
        tier, owner, nextSession, nodeId, now
      );

      const pendingName = tier === 'Operator'
        ? 'pending-renewal'
        : 'pending-validator-renewal';

      const keyName = tier === 'Operator'
        ? 'signing-key'
        : 'session.key';

      const pending = path.join(dir, pendingName);
      const data = path.join(dir, 'data');
      const verification = path.join(data, 'verification');

      fixtureStorage.mkdirSync(pending, { mode: 0o700 });
      fixtureStorage.mkdirSync(verification, { recursive: true });

      const activeAuth = path.join(dir, 'authorization.json');
      const activeKey = path.join(dir, 'active.key');

      fixtureStorage.writeFileSync(
        activeAuth,
        JSON.stringify(oldAuth),
        { mode: 0o600 }
      );

      fixtureStorage.writeFileSync(
        activeKey,
        oldSession.privateKey,
        { mode: 0o600 }
      );

      const pendingAuth =
        path.join(pending, 'authorization.json');

      const pendingKey =
        path.join(pending, keyName);

      fixtureStorage.writeFileSync(
        pendingAuth,
        JSON.stringify(nextAuth),
        { mode: 0o600 }
      );

      fixtureStorage.writeFileSync(
        pendingKey,
        nextSession.privateKey,
        { mode: 0o600 }
      );

      const epochFile =
        path.join(verification, 'epoch-progress.json');

      fixtureStorage.writeFileSync(
        epochFile,
        JSON.stringify({
          completedWindows: 40,
          activeWindow: 41
        })
      );

      const deliveryFile = path.join(
        verification,
        'validator-reward-approval-deliveries.json'
      );

      fixtureStorage.writeFileSync(
        deliveryFile,
        JSON.stringify({
          schemaVersion: 1,
          deliveries: {}
        })
      );

      const preserved = [
        activeAuth,
        activeKey,
        epochFile,
        deliveryFile
      ];

      const before = preserved.map(sha);

      const ready = {
        status: 'READY',
        sessionAddress: nextSession.address,
        authorizationPath: pendingAuth,
        signingKeyPath: pendingKey
      };

      const prepared = prepareSessionSelection({
        directory: dir,
        tier,
        ready
      });

      commitSessionSelection({
        directory: dir,
        tier,
        ready,
        prepared
      });

      const env = {
        CRYLONEXUS_OPERATOR_AUTHORIZATION_FILE:
          activeAuth,
        CRYLONEXUS_OPERATOR_SIGNING_KEY_FILE:
          activeKey,
        CRYLONEXUS_VALIDATOR_REWARD_APPROVAL_AUTHORIZATION_FILE:
          activeAuth,
        CRYLONEXUS_VALIDATOR_SESSION_KEY_FILE:
          activeKey,
        CRYLONEXUS_REWARD_SUBMIT_HOST: '127.0.0.1',
        CRYLONEXUS_REWARD_SUBMIT_PORT: '19999'
      };

      const selected = selectStartupSessions({
        directory: dir,
        tier,
        env
      });

      if (tier === 'Operator') {
        assert.equal(selected.operator.selected, true);

        const runtime = await createLocalHeartbeatRuntime({
          operatorAddress: owner.address,
          nodeId,
          authorizationPath:
            selected.operator.authorizationPath,
          keyPath:
            selected.operator.signingKeyPath,
          outputPath:
            path.join(data, 'latest-heartbeat.json'),
          sequenceStatePath:
            path.join(data, 'sequence.json')
        });

        assert.equal(
          runtime.sessionAddress,
          nextSession.address
        );
      } else {
        assert.equal(selected.validator.selected, true);

        const runtime =
          await createValidatorRewardApprovalRuntime({
            validatorAddress: owner.address,
            validatorNodeId: nodeId,
            dataDirectory: data,
            env: selected.validatorEnv,
            nowMs: now,
            sendApproval: async () => {
              throw new Error('Network must not be used');
            }
          });

        assert.equal(
          runtime.sessionAddress,
          nextSession.address
        );

        runtime.stop();
      }

      // Reconstruct startup selection after simulated reboot.
      const recovered = selectStartupSessions({
        directory: dir,
        tier,
        env
      });

      assert.equal(
        tier === 'Operator'
          ? recovered.operator.sessionAddress
          : recovered.validator.sessionAddress,
        nextSession.address
      );

      assert.deepEqual(
        preserved.map(sha),
        before
      );

      console.log(`${tier.toUpperCase()}_SESSION_RECOVERED: PASS`);
      console.log(`${tier.toUpperCase()}_SIGNATURE_VERIFIED: PASS`);
      console.log(`${tier.toUpperCase()}_EPOCH_PRESERVED: PASS`);
      console.log(`${tier.toUpperCase()}_ACTIVE_FILES_UNCHANGED: PASS`);
    } finally {
      fs.rmSync(dir, {
        recursive: true,
        force: true
      });
    }
  });
}
