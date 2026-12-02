'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixtureStorage = require('./private-renewal-fixture');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Wallet } = require('ethers');

const {
  resolveSelectedSession,
  prepareSessionSelection,
  commitSessionSelection
} = require('../src/evidence/renewal-session-store');

function digest(file) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

for (const tier of ['Operator', 'Validator']) {
  test(`${tier} renewal selection survives reboot without evidence loss`,
    () => {
      const root = fixtureStorage.mkdtempSync(
        path.join(os.tmpdir(), 'crylo-session-recovery-')
      );

      try {
        const session = Wallet.createRandom();

        const pendingName =
          tier === 'Operator'
            ? 'pending-renewal'
            : 'pending-validator-renewal';

        const keyName =
          tier === 'Operator'
            ? 'signing-key'
            : 'session.key';

        const pending = path.join(root, pendingName);
        const data = path.join(root, 'data');

        fixtureStorage.mkdirSync(pending, { mode: 0o700 });
        fixtureStorage.mkdirSync(data, { mode: 0o700 });

        const oldAuth = path.join(
          root, 'authorization.json'
        );

        const oldKey = path.join(
          root, 'active.key'
        );

        const evidence = path.join(
          data, 'daily-epoch-evidence.json'
        );

        const approvals = path.join(
          data, 'validator-pending-approvals.json'
        );

        fixtureStorage.writeFileSync(oldAuth, '{"session":"old"}');
        fixtureStorage.writeFileSync(oldKey, 'previous-secret');

        fixtureStorage.writeFileSync(
          evidence,
          '{"completedWindows":40,"activeWindow":41}'
        );

        fixtureStorage.writeFileSync(
          approvals,
          '{"pending":3,"delivered":21}'
        );

        const stagedAuth = path.join(
          pending, 'authorization.json'
        );

        const stagedKey = path.join(
          pending, keyName
        );

        fixtureStorage.writeFileSync(
          stagedAuth,
          JSON.stringify({
            sessionAddress: session.address
          }),
          { mode: 0o600 }
        );

        fixtureStorage.writeFileSync(
          stagedKey,
          session.privateKey,
          { mode: 0o600 }
        );

        const ready = {
          status: 'READY',
          sessionAddress: session.address,
          authorizationPath: stagedAuth,
          signingKeyPath: stagedKey
        };

        const before = [
          oldAuth, oldKey, evidence, approvals
        ].map(digest);

        const defaults = {
          directory: root,
          tier,
          defaultAuthorizationPath: oldAuth,
          defaultSigningKeyPath: oldKey
        };

        const original =
          resolveSelectedSession(defaults);

        assert.equal(original.selected, false);

        const prepared = prepareSessionSelection({
          directory: root,
          tier,
          ready
        });

        // Simulate power loss before the atomic commit.
        const beforeCommit =
          resolveSelectedSession(defaults);

        assert.equal(beforeCommit.selected, false);

        const committed = commitSessionSelection({
          directory: root,
          tier,
          ready,
          prepared
        });

        assert.equal(committed.selected, true);
        assert.equal(
          committed.sessionAddress,
          session.address
        );

        // Simulate a fresh service process after reboot.
        const recovered =
          resolveSelectedSession(defaults);

        assert.equal(recovered.selected, true);
        assert.equal(
          fs.readFileSync(
            recovered.signingKeyPath, 'utf8'
          ),
          session.privateKey
        );

        const after = [
          oldAuth, oldKey, evidence, approvals
        ].map(digest);

        assert.deepEqual(after, before);

        assert.throws(
          () => prepareSessionSelection({
            directory: root,
            tier,
            ready: {
              ...ready,
              status: 'WAITING_FOR_BOUNDARY'
            }
          }),
          /Verified renewal handoff/
        );

        console.log(`${tier.toUpperCase()}_REBOOT_RECOVERY: PASS`);
        console.log(`${tier.toUpperCase()}_ACTIVE_FILES_PRESERVED: PASS`);
        console.log(`${tier.toUpperCase()}_EPOCH_EVIDENCE_PRESERVED: PASS`);
        console.log(`${tier.toUpperCase()}_APPROVAL_HISTORY_PRESERVED: PASS`);
      } finally {
        fs.rmSync(root, {
          recursive: true,
          force: true
        });
      }
    }
  );
}
