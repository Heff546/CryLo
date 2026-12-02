'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixtureStorage = require('./private-renewal-fixture');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  Wallet
} = require('ethers');

const {
  createLocalHeartbeatRuntime
} = require('../src/evidence/local-heartbeat-runtime');

const {
  createOperatorPeerTracker
} = require('../src/evidence/operator-peer-tracker');

const {
  createValidatorRewardApprovalRuntime
} = require('../src/evidence/validator-reward-approval-runtime');

const {
  validatorRewardApprovalDelegationTypedData
} = require('../src/evidence/validator-reward-approval-eip712');

const {
  REWARD_ELIGIBLE
} = require('../src/evidence/validator-reward-eligibility-state');

const {
  createRenewalOperationQueue
} = require('../src/evidence/renewal-operation-queue');

const {
  createRenewalSessionSlot,
  createRenewalHandoffCoordinator
} = require('../src/evidence/renewal-handoff-coordinator');

const {
  createOperatorRenewalCandidate,
  createValidatorRenewalCandidate
} = require('../src/evidence/renewal-runtime-candidates');

const FINALIZER =
  '0xF100000000000000000000000000000000000001';

const HOUR = 3600000;
const AUTH_MS = 72 * HOUR;

const NOW =
  Math.floor(Date.now() / 1000) * 1000;

function digest(file) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

function temporaryDirectory() {
  return fixtureStorage.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-real-handoff-')
  );
}

function writePrivate(file, value) {
  fixtureStorage.writeFileSync(file, value, {
    mode: 0o600
  });
}

