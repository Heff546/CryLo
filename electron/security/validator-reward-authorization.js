'use strict';

const {
  Wallet,
  getAddress,
  keccak256,
  toUtf8Bytes,
  verifyTypedData
} = require('ethers');

const CHAIN_ID = 5546;
const LIFETIME_SECONDS = 72 * 60 * 60;

const PURPOSE = 'validator-reward-approval';

const TYPES = Object.freeze({
  ValidatorRewardApprovalDelegation: [
    { name: 'version', type: 'uint256' },
    { name: 'purposeHash', type: 'bytes32' },
    { name: 'validatorAddress', type: 'address' },
    { name: 'validatorNodeIdHash', type: 'bytes32' },
    { name: 'sessionAddress', type: 'address' },
    { name: 'issuedAt', type: 'uint64' },
    { name: 'expiresAt', type: 'uint64' }
  ]
});

function hashText(value) {
  return keccak256(toUtf8Bytes(value));
}

function canonicalSeconds(value, name) {
  const ms = Date.parse(value);

  if (
    !Number.isSafeInteger(ms) ||
    ms % 1000 !== 0 ||
    new Date(ms).toISOString() !== value
  ) {
    throw new Error(`${name} must be canonical UTC seconds`);
  }

  return ms / 1000;
}

function typedDataFor(delegation) {
  if (
    delegation.version !== 2 ||
    delegation.purpose !== PURPOSE ||
    delegation.chainId !== CHAIN_ID ||
    typeof delegation.nodeId !== 'string' ||
    delegation.nodeId.trim() === ''
  ) {
    throw new Error('Invalid Validator delegation');
  }

  const issuedAt = canonicalSeconds(
    delegation.issuedAt,
    'issuedAt'
  );

  const expiresAt = canonicalSeconds(
    delegation.expiresAt,
    'expiresAt'
  );

  if (expiresAt - issuedAt !== LIFETIME_SECONDS) {
    throw new Error(
      'Validator authorization must last exactly 72 hours'
    );
  }

  const finalizer = getAddress(
    delegation.finalizationContract
  );

  return Object.freeze({
    domain: Object.freeze({
      name: 'CryLoNexus Validator Reward Approval',
      version: '2',
      chainId: CHAIN_ID,
      verifyingContract: finalizer
    }),

    types: TYPES,

    value: Object.freeze({
      version: 2,
      purposeHash: hashText(PURPOSE),
      validatorAddress:
        getAddress(delegation.validatorAddress),
      validatorNodeIdHash:
        hashText(delegation.nodeId),
      sessionAddress:
        getAddress(delegation.sessionAddress),
      issuedAt,
      expiresAt
    })
  });
}

async function createValidatorRewardAuthorization({
  signer,
  validatorAddress,
  nodeId,
  finalizationContract,
  activationStartedAtSeconds,
  activationExpiresAtSeconds,
  nowMs = Date.now(),
  sessionWallet = Wallet.createRandom()
}) {
  if (
    !signer ||
    typeof signer.getAddress !== 'function' ||
    typeof signer.signTypedData !== 'function'
  ) {
    throw new Error('Bound Nexus signing wallet required');
  }

  const owner = getAddress(validatorAddress);

  if (getAddress(await signer.getAddress()) !== owner) {
    throw new Error('Bound Nexus wallet mismatch');
  }

  const start = Number(activationStartedAtSeconds);
  const expiry = Number(activationExpiresAtSeconds);

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(expiry) ||
    expiry - start !== LIFETIME_SECONDS ||
    start * 1000 > nowMs + 300000 ||
    expiry * 1000 <= nowMs
  ) {
    throw new Error(
      'Invalid 72-hour on-chain activation dates'
    );
  }

  const delegation = {
    version: 2,
    purpose: PURPOSE,
    chainId: CHAIN_ID,
    validatorAddress: owner,
    nodeId,
    sessionAddress:
      getAddress(sessionWallet.address),
    finalizationContract:
      getAddress(finalizationContract),
    issuedAt:
      new Date(start * 1000).toISOString(),
    expiresAt:
      new Date(expiry * 1000).toISOString()
  };

  const typed = typedDataFor(delegation);

  const signature = await signer.signTypedData(
    typed.domain,
    typed.types,
    typed.value
  );

  if (
    getAddress(verifyTypedData(
      typed.domain,
      typed.types,
      typed.value,
      signature
    )) !== owner
  ) {
    throw new Error(
      'Validator delegation signature verification failed'
    );
  }

  return Object.freeze({
    authorization: Object.freeze({
      version: 2,
      delegation: Object.freeze(delegation),
      delegationSignature: signature
    }),

    sessionAddress:
      sessionWallet.address,

    // This key is returned only to the secure credential
    // staging layer. Never include it in IPC results or logs.
    sessionPrivateKey:
      sessionWallet.privateKey
  });
}

module.exports = Object.freeze({
  typedDataFor,
  createValidatorRewardAuthorization
});
