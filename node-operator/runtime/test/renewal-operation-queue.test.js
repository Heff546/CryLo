'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createRenewalOperationQueue
} = require('../src/evidence/renewal-operation-queue');

test('signing operations never overlap', async () => {
  const queue = createRenewalOperationQueue();

  let releaseFirst;
  let firstEntered;

  const firstEnteredPromise = new Promise(resolve => {
    firstEntered = resolve;
  });

  const firstBlocked = new Promise(resolve => {
    releaseFirst = resolve;
  });

  let active = 0;
  let maximumActive = 0;
  const order = [];

  function enter(name) {
    active++;
    maximumActive = Math.max(
      maximumActive,
      active
    );
    order.push(name);
  }

  const first = queue.runExclusive(async () => {
    enter('heartbeat');
    firstEntered();
    await firstBlocked;
    active--;
  });

  await firstEnteredPromise;

  const second = queue.runExclusive(async () => {
    enter('peer-observation');
    active--;
  });

  const third = queue.runExclusive(async () => {
    enter('window-finalization');
    active--;
  });

  assert.deepEqual(order, ['heartbeat']);
  assert.equal(queue.getStatus().pending, 3);

  releaseFirst();

  await Promise.all([first, second, third]);

  assert.deepEqual(order, [
    'heartbeat',
    'peer-observation',
    'window-finalization'
  ]);

  assert.equal(maximumActive, 1);
  assert.equal(queue.getStatus().pending, 0);

  console.log('OVERLAPPING_SIGNING_PREVENTED: PASS');
  console.log('HEARTBEAT_ORDER_PRESERVED: PASS');
  console.log('PEER_OBSERVATION_ORDER_PRESERVED: PASS');
  console.log('FINALIZATION_ORDER_PRESERVED: PASS');
});

test('failed signing operation does not block later work',
  async () => {
    const queue = createRenewalOperationQueue();

    await assert.rejects(
      queue.runExclusive(async () => {
        throw new Error('Simulated signing failure');
      }),
      /Simulated signing failure/
    );

    const result = await queue.runExclusive(
      async () => 'RECOVERED'
    );

    assert.equal(result, 'RECOVERED');
    assert.equal(queue.getStatus().pending, 0);

    console.log('SIGNING_FAILURE_RECOVERY: PASS');
  }
);
