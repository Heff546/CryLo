'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Wallet } = require('ethers');

const {
  createOperatorPeerTracker
} = require('../src/evidence/operator-peer-tracker');

const {
  buildSignedOperatorUptimeReport,
  verifySignedOperatorUptimeReport
} = require('../src/evidence/signed-operator-uptime-report');

const {
  finalizeCompletedOperatorWindows
} = require('../src/evidence/operator-window-finalizer');

const WINDOW = 20 * 60 * 1000;

test('finalizes old window without changing current window', async () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-finalization-')
  );

  try {
    const owner = Wallet.createRandom();
    const oldSession = Wallet.createRandom();
    const newSession = Wallet.createRandom();
    const peer = Wallet.createRandom();

    const ownerId = 'reporting-node';
    const peerId = 'observed-node';

    const aligned =
      Math.floor(Date.now() / WINDOW) * WINDOW;

    const previousStart = aligned - WINDOW;
    const previousEnd = aligned;
    const currentEnd = aligned + WINDOW;

    const peerFile = path.join(
      dir, 'operator-peer-windows.json'
    );

    const key =
      peer.address.toLowerCase() + '::' + peerId;

    function window(start, end) {
      return {
        observedOperatorAddress: peer.address,
        observedNodeId: peerId,
        windowStartedAt: new Date(start).toISOString(),
        windowEndedAt: new Date(end).toISOString(),
        slots: []
      };
    }

    fs.writeFileSync(
      peerFile,
      JSON.stringify({
        version: 2,
        peers: {
          [key]: window(previousStart, previousEnd)
        },
        finalized: []
      })
    );

    function tracker(session) {
      return createOperatorPeerTracker({
        reportingOperatorAddress: owner.address,
        reportingNodeId: ownerId,
        reportingSessionAddress: session.address,
        signUptimeReport: async finalizedWindow =>
          buildSignedOperatorUptimeReport({
            finalizedWindow,
            privateKey: session.privateKey
          }),
        statePath: peerFile
      });
    }

    const original = await tracker(oldSession);

    const result =
      await finalizeCompletedOperatorWindows(
        original,
        new Date(aligned + 1000)
      );

    assert.equal(result.finalizedCount, 1);

    const signed = result.reports[0];

    verifySignedOperatorUptimeReport(signed);

    assert.equal(
      signed.reportingSessionAddress,
      oldSession.address
    );

    let persisted = JSON.parse(
      fs.readFileSync(peerFile, 'utf8')
    );

    assert.equal(persisted.finalized.length, 1);
    assert.equal(Object.keys(persisted.peers).length, 0);

    // Simulate a new window being recorded while
    // preserving the previous signed report.
    persisted.peers[key] =
      window(aligned, currentEnd);

    fs.writeFileSync(
      peerFile,
      JSON.stringify(persisted)
    );

    const reloaded = await tracker(newSession);

    const next =
      await finalizeCompletedOperatorWindows(
        reloaded,
        new Date(aligned + 120000)
      );

    assert.equal(next.finalizedCount, 0);

    persisted = JSON.parse(
      fs.readFileSync(peerFile, 'utf8')
    );

    assert.equal(persisted.finalized.length, 1);
    assert.equal(Object.keys(persisted.peers).length, 1);

    assert.equal(
      persisted.peers[key].windowStartedAt,
      new Date(aligned).toISOString()
    );

    console.log('PREVIOUS_WINDOW_SIGNED: PASS');
    console.log('PREVIOUS_SESSION_SIGNATURE: PASS');
    console.log('FINALIZED_EVIDENCE_PERSISTED: PASS');
    console.log('CURRENT_WINDOW_PRESERVED: PASS');
    console.log('SESSION_RELOAD_PRESERVES_REPORTS: PASS');
    console.log('DAILY_EPOCH_RESET: NONE');
  } finally {
    fs.rmSync(dir, {
      recursive: true,
      force: true
    });
  }
});
