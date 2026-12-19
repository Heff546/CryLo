'use strict';

const { assertWindowsPrivatePath } = require('./renewal-private-storage');

const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');

const {
  NODE_STAKING,
  findActivationTransaction
} = require('./node-activation-checkpoint');

const {
  stageFromConfirmedActivation
} = require('./confirmed-node-renewal');

const ACTIVATION_ABI = [
  'function activateNode()',
  'function nodeTier(address) view returns (uint8)',
  'function isNodeRewardActiveAt(address,uint64) view returns (bool)',
  'function getNodeActivationAt(address,uint64) view returns (uint64,uint64)',
  'event NodeActivationRenewed(address indexed account,uint64 activatedAt,uint64 expiresAt)'
];

const { inspectExpiredSession } = require('./expired-node-recovery');

const inFlight = new Set();

function assertProtectedFile(file) {
  const stat = fs.lstatSync(file);

  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (
      process.platform !== 'win32' &&
      (stat.mode & 0o077) !== 0
    ) ||
    (
      typeof process.getuid === 'function' &&
      stat.uid !== process.getuid()
    )
  ) {
    throw new Error(
      'Unsafe active node credential file'
    );
  }
}

function assertNoPending(directory, tier) {
  const pending = path.join(
    directory,
    tier === 'Operator'
      ? 'pending-renewal'
      : 'pending-validator-renewal'
  );

  try {
    fs.lstatSync(pending);

    throw new Error(
      'A node renewal is already pending'
    );
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

async function activateAndStageNodeRenewal({
  provider,
  signer,
  tier,
  directory,
  nodeId,
  nodeStaking = NODE_STAKING,
  finalizationContract,
  activeAuthorizationPath,
  activeKeyPath,
  requestConfirmation,
  activationContract,
  clock = Date.now,
  stopForExpiredRecovery
}) {
  if (
    !provider ||
    !signer ||
    typeof signer.getAddress !== 'function' ||
    typeof requestConfirmation !== 'function' ||
    typeof clock !== 'function'
  ) {
    throw new Error(
      'Nexus provider, bound signer, and explicit confirmation required'
    );
  }

  if (
    tier !== 'Operator' &&
    tier !== 'Validator'
  ) {
    throw new Error('Unsupported node tier');
  }

  const root = path.resolve(directory);
  assertWindowsPrivatePath(root, true);
  const owner = ethers.getAddress(
    await signer.getAddress()
  );

  const canonical = ethers.getAddress(
    NODE_STAKING
  );

  if (
    ethers.getAddress(nodeStaking) !== canonical
  ) {
    throw new Error(
      'Noncanonical Nexus NodeStaking contract'
    );
  }

  if (
    typeof nodeId !== 'string' ||
    nodeId.length === 0
  ) {
    throw new Error('Missing node identity');
  }

  const config = JSON.parse(
    fs.readFileSync(
      path.join(root, 'operator.json'),
      'utf8'
    )
  );

  if (
    config.tier !== tier ||
    ethers.getAddress(
      config.operatorAddress
    ) !== owner ||
    config.nodeIdentity?.publicId !== nodeId ||
    ethers.getAddress(
      config.contracts.nodeStaking
    ) !== canonical
  ) {
    throw new Error(
      'Bound wallet, node configuration, or contract mismatch'
    );
  }

  const authPath = path.resolve(
    activeAuthorizationPath ||
      path.join(
        root,
        tier === 'Operator'
          ? 'authorization.json'
          : 'validator-reward-approval-authorization.json'
      )
  );

  const keyPath = path.resolve(
    activeKeyPath ||
      path.join(
        root,
        tier === 'Operator'
          ? 'signing-key'
          : 'validator-session.key'
      )
  );

  // Renewal is not initial authorization. Never send
  // a transaction unless current credentials exist.
  assertProtectedFile(authPath);
  assertProtectedFile(keyPath);
  assertWindowsPrivatePath(path.dirname(authPath), true);
  assertWindowsPrivatePath(path.dirname(keyPath), true);
  assertWindowsPrivatePath(authPath);
  assertWindowsPrivatePath(keyPath);

  if (tier === 'Validator') {
    if (!finalizationContract) {
      throw new Error(
        'Verified Validator finalization contract required'
      );
    }

    const existing = JSON.parse(
      fs.readFileSync(authPath, 'utf8')
    );

    if (
      ethers.getAddress(
        existing.delegation.finalizationContract
      ) !== ethers.getAddress(finalizationContract)
    ) {
      throw new Error(
        'Validator finalization contract changed'
      );
    }
  }

  assertNoPending(root, tier);

  const network = await provider.getNetwork();

  if (BigInt(network.chainId) !== 5546n) {
    throw new Error(
      'Wrong Nexus chain for node activation'
    );
  }

  const code = await provider.getCode(canonical);

  if (!code || code === '0x') {
    throw new Error(
      'Canonical NodeStaking is not deployed'
    );
  }

  const contract = activationContract ||
    new ethers.Contract(
      canonical,
      ACTIVATION_ABI,
      signer
    );

  if (
    contract.target &&
    ethers.getAddress(contract.target) !== canonical
  ) {
    throw new Error(
      'Activation contract address mismatch'
    );
  }

  const onchainTier = BigInt(
    await contract.nodeTier(owner)
  );

  const expectedTier =
    tier === 'Operator' ? 1n : 2n;

  if (onchainTier !== expectedTier) {
    throw new Error(
      'On-chain node registration tier mismatch'
    );
  }

  if (inFlight.has(root)) {
    throw new Error(
      'Another node renewal transaction is in progress'
    );
  }

  inFlight.add(root);

  try {
    // Expired recovery must never submit a transaction while the old
    // session is active or pending. The caller stops the service only
    // after explicit user consent.
    assertNoPending(root, tier);
    const recovery = typeof stopForExpiredRecovery === 'function' ? {
      directory: root, tier, owner, nodeId, nodeStaking: canonical,
      finalizationContract, activeAuthorizationPath: authPath, activeKeyPath: keyPath
    } : null;
    let previous, resumeHash = null;
    async function checkExpiredRecovery() {
      const nowMs = clock();
      const checked = inspectExpiredSession({ ...recovery, nowMs });
      const now = Math.floor(nowMs / 1000);
      const activation = await contract.getNodeActivationAt(owner, now);
      const issued = Number(activation[0]);
      const expires = Number(activation[1]);
      const active = await contract.isNodeRewardActiveAt(owner, now);
      if (!Number.isSafeInteger(issued) || !Number.isSafeInteger(expires)) {
        throw new Error('Invalid on-chain authorization checkpoint');
      }
      if (expires > now || active !== false) {
        if (active !== true || expires <= now || issued > now ||
            expires - issued !== 72 * 3600 || issued * 1000 < checked.expires) {
          throw new Error('On-chain authorization has not expired or cannot be safely recovered');
        }
        // The local session is expired but a newer activation succeeded.
        // Recover it without ever calling activateNode() a second time.
        return { previous: checked, activation: { issued, expires } };
      }
      return { previous: checked, activation: null };
    }
    let recoveryState;
    if (recovery) {
      recoveryState = await checkExpiredRecovery();
      previous = recoveryState.previous;
      if (recoveryState.activation) {
        resumeHash = await findActivationTransaction({
          provider, walletAddress: owner,
          issuedSeconds: recoveryState.activation.issued,
          expiresSeconds: recoveryState.activation.expires
        });
      }
    }

    const confirmed = await requestConfirmation(
      Object.freeze({
        tier,
        walletAddress: owner,
        nodeStaking: canonical,
        chainId: 5546,
        activationHours: 72,
        resumeExistingActivation: resumeHash !== null
      })
    );

    if (confirmed !== true) {
      return Object.freeze({
        status: 'CANCELLED',
        transactionSent: false
      });
    }

    // No second transaction if another operation staged
    // credentials while the confirmation dialog was open.
    assertNoPending(root, tier);
    if (recovery) {
      if (await stopForExpiredRecovery() !== true) throw new Error('Node Service is not stopped');
      const checked = await checkExpiredRecovery();
      if (JSON.stringify(checked) !== JSON.stringify(recoveryState)) {
        throw new Error('Expired credentials changed during confirmation');
      }
    }

    let transactionHash = resumeHash;
    if (!transactionHash) {
      const tx = await contract.activateNode();

      if (
        !tx ||
        typeof tx.hash !== 'string' ||
        !/^0x[0-9a-fA-F]{64}$/.test(tx.hash) ||
        typeof tx.wait !== 'function'
      ) {
        throw new Error(
          'Invalid Nexus activation transaction response'
        );
      }

      transactionHash = tx.hash;
      const receipt = await tx.wait(2);

      if (
        !receipt ||
        Number(receipt.status) !== 1
      ) {
        const error = new Error(
          'Node activation transaction did not succeed'
        );

        error.transactionHash = transactionHash;

        throw error;
      }
    }

    try {
      const staged =
        await stageFromConfirmedActivation({
          provider,
          checkpointContract: contract,
          transactionHash,
          signer,
          tier,
          directory: root,
          nodeId,
          nodeStaking: canonical,
          finalizationContract,
          activeAuthorizationPath: authPath,
          activeKeyPath: keyPath,
          nowMs: clock(),
          expiredRecovery: recovery ? { recovery, previous } : null
        });

      return Object.freeze({
        ...staged,
        transactionSent: resumeHash === null,
        serviceRestarted: false
      });
    } catch (cause) {
      const error = new Error(
        'Node activation was confirmed but credential staging failed. ' +
        'Inspect the transaction and pending renewal before trying again.',
        { cause }
      );

      error.transactionHash = transactionHash;

      throw error;
    }
  } finally {
    inFlight.delete(root);
  }
}

module.exports = Object.freeze({
  activateAndStageNodeRenewal
});

