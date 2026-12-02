'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fixtureStorage = require('./private-renewal-fixture');
const os = require('node:os');
const path = require('node:path');
const { Wallet } = require('ethers');

const {
  createRenewalOperationQueue
} = require('../src/evidence/renewal-operation-queue');

const {
  createRenewalSessionSlot,
  createRenewalHandoffCoordinator
} = require('../src/evidence/renewal-handoff-coordinator');

const {
  resolveSelectedSession
} = require('../src/evidence/renewal-session-store');

function fixture() {
  const dir = fixtureStorage.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-atomic-adoption-')
  );

  const previous = Wallet.createRandom();
  const next = Wallet.createRandom();

  const pending = path.join(
    dir, 'pending-validator-renewal'
  );

  fixtureStorage.mkdirSync(pending, { mode: 0o700 });

  const expiresAt =
    new Date(Date.now() + 72 * 3600000).toISOString();

  const auth = path.join(
    pending, 'authorization.json'
  );

  const key = path.join(
    pending, 'session.key'
  );

  fixtureStorage.writeFileSync(
    auth,
    JSON.stringify({
      delegation: {
        sessionAddress: next.address,
        expiresAt
      }
    }),
    { mode: 0o600 }
  );

  fixtureStorage.writeFileSync(
    key,
    next.privateKey,
    { mode: 0o600 }
  );

  fixtureStorage.writeFileSync(
    path.join(pending, 'transition.json'),
    JSON.stringify({ renewedExpiresAt: expiresAt }),
    { mode: 0o600 }
  );

  const ready = {
    status: 'READY',
    sessionAddress: next.address,
    authorizationPath: auth,
    signingKeyPath: key
  };

  let retireCount = 0;
  let startCount = 0;

  const oldRuntime = {
    retire() {
      retireCount++;
    }
  };

  const newRuntime = {
    start() {
      startCount++;
    }
  };

  const slot = createRenewalSessionSlot({
    sessionAddress: previous.address,
    approvalRuntime: oldRuntime
  });

  let gateCalls = 0;

  function makeCoordinator({
    evaluateRenewal = async () => {
      gateCalls++;
      return ready;
    },
    createCandidate = async () => ({
      sessionAddress: next.address,
      approvalRuntime: newRuntime
    })
  } = {}) {
    return createRenewalHandoffCoordinator({
      tier: 'Validator',
      directory: dir,
      signingQueue: createRenewalOperationQueue(),
      evaluateRenewal,
      createCandidate,
      sessionSlot: slot
    });
  }

  return {
    dir,
    pending,
    ready,
    previous,
    next,
    oldRuntime,
    newRuntime,
    slot,
    makeCoordinator,
    counts() {
      return {
        retireCount,
        startCount,
        gateCalls
      };
    }
  };
}

test('Validator retirement and activation occur after commit',
  async () => {
    const f = fixture();

    try {
      const result =
        await f.makeCoordinator().attemptHandoff();

      assert.equal(result.status, 'COMMITTED');
      assert.equal(result.applied, true);

      assert.deepEqual(f.counts(), {
        retireCount: 1,
        startCount: 1,
        gateCalls: 2
      });

      assert.equal(
        f.slot.current().sessionAddress,
        f.next.address
      );

      assert.equal(
        fs.existsSync(f.pending),
        false
      );

      console.log('OLD_VALIDATOR_RETIRED: PASS');
      console.log('NEW_VALIDATOR_STARTED: PASS');
      console.log('ONCHAIN_GATE_RECHECKED: PASS');
    } finally {
      fs.rmSync(f.dir, {
        recursive: true,
        force: true
      });
    }
  }
);

test('changed verification prevents commitment',
  async () => {
    const f = fixture();

    try {
      let calls = 0;

      const coordinator = f.makeCoordinator({
        evaluateRenewal: async () => {
          calls++;

          return calls === 1
            ? f.ready
            : { status: 'WAITING_FOR_BOUNDARY' };
        }
      });

      await assert.rejects(
        coordinator.attemptHandoff(),
        /Final renewal verification changed/
      );

      assert.equal(
        f.slot.current().sessionAddress,
        f.previous.address
      );

      assert.equal(f.counts().retireCount, 0);
      assert.equal(f.counts().startCount, 0);

      assert.equal(
        fs.existsSync(
          path.join(
            f.dir, 'active-validator-session.json'
          )
        ),
        false
      );

      assert.equal(
        fs.existsSync(f.pending),
        true
      );

      console.log('REVOKED_RENEWAL_NOT_COMMITTED: PASS');
      console.log('OLD_VALIDATOR_REMAINS_ACTIVE: PASS');
    } finally {
      fs.rmSync(f.dir, {
        recursive: true,
        force: true
      });
    }
  }
);

test('missing retirement support blocks before commit',
  async () => {
    const f = fixture();

    try {
      await assert.rejects(
        f.makeCoordinator({
          createCandidate: async () => ({
            sessionAddress: f.next.address,
            approvalRuntime: {}
          })
        }).attemptHandoff(),
        /Validator session lifecycle is incomplete/
      );

      assert.equal(f.counts().retireCount, 0);
      assert.equal(
        f.slot.current().sessionAddress,
        f.previous.address
      );

      assert.equal(
        fs.existsSync(
          path.join(
            f.dir, 'active-validator-session.json'
          )
        ),
        false
      );

      console.log('INCOMPLETE_LIFECYCLE_REJECTED: PASS');
    } finally {
      fs.rmSync(f.dir, {
        recursive: true,
        force: true
      });
    }
  }
);

test('postcommit activation failure blocks signing',
  async () => {
    const f = fixture();

    try {
      await assert.rejects(
        f.makeCoordinator({
          createCandidate: async () => ({
            sessionAddress: f.next.address,
            approvalRuntime: {
              start() {
                throw new Error(
                  'Simulated new-runtime activation failure'
                );
              }
            }
          })
        }).attemptHandoff(),
        /startup recovery required/
      );

      assert.equal(
        f.slot.status().blocked,
        true
      );

      assert.throws(
        () => f.slot.current(),
        /Signing disabled/
      );

      assert.equal(
        f.counts().retireCount,
        1
      );

      // The committed marker remains the recovery source.
      const committed = resolveSelectedSession({
        directory: f.dir,
        tier: 'Validator',
        defaultAuthorizationPath:
          path.join(f.dir, 'original.json'),
        defaultSigningKeyPath:
          path.join(f.dir, 'original.key')
      });

      assert.equal(committed.selected, true);
      assert.equal(
        committed.sessionAddress,
        f.next.address
      );

      console.log('POSTCOMMIT_FAILURE_FAILS_CLOSED: PASS');
      console.log('DURABLE_RECOVERY_MARKER_PRESERVED: PASS');
    } finally {
      fs.rmSync(f.dir, {
        recursive: true,
        force: true
      });
    }
  }
);
