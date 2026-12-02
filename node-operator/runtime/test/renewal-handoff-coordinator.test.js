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
  prepareSessionSelection,
  commitSessionSelection
} = require('../src/evidence/renewal-session-store');

function scenario(tier) {
  const dir = fixtureStorage.mkdtempSync(
    path.join(os.tmpdir(), 'crylo-handoff-')
  );

  const old = Wallet.createRandom();
  const next = Wallet.createRandom();

  const key = tier === 'Operator'
    ? 'signing-key'
    : 'session.key';

  const pending = path.join(
    dir,
    tier === 'Operator'
      ? 'pending-renewal'
      : 'pending-validator-renewal'
  );

  fixtureStorage.mkdirSync(pending, { mode: 0o700 });

  const oldAuth = path.join(dir, 'original-auth.json');
  const oldKey = path.join(dir, 'original-key');

  fixtureStorage.writeFileSync(
    oldAuth,
    JSON.stringify({ sessionAddress: old.address }),
    { mode: 0o600 }
  );

  fixtureStorage.writeFileSync(
    oldKey,
    old.privateKey,
    { mode: 0o600 }
  );

  const expiresAt =
    new Date(Date.now() + 72 * 3600000).toISOString();

  const authPath =
    path.join(pending, 'authorization.json');

  const keyPath = path.join(pending, key);

  fixtureStorage.writeFileSync(
    authPath,
    JSON.stringify({
      delegation: {
        sessionAddress: next.address,
        expiresAt
      }
    }),
    { mode: 0o600 }
  );

  fixtureStorage.writeFileSync(
    keyPath,
    next.privateKey,
    { mode: 0o600 }
  );

  fixtureStorage.writeFileSync(
    path.join(pending, 'transition.json'),
    JSON.stringify({ renewedExpiresAt: expiresAt }),
    { mode: 0o600 }
  );

  const history =
    path.join(dir, 'epoch-evidence.json');

  fixtureStorage.writeFileSync(
    history,
    JSON.stringify({
      window: 41,
      sealed: 40
    })
  );

  const ready = {
    status: 'READY',
    sessionAddress: next.address,
    authorizationPath: authPath,
    signingKeyPath: keyPath
  };

  const slot = createRenewalSessionSlot({
    sessionAddress: old.address,
    role: 'old'
  });

  const queue = createRenewalOperationQueue();

  function coordinator(
    evaluateRenewal = async () => ready,
    createCandidate = async prepared => {
      const session = new Wallet(
        fs.readFileSync(
          prepared.signingKeyPath,
          'utf8'
        ).trim()
      );

      return {
        sessionAddress: session.address,
        role: 'new'
      };
    }
  ) {
    return createRenewalHandoffCoordinator({
      tier,
      directory: dir,
      signingQueue: queue,
      evaluateRenewal,
      createCandidate,
      sessionSlot: slot
    });
  }

  return {
    dir,
    pending,
    ready,
    old,
    next,
    slot,
    queue,
    history,
    oldAuth,
    oldKey,
    coordinator
  };
}

for (const tier of ['Operator', 'Validator']) {
  test(
    `${tier}: committed handoff preserves epoch evidence`,
    async () => {
      const f = scenario(tier);

      try {
        const preserved = [
          f.history,
          f.oldAuth,
          f.oldKey
        ];

        const before =
          preserved.map(file => fs.readFileSync(file));

        const result =
          await f.coordinator().attemptHandoff();

        assert.equal(result.status, 'COMMITTED');
        assert.equal(result.applied, true);

        assert.equal(
          f.slot.current().sessionAddress,
          f.next.address
        );

        assert.equal(
          fs.existsSync(f.pending),
          false
        );

        preserved.forEach((file, index) => {
          assert.deepEqual(
            fs.readFileSync(file),
            before[index]
          );
        });

        console.log(
          `${tier.toUpperCase()}_SESSION_ADOPTED: PASS`
        );
        console.log(
          `${tier.toUpperCase()}_EPOCH_HISTORY_PRESERVED: PASS`
        );
      } finally {
        fs.rmSync(f.dir, {
          recursive: true,
          force: true
        });
      }
    }
  );

  test(
    `${tier}: failed preparation retains old signer`,
    async () => {
      const f = scenario(tier);

      try {
        await assert.rejects(
          f.coordinator(
            undefined,
            async () => {
              throw new Error('Candidate rejected');
            }
          ).attemptHandoff(),
          /Candidate rejected/
        );

        assert.equal(
          f.slot.current().sessionAddress,
          f.old.address
        );

        assert.equal(
          fs.existsSync(f.pending),
          true
        );

        assert.equal(
          f.slot.status().blocked,
          false
        );

        console.log(
          `${tier.toUpperCase()}_FAILED_HANDOFF_SAFE: PASS`
        );
      } finally {
        fs.rmSync(f.dir, {
          recursive: true,
          force: true
        });
      }
    }
  );

  test(
    `${tier}: interrupted commit fails closed`,
    async () => {
      const f = scenario(tier);

      try {
        // Simulate the durable commit taking place
        // before the old in-memory signer is replaced.
        const prepared = prepareSessionSelection({
          directory: f.dir,
          tier,
          ready: f.ready
        });

        commitSessionSelection({
          directory: f.dir,
          tier,
          ready: f.ready,
          prepared
        });

        await assert.rejects(
          f.coordinator(
            async () => ({
              status: 'ALREADY_COMMITTED'
            })
          ).attemptHandoff(),
          /startup recovery/
        );

        assert.equal(
          f.slot.status().blocked,
          true
        );

        assert.throws(
          () => f.slot.current(),
          /Signing disabled/
        );

        console.log(
          `${tier.toUpperCase()}_INTERRUPTED_COMMIT_FAIL_CLOSED: PASS`
        );
      } finally {
        fs.rmSync(f.dir, {
          recursive: true,
          force: true
        });
      }
    }
  );
}

test(
  'heartbeat cannot interleave with renewal commitment',
  async () => {
    const f = scenario('Operator');

    try {
      let release;
      let entered;

      const enteredPromise = new Promise(resolve => {
        entered = resolve;
      });

      const hold = new Promise(resolve => {
        release = resolve;
      });

      const events = [];

      const coordinator = f.coordinator(
        undefined,
        async prepared => {
          entered();
          await hold;

          const session = new Wallet(
            fs.readFileSync(
              prepared.signingKeyPath,
              'utf8'
            ).trim()
          );

          return {
            sessionAddress: session.address
          };
        }
      );

      const handoff =
        coordinator.attemptHandoff();

      await enteredPromise;

      const heartbeat = f.queue.runExclusive(
        async () => {
          events.push(
            f.slot.current().sessionAddress
          );
        }
      );

      assert.deepEqual(events, []);

      release();

      await Promise.all([
        handoff,
        heartbeat
      ]);

      assert.deepEqual(
        events,
        [f.next.address]
      );

      console.log(
        'HEARTBEAT_CANNOT_INTERLEAVE_WITH_COMMIT: PASS'
      );
    } finally {
      fs.rmSync(f.dir, {
        recursive: true,
        force: true
      });
    }
  }
);
