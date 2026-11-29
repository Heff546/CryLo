'use strict';

function createRenewalOperationQueue() {
  let tail = Promise.resolve();
  let pending = 0;
  let running = false;

  function runExclusive(operation) {
    if (typeof operation !== 'function') {
      throw new TypeError(
        'Signing operation must be a function'
      );
    }

    pending++;

    const result = tail.then(async () => {
      if (running) {
        throw new Error(
          'Overlapping signing operation detected'
        );
      }

      running = true;

      try {
        return await operation();
      } finally {
        running = false;
        pending--;
      }
    });

    // A failed operation must not permanently block
    // subsequent heartbeat or approval processing.
    tail = result.then(
      () => undefined,
      () => undefined
    );

    return result;
  }

  function getStatus() {
    return Object.freeze({
      running,
      pending
    });
  }

  return Object.freeze({
    runExclusive,
    getStatus
  });
}

module.exports = {
  createRenewalOperationQueue
};
