'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');

const {
  createRenewalSessionSlot
} = require('../src/evidence/renewal-handoff-coordinator');

const {
  createOperatorSessionRouter
} = require('../src/evidence/operator-session-router');

const {
  createRenewalOperationQueue
} = require('../src/evidence/renewal-operation-queue');

function createSession(label, events) {
  const wallet = Wallet.createRandom();

  const heartbeatRuntime = {
    sessionAddress: wallet.address,

    async writeHeartbeat() {
      events.push(`${label}:heartbeat`);

      return {
        sessionAddress: wallet.address
      };
    },

    signObservation(observation) {
      events.push(`${label}:sign-observation`);

      return {
        ...observation,
        sessionAddress: wallet.address
      };
    }
  };

  const peerTracker = {
    async recordObservation(observation) {
      assert.equal(
        observation.sessionAddress,
        wallet.address
      );

      events.push(`${label}:record-observation`);
    },

    async getAllPeerStates() {
      events.push(`${label}:read-peer-state`);
      return [];
    },

    async finalizePeerWindow() {
      throw new Error(
        'No completed peer windows expected'
      );
    }
  };

  return {
    sessionAddress: wallet.address,
    heartbeatRuntime,
    peerTracker
  };
}

test(
  'Operator router follows replacement session after adoption',
  async () => {
    const events = [];

    const previous =
      createSession('old', events);

    const replacement =
      createSession('new', events);

    const slot =
      createRenewalSessionSlot(previous);

    const router =
      createOperatorSessionRouter({
        sessionSlot: slot
      });

    const queue =
      createRenewalOperationQueue();

    await queue.runExclusive(async () => {
      await router.writeHeartbeat({});

      await router.signAndRecordObservation({
        id: 'old-observation'
      });
    });

    await queue.runExclusive(async () => {
      slot.adoptValidated(replacement);
    });

    await queue.runExclusive(async () => {
      const signed =
        await router.writeHeartbeat({});

      assert.equal(
        signed.sessionAddress,
        replacement.sessionAddress
      );

      const observation =
        await router.signAndRecordObservation({
          id: 'new-observation'
        });

      assert.equal(
        observation.sessionAddress,
        replacement.sessionAddress
      );

      const result =
        await router.finalizeCompletedWindows();

      assert.equal(result.finalizedCount, 0);
    });

    assert.deepEqual(events, [
      'old:heartbeat',
      'old:sign-observation',
      'old:record-observation',
      'new:heartbeat',
      'new:sign-observation',
      'new:record-observation',
      'new:read-peer-state'
    ]);

    console.log('OPERATOR_CURRENT_HEARTBEAT_SIGNER: PASS');
    console.log('OPERATOR_CURRENT_OBSERVATION_SIGNER: PASS');
    console.log('OPERATOR_CURRENT_PEER_TRACKER: PASS');
    console.log('OLD_SIGNER_NOT_REUSED: PASS');
  }
);

test(
  'blocked session prevents every routed signing operation',
  async () => {
    const session = createSession('old', []);

    const slot =
      createRenewalSessionSlot(session);

    const router =
      createOperatorSessionRouter({
        sessionSlot: slot
      });

    slot.block();

    await assert.rejects(
      router.writeHeartbeat({}),
      /Signing disabled/
    );

    await assert.rejects(
      router.signAndRecordObservation({}),
      /Signing disabled/
    );

    await assert.rejects(
      router.finalizeCompletedWindows(),
      /Signing disabled/
    );

    console.log('POSTCOMMIT_BLOCK_STOPS_HEARTBEATS: PASS');
    console.log('POSTCOMMIT_BLOCK_STOPS_OBSERVATIONS: PASS');
    console.log('POSTCOMMIT_BLOCK_STOPS_FINALIZATION: PASS');
  }
);
