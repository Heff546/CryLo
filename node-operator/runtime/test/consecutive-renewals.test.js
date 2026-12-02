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
  stageNodeRenewal
} = require('../../../electron/security/node-renewal-staging');

const {
  evaluatePendingRenewal
} = require('../src/evidence/pending-renewal-gate');

const {
  prepareSessionSelection,
  commitSessionSelection,
  clearCommittedPendingRenewal,
  resolveSelectedSession
} = require('../src/evidence/renewal-session-store');

const {
  evaluateValidatorRenewal
} = require('../src/evidence/validator-renewal-gate');

const {
  validatorRewardApprovalDelegationTypedData
} = require('../src/evidence/validator-reward-approval-eip712');

const STAKING =
  '0xf2eeCc937E65553C79fB0e81a5B2cDc4C08c6609';

const FINALIZER =
  '0xF100000000000000000000000000000000000001';

const NOW = Math.floor(Date.now() / 1000) * 1000;
const HOUR = 3600000;
const AUTH = 72 * HOUR;
const WINDOW = 20 * 60000;

function digest(file) {
  return crypto.createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
}

async function signedAuth(tier, owner, session, nodeId, issued) {
  const dates = {
    issuedAt: new Date(issued).toISOString(),
    expiresAt: new Date(issued + AUTH).toISOString()
  };

  if (tier === 'Operator') {
    const delegation = {
      version: 1,
      purpose: 'operator-heartbeat',
      chainId: 5546,
      operatorAddress: owner.address,
      nodeId,
      sessionAddress: session.address,
      ...dates
    };

    return {
      version: 1,
      delegation,
      delegationSignature:
        await owner.signMessage(JSON.stringify(delegation))
    };
  }

  const delegation = {
    version: 2,
    purpose: 'validator-reward-approval',
    chainId: 5546,
    validatorAddress: owner.address,
    nodeId,
    sessionAddress: session.address,
    finalizationContract: FINALIZER,
    ...dates
  };

  const typed =
    validatorRewardApprovalDelegationTypedData(delegation);

  return {
    version: 2,
    delegation,
    delegationSignature:
      await owner.signTypedData(
        typed.domain,
        typed.types,
        typed.value
      )
  };
}

