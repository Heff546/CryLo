'use strict';

const {
  finalizeCompletedOperatorWindows
} = require('./operator-window-finalizer');

function createOperatorSessionRouter({ sessionSlot }) {
  if (typeof sessionSlot?.current !== 'function') {
    throw new TypeError(
      'Operator session slot is required'
    );
  }

  function current() {
    const session = sessionSlot.current();

    if (
      !session ||
      typeof session.heartbeatRuntime?.writeHeartbeat !==
        'function'
    ) {
      throw new Error(
        'Active Operator heartbeat runtime unavailable'
      );
    }

    return session;
  }

  function hasPeerTracker() {
    return current().peerTracker !== null &&
      current().peerTracker !== undefined;
  }

  async function writeHeartbeat(status) {
    const session = current();

    return await session.heartbeatRuntime
      .writeHeartbeat(status);
  }

  async function signAndRecordObservation(observation) {
    const session = current();
    const tracker = session.peerTracker;

    if (
      !tracker ||
      typeof tracker.recordObservation !== 'function' ||
      typeof session.heartbeatRuntime.signObservation !==
        'function'
    ) {
      throw new Error(
        'Active Operator observation runtime unavailable'
      );
    }

    const signed =
      session.heartbeatRuntime.signObservation(
        observation
      );

    await tracker.recordObservation(signed);

    return signed;
  }

  async function finalizeCompletedWindows(now = new Date()) {
    const session = current();
    const tracker = session.peerTracker;

    if (!tracker) {
      throw new Error(
        'Active Operator peer tracker unavailable'
      );
    }

    return await finalizeCompletedOperatorWindows(
      tracker,
      now
    );
  }

  return Object.freeze({
    current,
    hasPeerTracker,
    writeHeartbeat,
    signAndRecordObservation,
    finalizeCompletedWindows
  });
}

module.exports = Object.freeze({
  createOperatorSessionRouter
});
