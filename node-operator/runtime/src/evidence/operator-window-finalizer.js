'use strict';

async function finalizeCompletedOperatorWindows(
  tracker,
  now = new Date()
) {
  if (
    !tracker ||
    typeof tracker.getAllPeerStates !== 'function' ||
    typeof tracker.finalizePeerWindow !== 'function'
  ) {
    throw new TypeError('Invalid Operator peer tracker');
  }

  const windows = await tracker.getAllPeerStates(now);
  const reports = [];

  for (const window of windows) {
    // The current window must remain untouched.
    if (window.windowComplete !== true) {
      continue;
    }

    // The existing tracker signs with the session
    // that collected this window's observations.
    const report = await tracker.finalizePeerWindow(
      window.observedOperatorAddress,
      window.observedNodeId,
      now
    );

    reports.push(report);
  }

  return Object.freeze({
    finalizedCount: reports.length,
    reports: Object.freeze(reports)
  });
}

module.exports = {
  finalizeCompletedOperatorWindows
};