for (const tier of ['Operator', 'Validator']) {
  test(`${tier} supports two renewals without epoch reset`, async () => {
    const dir = fixtureStorage.mkdtempSync(
      path.join(os.tmpdir(), 'crylo-repeat-renewal-')
    );

    try {
      const owner = Wallet.createRandom();
      const sessions = [
        Wallet.createRandom(),
        Wallet.createRandom(),
        Wallet.createRandom()
      ];

      const nodeId = `${tier.toLowerCase()}-repeat`;
      const data = path.join(dir, 'data', 'verification');

      fixtureStorage.mkdirSync(data, { recursive: true });

      fixtureStorage.writeFileSync(
        path.join(dir, 'operator.json'),
        JSON.stringify({
          tier,
          operatorAddress: owner.address,
          nodeIdentity: { publicId: nodeId },
          contracts: { nodeStaking: STAKING },
          service: {
            dataDirectory: path.join(dir, 'data')
          }
        })
      );

      const activeAuthPath = path.join(
        dir,
        tier === 'Operator'
          ? 'authorization.json'
          : 'validator-authorization.json'
      );

      const activeKeyPath = path.join(
        dir,
        tier === 'Operator'
          ? 'signing-key'
          : 'validator-session.key'
      );

      fixtureStorage.writeFileSync(
        activeAuthPath,
        JSON.stringify(await signedAuth(
          tier, owner, sessions[0], nodeId, NOW - 24 * HOUR
        )),
        { mode: 0o600 }
      );

      fixtureStorage.writeFileSync(
        activeKeyPath,
        sessions[0].privateKey,
        { mode: 0o600 }
      );

      const evidence = path.join(data, 'epoch-progress.json');

      fixtureStorage.writeFileSync(
        evidence,
        '{"completedWindows":40,"activeWindow":41}'
      );

      const originalHashes = [
        activeAuthPath,
        activeKeyPath,
        evidence
      ].map(digest);

      for (let round = 1; round <= 2; round++) {
        const issue = NOW + (round - 1) * 3 * HOUR;

        const authorization = await signedAuth(
          tier, owner, sessions[round], nodeId, issue
        );

        const pending = path.join(
          dir,
          tier === 'Operator'
            ? 'pending-renewal'
            : 'pending-validator-renewal'
        );

        const keyName =
          tier === 'Operator'
            ? 'signing-key'
            : 'session.key';

        const boundary =
          (Math.floor(issue / WINDOW) + 1) * WINDOW;

        if (tier === 'Operator') {
          stageNodeRenewal({
            directory: dir,
            walletAddress: owner.address,
            expectedNodeId: nodeId,
            canonicalNodeStaking: STAKING,
            authorization,
            signingKey: sessions[round].privateKey,
            nowMs: issue
          });
        } else {
          fixtureStorage.mkdirSync(pending, { mode: 0o700 });

          fixtureStorage.writeFileSync(
            path.join(pending, 'authorization.json'),
            JSON.stringify(authorization),
            { mode: 0o600 }
          );

          fixtureStorage.writeFileSync(
            path.join(pending, keyName),
            sessions[round].privateKey,
            { mode: 0o600 }
          );

          const previousIssued =
            NOW + (round - 2) * 3 * HOUR;

          const previousExpiry =
            round === 1
              ? NOW - 24 * HOUR + AUTH
              : previousIssued + AUTH;

          fixtureStorage.writeFileSync(
            path.join(pending, 'transition.json'),
            JSON.stringify({
              version: 1,
              chainId: 5546,
              validatorAddress: owner.address,
              nodeStaking: STAKING,
              finalizationContract: FINALIZER,
              handoffNotBefore:
                new Date(boundary).toISOString(),
              previousExpiresAt:
                new Date(previousExpiry).toISOString(),
              renewedExpiresAt:
                authorization.delegation.expiresAt
            }),
            { mode: 0o600 }
          );
        }

        const evaluate = tier === 'Operator'
          ? () => evaluatePendingRenewal({
              directory: dir,
              expectedNodeStaking: STAKING,
              nowMs: boundary + 1000,
              verifyOnChainActivation: async () => true
            })
          : () => evaluateValidatorRenewal({
              directory: dir,
              activeAuthorizationPath: activeAuthPath,
              activeKeyPath,
              expectedNodeStaking: STAKING,
              finalizationContract: FINALIZER,
              nowMs: boundary + 1000,
              verifyOnChainActivation: async () => true
            });

        const ready = await evaluate();

        assert.equal(ready.status, 'READY');

        const prepared = prepareSessionSelection({
          directory: dir,
          tier,
          ready
        });

        commitSessionSelection({
          directory: dir,
          tier,
          ready,
          prepared
        });

        assert.equal(
          (await evaluate()).status,
          'ALREADY_COMMITTED'
        );

        assert.equal(
          clearCommittedPendingRenewal({
            directory: dir,
            tier
          }),
          true
        );

        assert.equal(fs.existsSync(pending), false);

        const selected = resolveSelectedSession({
          directory: dir,
          tier,
          defaultAuthorizationPath: activeAuthPath,
          defaultSigningKeyPath: activeKeyPath
        });

        assert.equal(
          selected.sessionAddress,
          sessions[round].address
        );

        assert.deepEqual(
          [activeAuthPath, activeKeyPath, evidence].map(digest),
          originalHashes
        );
      }

      console.log(
        `${tier.toUpperCase()}_TWO_RENEWALS: PASS`
      );
      console.log(
        `${tier.toUpperCase()}_PENDING_CLEANUP: PASS`
      );
      console.log(
        `${tier.toUpperCase()}_CURRENT_SESSION_RESOLVED: PASS`
      );
      console.log(
        `${tier.toUpperCase()}_EPOCH_HISTORY_UNCHANGED: PASS`
      );
    } finally {
      fs.rmSync(dir, {
        recursive: true,
        force: true
      });
    }
  });
}
