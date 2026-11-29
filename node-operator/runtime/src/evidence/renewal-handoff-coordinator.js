'use strict';

const path = require('node:path');
const { getAddress } = require('ethers');

const {
  prepareSessionSelection,
  commitSessionSelection,
  clearCommittedPendingRenewal,
  resolveSelectedSession
} = require('./renewal-session-store');

function createRenewalSessionSlot(initialSession) {
  if (!initialSession || typeof initialSession !== 'object') {
    throw new TypeError('Initial signing session required');
  }

  getAddress(initialSession.sessionAddress);

  let active = initialSession;
  let blocked = false;

  return Object.freeze({
    current() {
      if (blocked) {
        throw new Error(
          'Signing disabled: session recovery required'
        );
      }

      return active;
    },

    block() {
      blocked = true;
    },

    // Called only while the signing queue is locked
    // and after the replacement session is committed.
    adoptValidated(candidate) {
      if (blocked) {
        throw new Error(
          'Cannot adopt while signing is blocked'
        );
      }

      const previous = active;
      const oldApproval = previous.approvalRuntime;
      const newApproval = candidate.approvalRuntime;

      if (oldApproval || newApproval) {
        if (
          typeof oldApproval?.retire !== 'function' ||
          typeof newApproval?.start !== 'function'
        ) {
          throw new Error(
            'Validator handoff requires retire and start controls'
          );
        }

        // Synchronous retirement prevents the old timer
        // from scheduling new signing operations.
        // Already queued old-session operations reject
        // when they eventually acquire the signing queue.
        oldApproval.retire();
      }

      // There is no await between switching the session
      // pointer and starting the replacement runtime.
      active = candidate;

      if (newApproval) {
        newApproval.start();
      }
    },

    status() {
      return Object.freeze({
        sessionAddress: getAddress(active.sessionAddress),
        blocked
      });
    }
  });
}

