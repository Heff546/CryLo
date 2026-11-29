'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');

const {
  createRenewalSessionSlot
} = require('../src/evidence/renewal-handoff-coordinator');

const {
  createRenewalOperationQueue
} = require('../src/evidence/renewal-operation-queue');

const {
  createValidatorSessionRouter
} = require('../src/evidence/validator-session-router');

function makeSession(label, events) {
  const sessionAddress = Wallet.createRandom().address;

  let retired = false;
  let started = false;

  const approvalRuntime = {
    sessionAddress,

    async enqueueDecisions(decisions) {
      if (retired) {
        throw new Error(
          'Retired Validator signer cannot enqueue approvals'
        );
      }

      events.push(
        `${label}:enqueue:${decisions.length}`
      );

      return {
        createdCount: decisions.length,
        existingCount: 0
      };
    },

    async processPending() {
      if (retired) {
        throw new Error(
          'Retired Validator signer cannot deliver approvals'
        );
      }

      events.push(`${label}:delivery`);

      return {
        deliveredCount: 1,
        retryableErrorCount: 0
      };
    },

    start() {
      if (retired) {
        throw new Error(
          'Retired Validator signer cannot restart'
        );
      }

      started = true;
      events.push(`${label}:start`);
    },

    stop() {
      started = false;
    },

    retire() {
      retired = true;
      started = false;
      events.push(`${label}:retire`);
    },

    isRetired() {
      return retired;
    },

    isStarted() {
      return started;
    }
  };

  return Object.freeze({
    sessionAddress,
    approvalRuntime
  });
}

test(
  'Validator approvals follow the newly adopted session',
  async () => {
    const events = [];

    const oldSession = makeSession('old', events);
    const newSession = makeSession('new', events);

    const sessionSlot =
      createRenewalSessionSlot(oldSession);

    const router =
      createValidatorSessionRouter({
        sessionSlot
      });

    const queue =
      createRenewalOperationQueue();

    await queue.runExclusive(async () => {
      assert.equal(
        router.sessionAddress(),
        oldSession.sessionAddress
      );

      await router.enqueueDecisions([
        { id: 'old-decision' }
      ]);

      await router.processPending();
    });

    await queue.runExclusive(async () => {
      sessionSlot.adoptValidated(newSession);
    });

    assert.equal(
      oldSession.approvalRuntime.isRetired(),
      true
    );

    assert.equal(
      newSession.approvalRuntime.isStarted(),
      true
    );

    await queue.runExclusive(async () => {
      assert.equal(
        router.sessionAddress(),
        newSession.sessionAddress
      );

      await router.enqueueDecisions([
        { id: 'new-decision' }
      ]);

      await router.processPending();
    });

    assert.deepEqual(events, [
      'old:enqueue:1',
      'old:delivery',
      'old:retire',
      'new:start',
      'new:enqueue:1',
      'new:delivery'
    ]);

    await assert.rejects(
      oldSession.approvalRuntime.enqueueDecisions([
        { id: 'stale-decision' }
      ]),
      /Retired Validator signer/
    );

    await assert.rejects(
      oldSession.approvalRuntime.processPending(),
      /Retired Validator signer/
    );

    newSession.approvalRuntime.stop();

    console.log('VALIDATOR_OLD_SIGNER_RETIRED: PASS');
    console.log('VALIDATOR_NEW_SIGNER_STARTED: PASS');
    console.log('VALIDATOR_NEW_APPROVAL_ROUTING: PASS');
    console.log('VALIDATOR_NEW_DELIVERY_ROUTING: PASS');
    console.log('VALIDATOR_STALE_WRITES_REJECTED: PASS');
  }
);

test(
  'Validator routing fails closed after blocked handoff',
  async () => {
    const events = [];

    const session =
      makeSession('original', events);

    const sessionSlot =
      createRenewalSessionSlot(session);

    const router =
      createValidatorSessionRouter({
        sessionSlot
      });

    sessionSlot.block();

    await assert.rejects(
      router.enqueueDecisions([]),
      /Signing disabled/
    );

    await assert.rejects(
      router.processPending(),
      /Signing disabled/
    );

    assert.throws(
      () => router.sessionAddress(),
      /Signing disabled/
    );

    assert.deepEqual(events, []);

    console.log('VALIDATOR_BLOCKED_APPROVALS: PASS');
    console.log('VALIDATOR_BLOCKED_DELIVERY: PASS');
    console.log('VALIDATOR_BLOCKED_SESSION_ACCESS: PASS');
  }
);

test(
  'Validator signing operations cannot overlap adoption',
  async () => {
    const events = [];
    const queue = createRenewalOperationQueue();

    const oldSession = makeSession('old', events);
    const newSession = makeSession('new', events);

    const slot = createRenewalSessionSlot(oldSession);

    const router =
      createValidatorSessionRouter({
        sessionSlot: slot
      });

    const first = queue.runExclusive(async () => {
      await router.enqueueDecisions([
        { id: 'before-transition' }
      ]);
    });

    const adoption = queue.runExclusive(async () => {
      slot.adoptValidated(newSession);
    });

    const last = queue.runExclusive(async () => {
      await router.enqueueDecisions([
        { id: 'after-transition' }
      ]);
    });

    await Promise.all([
      first,
      adoption,
      last
    ]);

    assert.deepEqual(events, [
      'old:enqueue:1',
      'old:retire',
      'new:start',
      'new:enqueue:1'
    ]);

    newSession.approvalRuntime.stop();

    console.log('VALIDATOR_SIGNING_QUEUE_ORDER: PASS');
    console.log('VALIDATOR_ADOPTION_NOT_INTERLEAVED: PASS');
  }
);
