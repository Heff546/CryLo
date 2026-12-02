'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixtureStorage = require('../../node-operator/runtime/test/private-renewal-fixture');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Wallet } = require('ethers');

const {
  stageNodeRenewal
} = require('../security/node-renewal-staging');

const NODE =
  '0xf2eeCc937E65553C79fB0e81a5B2cDc4C08c6609';

const NOW = Date.parse('2026-11-28T12:07:00.000Z');
const HOUR = 3600000;
const AUTH = 72 * HOUR;

function digest(file) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

async function makeAuthorization(owner, session, issued, nodeId) {
  const delegation = {
    version: 1,
    purpose: 'operator-heartbeat',
    chainId: 5546,
    operatorAddress: owner.address,
    nodeId,
    sessionAddress: session.address,
    issuedAt: new Date(issued).toISOString(),
    expiresAt: new Date(issued + AUTH).toISOString(),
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

test('renewal stages credentials without resetting epoch evidence', async () => {
  const dir = fixtureStorage.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-renewal-stage-')
  );

  try {
    const owner = Wallet.createRandom();
    const oldSession = Wallet.createRandom();
    const newSession = Wallet.createRandom();
    const nodeId = 'operator-' +
      owner.address.slice(2).toLowerCase();

    const oldAuth = await makeAuthorization(
      owner, oldSession, NOW - 24 * HOUR, nodeId
    );

    const newAuth = await makeAuthorization(
      owner, newSession, NOW, nodeId
    );

    const files = {
      auth: path.join(dir, 'authorization.json'),
      key: path.join(dir, 'signing-key'),
      local: path.join(dir, 'verification', 'local-window.json'),
      peer: path.join(dir, 'data', 'verification',
        'operator-peer-windows.json'),
      sequence: path.join(dir, 'heartbeat', 'sequence.json')
    };

    fixtureStorage.writeFileSync(
      path.join(dir, 'operator.json'),
      JSON.stringify({
        operatorAddress: owner.address,
        contracts: { nodeStaking: NODE },
        nodeIdentity: { publicId: nodeId }
      })
    );

    for (const file of Object.values(files)) {
      fixtureStorage.mkdirSync(path.dirname(file), {
        recursive: true
      });
    }

    fixtureStorage.writeFileSync(files.auth, JSON.stringify(oldAuth));
    fixtureStorage.writeFileSync(files.key, oldSession.privateKey);

    fixtureStorage.writeFileSync(files.local,
      '{"receivedHeartbeats":9,"windowStartedAt":"preserved"}');
    fixtureStorage.writeFileSync(files.peer,
      '{"finalized":[{"window":"previous"}]}');
    fixtureStorage.writeFileSync(files.sequence,
      '{"nextSequence":1234,"protocolVersion":"1.0.0"}');

    const before = Object.fromEntries(
      Object.entries(files).map(
        ([name, file]) => [name, digest(file)]
      )
    );

    const result = stageNodeRenewal({
      directory: dir,
      walletAddress: owner.address,
      expectedNodeId: nodeId,
      canonicalNodeStaking: NODE,
      authorization: newAuth,
      signingKey: newSession.privateKey,
      nowMs: NOW
    });

    assert.equal(result.staged, true);

    for (const [name, file] of Object.entries(files)) {
      assert.equal(digest(file), before[name], name);
    }

    const pending = path.join(dir, 'pending-renewal');

    assert.ok(fs.existsSync(
      path.join(pending, 'authorization.json')
    ));

    assert.ok(fs.existsSync(
      path.join(pending, 'signing-key')
    ));

    if (process.platform === 'win32') {
      fixtureStorage.assertWindowsPrivatePath(pending, true);
      for (const name of ['signing-key', 'authorization.json', 'transition.json']) {
        fixtureStorage.assertWindowsPrivatePath(path.join(pending, name));
      }
    } else {
      assert.equal(fs.statSync(path.join(pending, 'signing-key')).mode & 0o077, 0);
    }

    assert.equal(
      Date.parse(result.handoffNotBefore) % (20 * 60000),
      0
    );

    assert.throws(() => stageNodeRenewal({
      directory: dir,
      walletAddress: owner.address,
      expectedNodeId: nodeId,
      canonicalNodeStaking: NODE,
      authorization: newAuth,
      signingKey: newSession.privateKey,
      nowMs: NOW
    }), /already pending/);

    console.log('ACTIVE_AUTHORIZATION_UNCHANGED: PASS');
    console.log('ACTIVE_SIGNING_KEY_UNCHANGED: PASS');
    console.log('LOCAL_HEARTBEAT_WINDOW_UNCHANGED: PASS');
    console.log('PEER_WINDOW_EVIDENCE_UNCHANGED: PASS');
    console.log('HEARTBEAT_SEQUENCE_UNCHANGED: PASS');
    console.log('PENDING_CREDENTIALS_PROTECTED: PASS');
    console.log('RENEWAL_BOUNDARY_ALIGNED: PASS');
    console.log('DUPLICATE_PENDING_RENEWAL_BLOCKED: PASS');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