function createRenewalHandoffCoordinator({
  tier,
  directory,
  signingQueue,
  evaluateRenewal,
  createCandidate,
  sessionSlot
}) {
  if (tier !== 'Operator' && tier !== 'Validator') {
    throw new Error('Unsupported renewal node tier');
  }

  if (
    !directory ||
    typeof signingQueue?.runExclusive !== 'function' ||
    typeof evaluateRenewal !== 'function' ||
    typeof createCandidate !== 'function' ||
    typeof sessionSlot?.current !== 'function' ||
    typeof sessionSlot?.adoptValidated !== 'function' ||
    typeof sessionSlot?.block !== 'function'
  ) {
    throw new TypeError(
      'Incomplete renewal coordinator configuration'
    );
  }

  const defaults = tier === 'Operator'
    ? ['authorization.json', 'signing-key']
    : [
        'validator-reward-approval-authorization.json',
        'validator-session.key'
      ];

  function durableSelection() {
    return resolveSelectedSession({
      directory,
      tier,
      defaultAuthorizationPath:
        path.join(directory, defaults[0]),
      defaultSigningKeyPath:
        path.join(directory, defaults[1])
    });
  }

  async function attemptHandoff() {
    // No heartbeat or Validator approval can interleave
    // with this queued operation.
    return signingQueue.runExclusive(async () => {
      const current = sessionSlot.current();
      const durable = durableSelection();

      if (
        durable.selected &&
        getAddress(durable.sessionAddress) !==
          getAddress(current.sessionAddress)
      ) {
        sessionSlot.block();

        throw new Error(
          'Committed session requires startup recovery'
        );
      }

      // Caller provides the existing tier-specific gate.
      // That gate must verify the on-chain activation.
      const gate = await evaluateRenewal();

      if (!gate || typeof gate.status !== 'string') {
        throw new Error('Renewal gate result missing');
      }

      if (gate.status === 'ALREADY_COMMITTED') {
        const committed = durableSelection();

        if (
          !committed.selected ||
          getAddress(committed.sessionAddress) !==
            getAddress(current.sessionAddress)
        ) {
          sessionSlot.block();

          throw new Error(
            'Committed session requires startup recovery'
          );
        }

        const cleaned = clearCommittedPendingRenewal({
          directory,
          tier
        });

        return Object.freeze({
          status: 'ALREADY_COMMITTED',
          applied: false,
          pendingCleared: cleaned
        });
      }

      if (gate.status !== 'READY') {
        return Object.freeze({
          status: gate.status,
          applied: false
        });
      }

      if (
        getAddress(gate.sessionAddress) ===
        getAddress(current.sessionAddress)
      ) {
        throw new Error(
          'Renewal session must differ from active session'
        );
      }

      const prepared = prepareSessionSelection({
        directory,
        tier,
        ready: gate
      });

      // Build and verify the actual replacement runtime.
      // The integration supplies the existing authenticated
      // Operator or Validator runtime constructor.
      const candidate = await createCandidate(prepared);

      if (
        !candidate ||
        getAddress(candidate.sessionAddress) !==
          getAddress(gate.sessionAddress)
      ) {
        throw new Error(
          'Renewal candidate session mismatch'
        );
      }

      if (
        tier === 'Validator' &&
        (
          current.approvalRuntime ||
          candidate.approvalRuntime
        ) &&
        (
          typeof current.approvalRuntime?.retire !==
            'function' ||
          typeof candidate.approvalRuntime?.start !==
            'function'
        )
      ) {
        throw new Error(
          'Validator session lifecycle is incomplete'
        );
      }

      // A candidate may take time to construct.
      // Recheck the on-chain authorization and boundary
      // immediately before committing the new session.
      const finalGate = await evaluateRenewal();

      if (
        finalGate?.status !== 'READY' ||
        finalGate.sessionAddress !==
          gate.sessionAddress ||
        finalGate.authorizationPath !==
          gate.authorizationPath ||
        finalGate.signingKeyPath !==
          gate.signingKeyPath
      ) {
        throw new Error(
          'Final renewal verification changed before commit'
        );
      }

      let committed;

      try {
        committed = commitSessionSelection({
          directory,
          tier,
          ready: gate,
          prepared
        });
      } catch (error) {
        // A disk failure might occur after the atomic
        // session-pointer rename. Detect that condition
        // and prevent the old session from continuing.
        try {
          const latest = durableSelection();

          if (
            latest.selected &&
            getAddress(latest.sessionAddress) !==
              getAddress(current.sessionAddress)
          ) {
            sessionSlot.block();
          }
        } catch {
          sessionSlot.block();
        }

        throw error;
      }

      if (
        !committed.selected ||
        getAddress(committed.sessionAddress) !==
          getAddress(candidate.sessionAddress)
      ) {
        sessionSlot.block();

        throw new Error(
          'Committed session verification failed'
        );
      }

      // Synchronous pointer assignment, without await.
      // A crash beforehand is recovered from the
      // committed session marker on next startup.
      try {
        sessionSlot.adoptValidated(candidate);
      } catch (error) {
        // The durable marker may already identify the
        // replacement. Never resume the old signer.
        sessionSlot.block();

        throw new Error(
          'Committed signer adoption failed; startup recovery required',
          { cause: error }
        );
      }

      let pendingCleared = false;

      try {
        pendingCleared = clearCommittedPendingRenewal({
          directory,
          tier
        });
      } catch {
        // Credentials are committed. Retain pending data
        // for a later safe cleanup rather than rolling back.
        return Object.freeze({
          status: 'COMMITTED_CLEANUP_PENDING',
          applied: true,
          pendingCleared: false
        });
      }

      return Object.freeze({
        status: 'COMMITTED',
        applied: true,
        pendingCleared
      });
    });
  }

  return Object.freeze({ attemptHandoff });
}

module.exports = Object.freeze({
  createRenewalSessionSlot,
  createRenewalHandoffCoordinator
});
