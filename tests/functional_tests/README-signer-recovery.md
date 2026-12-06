# Native threshold signer recovery

Verified using disposable CryLo regtest wallets on Pi1.

Native FullCommit baseline:
f0c83fe48c82ebd962a6f8337e782a48d6cc1545

## Verified recovery results

- Encrypted native signer key-file backup.
- Original disposable signer keys and cache removed.
- Incorrect recovery password rejected.
- Recovery without copying the original wallet cache.
- Original custody address preserved.
- Original 3-of-4 threshold preserved.
- Native output inventory and balances reconstructed.
- Native multisignature synchronization restored.
- Recovered signer contributed a native signature.
- Duplicate signatures rejected.
- Insufficient signing threshold rejected.
- No premature transaction broadcast.
- Native FullCommit RingCT type 9 confirmed.
- Native ring size 22 confirmed.
- Native transaction settlement confirmed.
- Functional integration: 1/1 passed.

## Reproduction

Use a fresh isolated functional RPC harness.

Copy multisig_signer_recovery.py over multisig.py
inside the disposable harness only.

Use the corrected FullCommit wallet RPC candidate
and the original validating native daemon.

The recovery test intentionally creates a fresh
disposable wallet and does not access live funds.

## Security limitations

One disposable signer was recovered on one host.
Independent production signer recovery, durable
authorization state recovery, malicious key exchange,
physical signer isolation and independent cryptographic
review remain unverified.

The 3-of-4 test configuration is not an approved
production signing configuration.

No production custody migration, native consensus
change, mainnet deployment or cold storage activation
is authorized by this test.