async function signedAuthorization(
  tier,
  owner,
  session,
  nodeId,
  issued
) {
  const issuedAt =
    new Date(issued).toISOString();

  const expiresAt =
    new Date(issued + AUTH_MS).toISOString();

  if (tier === 'Operator') {
    const delegation = {
      version: 1,
      purpose: 'operator-heartbeat',
      chainId: 5546,
      operatorAddress: owner.address,
      nodeId,
      sessionAddress: session.address,
      issuedAt,
      expiresAt
    };

    return {
      version: 1,
      delegation,
      delegationSignature:
        await owner.signMessage(
          JSON.stringify(delegation)
        )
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
    issuedAt,
    expiresAt
  };

  const typed =
    validatorRewardApprovalDelegationTypedData(
      delegation
    );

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

async function fixture(tier) {
  const directory = temporaryDirectory();

  const owner = Wallet.createRandom();
  const previousSession = Wallet.createRandom();
  const nextSession = Wallet.createRandom();

  const nodeId = `${tier.toLowerCase()}-runtime-handoff`;

  const keyName =
    tier === 'Operator'
      ? 'signing-key'
      : 'session.key';

  const pendingName =
    tier === 'Operator'
      ? 'pending-renewal'
      : 'pending-validator-renewal';

  const pendingDirectory =
    path.join(directory, pendingName);

  const dataDirectory =
    path.join(directory, 'node-data');

  const verification =
    path.join(dataDirectory, 'verification');

  fixtureStorage.mkdirSync(pendingDirectory, { mode: 0o700 });
  fixtureStorage.mkdirSync(verification, { recursive: true });

  const oldAuth =
    path.join(directory, 'authorization.json');

  const oldKey =
    path.join(directory, 'active.key');

  const pendingAuth =
    path.join(pendingDirectory, 'authorization.json');

  const pendingKey =
    path.join(pendingDirectory, keyName);

  const previousAuthorization =
    await signedAuthorization(
      tier,
      owner,
      previousSession,
      nodeId,
      NOW - HOUR
    );

  const renewedAuthorization =
    await signedAuthorization(
      tier,
      owner,
      nextSession,
      nodeId,
      NOW
    );

  writePrivate(
    oldAuth,
    JSON.stringify(previousAuthorization)
  );

  writePrivate(
    oldKey,
    previousSession.privateKey
  );

  writePrivate(
    pendingAuth,
    JSON.stringify(renewedAuthorization)
  );

  writePrivate(
    pendingKey,
    nextSession.privateKey
  );

  writePrivate(
    path.join(pendingDirectory, 'transition.json'),
    JSON.stringify({
      renewedExpiresAt:
        renewedAuthorization.delegation.expiresAt
    })
  );

  const epochFile =
    path.join(verification, 'epoch-progress.json');

  fixtureStorage.writeFileSync(
    epochFile,
    '{"completedWindows":40,"activeWindow":41}'
  );

  return {
    directory,
    dataDirectory,
    verification,
    owner,
    nodeId,
    previousSession,
    nextSession,
    oldAuth,
    oldKey,
    epochFile,
    pendingAuth,
    pendingKey,

    ready: {
      status: 'READY',
      sessionAddress: nextSession.address,
      authorizationPath: pendingAuth,
      signingKeyPath: pendingKey
    }
  };
}

test(
  'Operator handoff reconstructs real heartbeat and peer runtimes',
  async () => {
    const f = await fixture('Operator');

    try {
      const outputPath =
        path.join(f.dataDirectory, 'heartbeat.json');

      const sequenceStatePath =
        path.join(f.dataDirectory, 'sequence.json');

      const peerStatePath =
        path.join(
          f.verification,
          'operator-peer-windows.json'
        );

      // Existing finalized evidence has a persistent
      // location which must not change.
      fixtureStorage.writeFileSync(
        peerStatePath,
        JSON.stringify({
          version: 2,
          peers: {},
          finalized: []
        })
      );

      const oldHeartbeat =
        await createLocalHeartbeatRuntime({
          operatorAddress: f.owner.address,
          nodeId: f.nodeId,
          authorizationPath: f.oldAuth,
          keyPath: f.oldKey,
          outputPath,
          sequenceStatePath
        });

      const oldPeerTracker =
        await createOperatorPeerTracker({
          reportingOperatorAddress:
            f.owner.address,
          reportingNodeId:
            f.nodeId,
          reportingSessionAddress:
            oldHeartbeat.sessionAddress,
          signUptimeReport:
            oldHeartbeat.signUptimeReport,
          statePath: peerStatePath
        });

      const preserved = [
        f.oldAuth,
        f.oldKey,
        f.epochFile,
        peerStatePath
      ];

      const hashes = preserved.map(digest);

      const slot = createRenewalSessionSlot({
        sessionAddress:
          oldHeartbeat.sessionAddress,
        heartbeatRuntime: oldHeartbeat,
        peerTracker: oldPeerTracker
      });

      const queue =
        createRenewalOperationQueue();

      const coordinator =
        createRenewalHandoffCoordinator({
          tier: 'Operator',
          directory: f.directory,
          signingQueue: queue,
          sessionSlot: slot,
          evaluateRenewal:
            async () => f.ready,

          createCandidate:
            prepared =>
              createOperatorRenewalCandidate({
                prepared,
                operatorAddress: f.owner.address,
                nodeId: f.nodeId,
                activeHeartbeatRuntime:
                  slot.current().heartbeatRuntime,
                activePeerTracker:
                  slot.current().peerTracker
              })
        });

      const result =
        await coordinator.attemptHandoff();

      assert.equal(result.status, 'COMMITTED');

      const active = slot.current();

      assert.equal(
        active.heartbeatRuntime.sessionAddress,
        f.nextSession.address
      );

      assert.equal(
        active.heartbeatRuntime.outputPath,
        outputPath
      );

      assert.equal(
        active.heartbeatRuntime.sequenceStatePath,
        sequenceStatePath
      );

      assert.equal(
        active.peerTracker.statePath,
        peerStatePath
      );

      assert.deepEqual(
        preserved.map(digest),
        hashes
      );

      console.log('REAL_OPERATOR_HEARTBEAT_RUNTIME: PASS');
      console.log('REAL_OPERATOR_PEER_TRACKER: PASS');
      console.log('ORIGINAL_SEQUENCE_PATH_PRESERVED: PASS');
      console.log('ORIGINAL_PEER_EVIDENCE_PRESERVED: PASS');
      console.log('OPERATOR_EPOCH_RESET: NONE');
    } finally {
      fs.rmSync(f.directory, {
        recursive: true,
        force: true
      });
    }
  }
);

test(
  'Operator candidate rejects unfinished peer windows',
  async () => {
    const f = await fixture('Operator');

    try {
      const heartbeat =
        await createLocalHeartbeatRuntime({
          operatorAddress: f.owner.address,
          nodeId: f.nodeId,
          authorizationPath: f.oldAuth,
          keyPath: f.oldKey,
          outputPath:
            path.join(f.dataDirectory, 'heartbeat.json'),
          sequenceStatePath:
            path.join(f.dataDirectory, 'sequence.json')
        });

      await assert.rejects(
        createOperatorRenewalCandidate({
          prepared: {
            sessionAddress: f.nextSession.address,
            authorizationPath: f.pendingAuth,
            signingKeyPath: f.pendingKey
          },
          operatorAddress: f.owner.address,
          nodeId: f.nodeId,
          activeHeartbeatRuntime: heartbeat,
          activePeerTracker: {
            statePath:
              path.join(f.verification, 'peer.json'),
            getAllPeerStates: async () => [
              { windowComplete: false }
            ]
          }
        }),
        /Unfinalized Operator peer windows/
      );

      console.log('ACTIVE_PEER_WINDOW_HANDOFF_BLOCKED: PASS');
    } finally {
      fs.rmSync(f.directory, {
        recursive: true,
        force: true
      });
    }
  }
);

test(
  'Validator handoff retains deliverable old-session approvals',
  async () => {
    const f = await fixture('Validator');
    let adoptedApprovalRuntime = null;

    try {
      const queue =
        createRenewalOperationQueue();

      const env = {
        CRYLONEXUS_VALIDATOR_REWARD_APPROVAL_AUTHORIZATION_FILE:
          f.oldAuth,
        CRYLONEXUS_VALIDATOR_SESSION_KEY_FILE:
          f.oldKey,
        CRYLONEXUS_REWARD_SUBMIT_HOST:
          '127.0.0.1',
        CRYLONEXUS_REWARD_SUBMIT_PORT:
          '19999'
      };

      const received = [];

      async function sendApproval(envelope) {
        received.push(envelope);
        return { accepted: true };
      }

      const oldRuntime =
        await createValidatorRewardApprovalRuntime({
          validatorAddress: f.owner.address,
          validatorNodeId: f.nodeId,
          dataDirectory: f.dataDirectory,
          env,
          signingQueue: queue,
          nowMs: NOW,
          sendApproval
        });

      const decision = {
        observedOperatorAddress:
          '0x1111111111111111111111111111111111111111',
        observedNodeId: 'operator-existing-window',
        windowStartedAt:
          new Date(NOW - 40 * 60000).toISOString(),
        windowEndedAt:
          new Date(NOW - 20 * 60000).toISOString(),
        authorizationId: '0x' + '11'.repeat(32),
        verificationId: '0x' + '22'.repeat(32),
        decisionId: '0x' + '33'.repeat(32),
        contractOutcome: 'CONTRACT_VERIFIED',
        contractReasonCode: 'VERIFIED',
        rewardEligibility: REWARD_ELIGIBLE
      };

      const queued =
        await oldRuntime.enqueueDecisions([
          decision
        ]);

      assert.equal(queued.createdCount, 1);

      const deliveryStatePath =
        oldRuntime.deliveryStatePath;

      const deliveryBefore =
        digest(deliveryStatePath);

      const epochBefore =
        digest(f.epochFile);

      const slot = createRenewalSessionSlot({
        sessionAddress:
          oldRuntime.sessionAddress,
        approvalRuntime: oldRuntime
      });

      const coordinator =
        createRenewalHandoffCoordinator({
          tier: 'Validator',
          directory: f.directory,
          signingQueue: queue,
          sessionSlot: slot,
          evaluateRenewal:
            async () => f.ready,

          createCandidate:
            prepared =>
              createValidatorRenewalCandidate({
                prepared,
                validatorAddress: f.owner.address,
                validatorNodeId: f.nodeId,
                dataDirectory: f.dataDirectory,
                activeApprovalRuntime:
                  slot.current().approvalRuntime,
                env,
                signingQueue: queue,
                sendApproval,
                nowMs: NOW
              })
        });

      const result =
        await coordinator.attemptHandoff();

      assert.equal(result.status, 'COMMITTED');

      const active = slot.current();

      adoptedApprovalRuntime =
        active.approvalRuntime;

      assert.equal(
        oldRuntime.isRetired(),
        true
      );

      assert.equal(
        active.approvalRuntime.sessionAddress,
        f.nextSession.address
      );

      // No queue entry is discarded during the
      // credential handoff.
      assert.equal(
        digest(deliveryStatePath),
        deliveryBefore
      );

      assert.equal(
        digest(f.epochFile),
        epochBefore
      );

      // The new runtime must deliver the old signed
      // approval with its original delegation intact.
      const delivery =
        await active.approvalRuntime.processPending();

      assert.equal(delivery.deliveredCount, 1);
      assert.equal(received.length, 1);

      assert.equal(
        received[0].approval.approvingSessionAddress,
        f.previousSession.address
      );

      assert.equal(
        received[0].authorization.delegation.sessionAddress,
        f.previousSession.address
      );

      assert.equal(
        digest(f.epochFile),
        epochBefore
      );

      console.log('REAL_VALIDATOR_APPROVAL_RUNTIME: PASS');
      console.log('OLD_SIGNED_APPROVAL_DELIVERED: PASS');
      console.log('ORIGINAL_DELEGATION_PRESERVED: PASS');
      console.log('VALIDATOR_DELIVERY_QUEUE_PRESERVED: PASS');
      console.log('VALIDATOR_EPOCH_RESET: NONE');
    } finally {
      adoptedApprovalRuntime?.stop();

      fs.rmSync(f.directory, {
        recursive: true,
        force: true
      });
    }
  }
);
