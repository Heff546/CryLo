'use strict';

function createValidatorSessionRouter({ sessionSlot }) {
  if (typeof sessionSlot?.current !== 'function') {
    throw new TypeError(
      'Validator session slot is required'
    );
  }

  function activeRuntime() {
    // Resolve the signer on every operation.
    // Never retain the previous signing runtime.
    const active = sessionSlot.current();
    const runtime = active?.approvalRuntime;

    if (
      !runtime ||
      typeof runtime.enqueueDecisions !== 'function' ||
      typeof runtime.processPending !== 'function'
    ) {
      throw new Error(
        'Active Validator approval runtime unavailable'
      );
    }

    return runtime;
  }

  async function enqueueDecisions(decisions) {
    return await activeRuntime()
      .enqueueDecisions(decisions);
  }

  async function processPending() {
    return await activeRuntime()
      .processPending();
  }

  function sessionAddress() {
    return activeRuntime().sessionAddress;
  }

  return Object.freeze({
    enqueueDecisions,
    processPending,
    sessionAddress
  });
}

module.exports = Object.freeze({
  createValidatorSessionRouter
});
