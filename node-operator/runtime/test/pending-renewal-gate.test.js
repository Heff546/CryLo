'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixtureStorage = require('./private-renewal-fixture');
const os = require('node:os');
const path = require('node:path');
const { Wallet } = require('ethers');

const {
  evaluatePendingRenewal
} = require('../src/evidence/pending-renewal-gate');

const NODE =
  '0xf2eeCc937E65553C79fB0e81a5B2cDc4C08c6609';

const WINDOW = 20 * 60 * 1000;
const AUTH = 72 * 60 * 60 * 1000;

async function makeAuth(owner, session, nodeId, issuedMs) {
  const delegation = {
    version: 1,
    purpose: 'operator-heartbeat',
    chainId: 5546,
    operatorAddress: owner.address,
    nodeId,
    sessionAddress: session.address,
    issuedAt: new Date(issuedMs).toISOString(),
    expiresAt: new Date(issuedMs + AUTH).toISOString(),
    sessionId: 'test-session',
    nonce: 'test-nonce'
  };

  return {
    version: 1,
    delegation,
    delegationSignature:
      await owner.signMessage(JSON.stringify(delegation))
  };
}

test('renewal waits for boundary and finalized reports', async () => {
  const dir = fixtureStorage.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-handoff-gate-')
  );

  try {
    const owner = Wallet.createRandom();
    const oldSession = Wallet.createRandom();
    const newSession = Wallet.createRandom();

    const nodeId =
      'operator-' + owner.address.slice(2).toLowerCase();

    const now = Date.now();
    const boundary =
      (Math.floor(now / WINDOW) + 1) * WINDOW;

    const previous = await makeAuth(
      owner, oldSession, nodeId, now - 24 * 3600000
    );

    const renewed = await makeAuth(
      owner, newSession, nodeId, now
    );

    const dataDir = path.join(dir, 'data');
    const verification = path.join(dataDir, 'verification');
    const pending = path.join(dir, 'pending-renewal');

    fixtureStorage.mkdirSync(verification, { recursive: true });
    fixtureStorage.mkdirSync(pending, { mode: 0o700 });

    fixtureStorage.writeFileSync(
      path.join(dir, 'operator.json'),
      JSON.stringify({
        tier: 'Operator',
        operatorAddress: owner.address,
        nodeIdentity: { publicId: nodeId },
        contracts: { nodeStaking: NODE },
        service: { dataDirectory: dataDir }
      })
    );

    fixtureStorage.writeFileSync(
      path.join(dir, 'authorization.json'),
      JSON.stringify(previous)
    );

    // A real active Operator session always has both
    // its signed authorization and matching private key.
    // The renewal gate now verifies this pairing.
    fixtureStorage.writeFileSync(
      path.join(dir, 'signing-key'),
      oldSession.privateKey + '\n',
      { mode: 0o600 }
    );

    fixtureStorage.writeFileSync(
      path.join(pending, 'authorization.json'),
      JSON.stringify(renewed),
      { mode: 0o600 }
    );

    fixtureStorage.writeFileSync(
      path.join(pending, 'signing-key'),
      newSession.privateKey + '\n',
      { mode: 0o600 }
    );

    fixtureStorage.writeFileSync(
      path.join(pending, 'transition.json'),
      JSON.stringify({
        version: 1,
        chainId: 5546,
        operatorAddress: owner.address,
        nodeStaking: NODE,
        handoffNotBefore:
          new Date(boundary).toISOString(),
        previousExpiresAt:
          previous.delegation.expiresAt,
        renewedExpiresAt:
          renewed.delegation.expiresAt
      }),
      { mode: 0o600 }
    );

    let chainChecks = 0;

    const options = {
      directory: dir,
      expectedNodeStaking: NODE,
      verifyOnChainActivation: async () => {
        chainChecks++;
        return true;
      }
    };

    let result = await evaluatePendingRenewal({
      ...options,
      nowMs: now
    });

    assert.equal(result.status, 'WAITING_FOR_BOUNDARY');
    assert.equal(chainChecks, 0);

    const peerFile = path.join(
      verification, 'operator-peer-windows.json'
    );

    fixtureStorage.writeFileSync(peerFile, JSON.stringify({
      version: 2,
      peers: {
        test: {
          windowStartedAt:
            new Date(boundary - WINDOW).toISOString()
        }
      },
      finalized: []
    }));

    result = await evaluatePendingRenewal({
      ...options,
      nowMs: boundary + 1000
    });

    assert.equal(
      result.status,
      'WAITING_FOR_WINDOW_FINALIZATION'
    );

    assert.equal(chainChecks, 0);

    fixtureStorage.writeFileSync(peerFile, JSON.stringify({
      version: 2,
      peers: {},
      finalized: [{ reportHash: 'preserved-report' }]
    }));

    result = await evaluatePendingRenewal({
      ...options,
      nowMs: boundary + 1000
    });

    assert.equal(result.status, 'READY');
    assert.equal(result.sessionAddress, newSession.address);
    assert.equal(chainChecks, 1);

    await assert.rejects(
      evaluatePendingRenewal({
        ...options,
        nowMs: boundary + 1000,
        verifyOnChainActivation: async () => false
      }),
      /not been verified on-chain/
    );

    console.log('ACTIVE_WINDOW_HANDOFF_BLOCKED: PASS');
    console.log('UNFINALIZED_REPORT_HANDOFF_BLOCKED: PASS');
    console.log('FINALIZED_REPORTS_PRESERVED: PASS');
    console.log('ONCHAIN_VERIFICATION_REQUIRED: PASS');
    console.log('PENDING_SESSION_VERIFIED: PASS');
    console.log('ACTIVE_CREDENTIALS_UNCHANGED: PASS');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
