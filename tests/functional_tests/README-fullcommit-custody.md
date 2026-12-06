# HF21 FullCommit multisignature custody compatibility

Verified on Pi1 using disposable regtest wallets.

Native baseline:
e2b37014d7b31d100003b28e2e2b9df76cbe1ffe

## Compatibility defect

The wallet selects proof version 5 for HF21 FullCommit,
but the inherited multisig transaction builder accepted
only proof versions 3 and 4.

The correction explicitly selects FullCommit type 9,
reuses the existing Bulletproof+ proof generation
primitive, preserves full output commitments and
reconstructs the corresponding range proof commitments.

New FullCommit proofs must match the transaction output
commitments and pass the existing native proof verifier.

No new cryptographic primitive or consensus change
is introduced.

## Actual verified results

- Native 3-of-4 key exchange passed.
- Common multisig wallet identity matched.
- Pinned public wallet address vector matched.
- Actual native wallet funding passed.
- Native multisig output synchronization passed.
- One-signer submission rejected.
- Two-signer submission rejected.
- Duplicate signer attempts rejected.
- Three-signer authorization passed.
- Fourth participant not required during signing.
- No premature transaction broadcast observed.
- Native transaction settlement confirmed.
- FullCommit RingCT type 9 verified.
- Native ring size 22 verified.
- Original native daemon accepted the transaction.
- Original native binaries remained unchanged.

Complete targeted functional integration: 1/1 passed.

## Reproduction

Use a fresh isolated native functional RPC harness.

Copy multisig_fullcommit_custody.py over multisig.py
inside the disposable harness directory only.

Run the existing functional_tests_rpc.py harness with
the multisig test, using a wallet RPC executable built
from the corrected native source.

The original functional multisig suite is retained.

The successful operator test used an isolated relink of
the existing native build with only the affected
multisignature object replaced.

An independent clean release build remains required.

## Security boundaries

The 3-of-4 threshold is a disposable test configuration,
not an approved production signing configuration.

All test signers operated on a single development host.

Native multisignature remains experimental. This test
does not establish resistance to malicious key exchange,
complete cryptographic security, independent recovery,
signer-local authorization or physical host independence.

Legacy proof-version paths were not independently
revalidated by this targeted test.

Independent cryptographic review remains mandatory.

No production key generation, custody migration,
live deployment or mainnet activation is authorized.
