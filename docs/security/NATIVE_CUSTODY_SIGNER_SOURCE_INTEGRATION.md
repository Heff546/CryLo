# Native custody source integration (review only)

This development change carries forward the five prior native custody
changes from the tested Linux custody consolidation source onto the
published Testnet.39 base. The original history and signed tag remain
unchanged. The complete native custody change is not yet a release.

* Baseline: `151ad1d36345ab6b79e363c6c41e4b75cc2708c2`.
* FullCommit compatibility: `f0c83fe48c82ebd962a6f8337e782a48d6cc1545`.
* Initial preparation gate: `908aae87e133bd29df4c467189bfb6d85e7d535b`.
* Witness receipts: `f0f2019e934c963e77ac781f99f1ce418d14100f`.
* Native recipient/change proofs: `e1cb5d8673684c14a73eca82e8f8fc626c66d18d`.
* Authenticated continuation gate: `cc006aa961f1af7198b051c3631ae3e10b3197fb`.

The previously tested patch contexts matched the Testnet.39 baseline
exactly. The native range-proof compatibility file, witness receipt
header and the two associated historical test files match the previous
security branch byte for byte. This does not constitute a fresh build
or functional test on the current network.

The existing `CRYLO_CUSTODY_PRESIGN_HOLD_EXPERIMENT` path remains
compile-time guarded; ordinary release builds do not enable it. The
guarded code requires a pinned witness public key and a signer identity.
It uses Linux Unix-domain sockets and peer credentials and is not a
verified Windows signer implementation. Do not set a generic/shared
witness key or identity or expose a signing RPC endpoint to enable it.
The native multisig protocol remains experimental.

A dedicated protected signer runtime must enforce independently verified
authorization for initial and continuation signing, the intended
threshold and wallet identities, durable input reservations, replay and
rollback protection, native transaction binding and recovery. A transport
connection or an authorization review alone must not permit a spend.
The earlier integration's witness policy was bridge-specific and is not
automatically sufficient for a native-only gas treasury vault.

Before creating or funding vault shares: complete native-only evidence
integration and independent review; compile and verify the intended
signer runtime on each supported platform; verify deployment and recovery
on the existing test network, with explicit authorization and test funds.
No signed release, network, wallet, mining, relay, or custody deployment
is changed by this source commit. Do not use the experimental path for
production custody.
