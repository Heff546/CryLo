'use strict';

const path = require('node:path');

const {
  getAddress
} = require('ethers');

const {
  createLocalHeartbeatRuntime
} = require('./local-heartbeat-runtime');

const {
  createOperatorPeerTracker
} = require('./operator-peer-tracker');

const {
  createValidatorRewardApprovalRuntime
} = require('./validator-reward-approval-runtime');

function requirePrepared(prepared) {
  if (
    !prepared ||
    typeof prepared !== 'object' ||
    !prepared.authorizationPath ||
    !prepared.signingKeyPath ||
    !prepared.sessionAddress
  ) {
    throw new Error('Prepared renewal credentials required');
  }

  return getAddress(prepared.sessionAddress);
}

async function createOperatorRenewalCandidate({
  prepared,
  operatorAddress,
  nodeId,
  activeHeartbeatRuntime,
  activePeerTracker = null
}) {
  const expectedSession = requirePrepared(prepared);

  if (
    !activeHeartbeatRuntime ||
    typeof activeHeartbeatRuntime.writeHeartbeat !== 'function'
  ) {
    throw new Error(
      'Active Operator heartbeat runtime required'
    );
  }

  if (
    getAddress(activeHeartbeatRuntime.sessionAddress) ===
    expectedSession
  ) {
    throw new Error(
      'Replacement Operator session must be new'
    );
  }

  // The coordinator must hold the signing queue
  // while this check and reconstruction execute.
  if (activePeerTracker) {
    const windows =
      await activePeerTracker.getAllPeerStates();

    if (windows.length !== 0) {
      throw new Error(
        'Unfinalized Operator peer windows block renewal'
      );
    }
  }

  const heartbeatRuntime =
    await createLocalHeartbeatRuntime({
      operatorAddress,
      nodeId,
      authorizationPath:
        prepared.authorizationPath,
      keyPath:
        prepared.signingKeyPath,

      // Crucial: never create new sequence or output
      // paths when the session key changes.
      outputPath:
        activeHeartbeatRuntime.outputPath,
      sequenceStatePath:
        activeHeartbeatRuntime.sequenceStatePath
    });

  if (
    getAddress(heartbeatRuntime.sessionAddress) !==
    expectedSession
  ) {
    throw new Error(
      'Replacement Operator authorization mismatch'
    );
  }

  let peerTracker = null;

  if (activePeerTracker) {
    peerTracker =
      await createOperatorPeerTracker({
        reportingOperatorAddress:
          operatorAddress,
        reportingNodeId:
          nodeId,
        reportingSessionAddress:
          heartbeatRuntime.sessionAddress,
        signUptimeReport:
          heartbeatRuntime.signUptimeReport,

        // Existing finalized reports remain in this
        // same persistent tracker database.
        statePath:
          activePeerTracker.statePath
      });

    const recoveredWindows =
      await peerTracker.getAllPeerStates();

    if (recoveredWindows.length !== 0) {
      throw new Error(
        'Persistent Operator peer windows block renewal'
      );
    }
  }

  return Object.freeze({
    sessionAddress:
      heartbeatRuntime.sessionAddress,
    heartbeatRuntime,
    peerTracker
  });
}

async function createValidatorRenewalCandidate({
  prepared,
  validatorAddress,
  validatorNodeId,
  dataDirectory,
  activeApprovalRuntime,
  env,
  signingQueue,
  sendApproval,
  nowMs
}) {
  const expectedSession = requirePrepared(prepared);

  if (
    !activeApprovalRuntime ||
    typeof activeApprovalRuntime.enqueueDecisions !== 'function'
  ) {
    throw new Error(
      'Active Validator approval runtime required'
    );
  }

  if (
    getAddress(activeApprovalRuntime.sessionAddress) ===
    expectedSession
  ) {
    throw new Error(
      'Replacement Validator session must be new'
    );
  }

  const nextEnv = {
    ...env,

    CRYLONEXUS_VALIDATOR_REWARD_APPROVAL_AUTHORIZATION_FILE:
      prepared.authorizationPath,

    CRYLONEXUS_VALIDATOR_SESSION_KEY_FILE:
      prepared.signingKeyPath
  };

  const approvalRuntime =
    await createValidatorRewardApprovalRuntime({
      validatorAddress,
      validatorNodeId,
      dataDirectory,
      env: nextEnv,
      ...(signingQueue ? { signingQueue } : {}),
      ...(sendApproval ? { sendApproval } : {}),
      ...(nowMs === undefined ? {} : { nowMs })
    });

  if (!approvalRuntime) {
    throw new Error(
      'Replacement Validator approval runtime unavailable'
    );
  }

  if (
    getAddress(approvalRuntime.sessionAddress) !==
    expectedSession
  ) {
    throw new Error(
      'Replacement Validator signing session mismatch'
    );
  }

  if (
    path.resolve(approvalRuntime.deliveryStatePath) !==
    path.resolve(activeApprovalRuntime.deliveryStatePath)
  ) {
    throw new Error(
      'Validator delivery-state path changed during renewal'
    );
  }

  if (
    getAddress(approvalRuntime.finalizationContract) !==
    getAddress(activeApprovalRuntime.finalizationContract)
  ) {
    throw new Error(
      'Validator finalization contract changed during renewal'
    );
  }

  for (const field of [
    'destinationHost',
    'destinationPort',
    'destinationRoute'
  ]) {
    if (
      approvalRuntime[field] !==
      activeApprovalRuntime[field]
    ) {
      throw new Error(
        `Validator approval destination changed: ${field}`
      );
    }
  }

  return Object.freeze({
    sessionAddress:
      approvalRuntime.sessionAddress,
    approvalRuntime
  });
}

module.exports = Object.freeze({
  createOperatorRenewalCandidate,
  createValidatorRenewalCandidate
});
