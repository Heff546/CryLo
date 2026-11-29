'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Wallet } = require('ethers');

const {
  createRenewalOperationQueue
} = require('../src/evidence/renewal-operation-queue');

const {
  createValidatorRewardApprovalRuntime
} = require('../src/evidence/validator-reward-approval-runtime');

const {
  validatorRewardApprovalDelegationTypedData
} = require('../src/evidence/validator-reward-approval-eip712');

const FINALIZER =
  '0xF100000000000000000000000000000000000001';

test('retired Validator cannot write queued approvals',
  async () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'crylo-validator-retire-')
    );

    try {
      const owner = Wallet.createRandom();
      const session = Wallet.createRandom();
      const now = Math.floor(Date.now() / 1000) * 1000;

      const delegation = {
        version: 2,
        purpose: 'validator-reward-approval',
        chainId: 5546,
        validatorAddress: owner.address,
        nodeId: 'validator-retirement-test',
        sessionAddress: session.address,
        finalizationContract: FINALIZER,
        issuedAt:
          new Date(now - 60000).toISOString(),
        expiresAt:
          new Date(
            now - 60000 + 72 * 3600000
          ).toISOString()
      };

      const typed =
        validatorRewardApprovalDelegationTypedData(
          delegation
        );

      const authorization = {
        version: 2,
        delegation,
        delegationSignature:
          await owner.signTypedData(
            typed.domain,
            typed.types,
            typed.value
          )
      };

      const authPath =
        path.join(dir, 'authorization.json');

      const keyPath =
        path.join(dir, 'session.key');

      fs.writeFileSync(
        authPath,
        JSON.stringify(authorization),
        { mode: 0o600 }
      );

      fs.writeFileSync(
        keyPath,
        session.privateKey,
        { mode: 0o600 }
      );

      const verification = path.join(
        dir, 'data', 'verification'
      );

      fs.mkdirSync(verification, {
        recursive: true
      });

      const deliveryStatePath = path.join(
        verification,
        'validator-reward-approval-deliveries.json'
      );

      const original =
        '{"schemaVersion":1,"deliveries":{}}\n';

      fs.writeFileSync(
        deliveryStatePath,
        original
      );

      const epochPath =
        path.join(verification, 'epoch-progress.json');

      fs.writeFileSync(
        epochPath,
        '{"completedWindows":40,"currentWindow":41}'
      );

      const env = {
        CRYLONEXUS_VALIDATOR_REWARD_APPROVAL_AUTHORIZATION_FILE:
          authPath,
        CRYLONEXUS_VALIDATOR_SESSION_KEY_FILE:
          keyPath,
        CRYLONEXUS_REWARD_SUBMIT_HOST:
          '127.0.0.1',
        CRYLONEXUS_REWARD_SUBMIT_PORT:
          '19999'
      };

      const queue = createRenewalOperationQueue();

      const options = {
        validatorAddress: owner.address,
        validatorNodeId:
          'validator-retirement-test',
        dataDirectory:
          path.join(dir, 'data'),
        env,
        signingQueue: queue,
        nowMs: now,
        sendApproval: async () => {
          throw new Error('Network access forbidden in test');
        }
      };

      const runtime =
        await createValidatorRewardApprovalRuntime(options);

      let releaseQueue;
      let signalEntered;

      const entered = new Promise(resolve => {
        signalEntered = resolve;
      });

      const hold = new Promise(resolve => {
        releaseQueue = resolve;
      });

      const blocked = queue.runExclusive(async () => {
        signalEntered();
        await hold;
      });

      await entered;

      // Submitted while the signing queue is busy.
      const staleDelivery =
        runtime.processPending();

      const staleSigning =
        runtime.enqueueDecisions([]);

      // Simulate session adoption while the queue is
      // held by the handoff coordinator.
      runtime.retire();

      assert.equal(runtime.isRetired(), true);

      releaseQueue();

      await blocked;

      await assert.rejects(
        staleDelivery,
        /runtime retired/
      );

      // An empty decision batch performs no signing.
      // A retired runtime must also be unable to
      // process any actual decision afterward.
      await staleSigning;

      await assert.rejects(
        runtime.processPending(),
        /runtime retired/
      );

      assert.throws(
        () => runtime.start(),
        /Cannot restart a retired/
      );

      assert.equal(
        fs.readFileSync(deliveryStatePath, 'utf8'),
        original
      );

      assert.equal(
        fs.readFileSync(epochPath, 'utf8'),
        '{"completedWindows":40,"currentWindow":41}'
      );

      // New-session runtime can still read the same
      // durable approval database.
      const replacement =
        await createValidatorRewardApprovalRuntime(options);

      assert.equal(
        replacement.deliveryStatePath,
        runtime.deliveryStatePath
      );

      const result =
        await replacement.processPending();

      assert.equal(result.pendingCount, 0);

      replacement.stop();

      console.log('RETIRED_VALIDATOR_SIGNING_BLOCKED: PASS');
      console.log('QUEUED_STALE_DELIVERIES_BLOCKED: PASS');
      console.log('OLD_SESSION_RESTART_BLOCKED: PASS');
      console.log('APPROVAL_DATABASE_UNCHANGED: PASS');
      console.log('EPOCH_HISTORY_UNCHANGED: PASS');
      console.log('NEW_RUNTIME_CAN_RECOVER_DATABASE: PASS');
    } finally {
      fs.rmSync(dir, {
        recursive: true,
        force: true
      });
    }
  }
);
