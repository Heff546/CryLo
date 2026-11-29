'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');

const {
  typedDataFor,
  createValidatorRewardAuthorization
} = require('../security/validator-reward-authorization');

const {
  validatorRewardApprovalDelegationTypedData
} = require(
  '../../node-operator/runtime/src/evidence/' +
  'validator-reward-approval-eip712'
);

const {
  verifyValidatorRewardApprovalAuthorization
} = require(
  '../../node-operator/runtime/src/evidence/' +
  'validator-reward-approval-authorization'
);

const FINALIZER =
  '0xF100000000000000000000000000000000000001';

const AUTH_SECONDS = 72 * 3600;

function fixture(owner, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);

  return {
    signer: owner,
    validatorAddress: owner.address,
    nodeId: 'validator-testnet31',
    finalizationContract: FINALIZER,
    activationStartedAtSeconds: now - 60,
    activationExpiresAtSeconds:
      now - 60 + AUTH_SECONDS,
    ...overrides
  };
}

test('Electron EIP712 matches Validator runtime exactly',
  async () => {
    const owner = Wallet.createRandom();
    const result =
      await createValidatorRewardAuthorization(
        fixture(owner)
      );

    const electronTyped =
      typedDataFor(
        result.authorization.delegation
      );

    const runtimeTyped =
      validatorRewardApprovalDelegationTypedData(
        result.authorization.delegation
      );

    assert.deepEqual(
      electronTyped.domain,
      runtimeTyped.domain
    );

    assert.deepEqual(
      electronTyped.types,
      runtimeTyped.types
    );

    assert.deepEqual(
      electronTyped.value,
      runtimeTyped.value
    );

    const verified =
      verifyValidatorRewardApprovalAuthorization({
        authorization: result.authorization,
        expectedValidatorAddress: owner.address,
        expectedValidatorNodeId:
          'validator-testnet31',
        expectedSessionAddress:
          result.sessionAddress,
        expectedFinalizationContract:
          FINALIZER
      });

    assert.equal(
      verified.signatureSigner,
      owner.address
    );

    assert.equal(
      verified.sessionAddress,
      result.sessionAddress
    );

    assert.equal(
      Date.parse(verified.expiresAt) -
        Date.parse(verified.issuedAt),
      AUTH_SECONDS * 1000
    );

    assert.equal(
      Object.hasOwn(
        result.authorization,
        'sessionPrivateKey'
      ),
      false
    );

    console.log('ELECTRON_RUNTIME_EIP712_PARITY: PASS');
    console.log('VALIDATOR_72_HOUR_AUTHORIZATION: PASS');
    console.log('BOUND_WALLET_SIGNATURE: PASS');
    console.log('PRIVATE_KEY_SEPARATION: PASS');
  }
);

test('rejects mismatched bound wallet',
  async () => {
    const signer = Wallet.createRandom();

    await assert.rejects(
      createValidatorRewardAuthorization(
        fixture(signer, {
          validatorAddress:
            Wallet.createRandom().address
        })
      ),
      /wallet mismatch/
    );
  }
);

test('rejects incorrect activation lifetime',
  async () => {
    const owner = Wallet.createRandom();
    const values = fixture(owner);

    await assert.rejects(
      createValidatorRewardAuthorization({
        ...values,
        activationExpiresAtSeconds:
          values.activationExpiresAtSeconds - 60
      }),
      /72-hour/
    );
  }
);

test('rejects modified EIP712 delegation',
  async () => {
    const owner = Wallet.createRandom();

    const result =
      await createValidatorRewardAuthorization(
        fixture(owner)
      );

    const tampered = {
      ...result.authorization,
      delegation: {
        ...result.authorization.delegation,
        nodeId: 'wrong-validator-node'
      }
    };

    assert.throws(
      () =>
        verifyValidatorRewardApprovalAuthorization({
          authorization: tampered
        }),
      /signature mismatch/
    );
  }
);

test('rejects incorrect finalization contract',
  async () => {
    const owner = Wallet.createRandom();

    const result =
      await createValidatorRewardAuthorization(
        fixture(owner)
      );

    assert.throws(
      () =>
        verifyValidatorRewardApprovalAuthorization({
          authorization: result.authorization,
          expectedFinalizationContract:
            Wallet.createRandom().address
        }),
      /finalization contract mismatch/
    );
  }
);
