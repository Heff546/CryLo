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


## Testnet-only offline proof helper

The existing native-final-binding fixture from the private custody integration
has been adapted as `src/wallet/native_custody_proof.cpp`. It uses TESTNET
address parsing throughout, enforces unique JSON object fields, verifies the
prepared/native transaction and exact recipient/change proofs, and supports
initial, intermediate and fully signed verification. The intermediate checks
construction and signer-set continuity, not a complete threshold signature.
Only the final stage verifies the complete native RingCT signature and returns
exact consensus transaction bytes/hash with the native signer public identities.

The optional Linux CMake target `native_custody_proof` (binary
`CryLo-custody-proof`) is disabled by default, excluded from the default build
and not installed by the ordinary release installer. It is an offline
verification tool, not a signing daemon or custody authorization. It accepts
private input through stdin; never print, log, transmit or store its raw
output or view-key material outside the protected signer boundary. It disables
core dumps. Production custody and Windows configurations are not supported.

The source has not yet been compiled against Testnet.39 integration or
validated on the existing chain. Before use, verify the exact binary, real
three-stage testnet signing and native signer enrollment, then integrate
the durable separate authorization service, real ownership/evidence readers
and recovery. This target does not enable the experimental wallet signing
guard, add a standard release dependency, or change consensus or existing
runtime behavior. A prior fixture's historical verification is not proof
of this testnet build.

## Read-only native input inventory

The existing authenticated `incoming_transfers` response now exposes two
additional booleans, `key_image_known` and `key_image_partial`, copied
from the wallet's existing transfer state. A custody reviewer must require
known=true and partial=false, and independently compare the selected
key image, amount, output identity, origin transaction and chain state.
The original key_image field remains unchanged for existing callers.
No new RPC method, signing capability, wallet credential, listener or
consensus rule is introduced. Do not infer complete multisig input
ownership from the presence of a hex key image alone. Native compilation
and verification against an actual synchronized 3-of-4 testnet wallet
are still required.

## Common Linux private signer binary (development only)

The dedicated experimental gate can now use a root-pinned signer identity
at the fixed path /etc/crylo-native-signer/signer-id. The ID is read from
a regular single-link root-owned file, via root-owned non-writable
directories opened without following symlinks; an unsafe or missing
identity holds signing. The ID is fixed in the process after the first
gate call. The receipt witness's Ed25519 public key remains compiled in
and the receipt challenge, stage, digest and signer-specific binding
remain mandatory. No socket request or environment variable selects
the signer identity. The old per-binary compile-time ID path remains
available for the historical isolated custody tests.

The opt-in CMake flag CRYLO_BUILD_PROTECTED_CUSTODY_SIGNER requires a
64-lowercase-hex raw witness public key via
CRYLO_CUSTODY_WITNESS_PUBLIC_KEY_HEX. It defines the guard only in
wallet2.cpp; the default remains OFF. This is for a separate private
infrastructure build, never for the ordinary user wallet release.
The witness private key must not be on the public relay.

Pi1, Pi2 and Pi3 have independently prepared Ed25519 approval and
checkpoint authentication keys; those are not native multisig shares.
Windows is not yet supported by this Linux guard. A fourth independent
native multisig participant is required for enrollment before a
3-of-4 transaction can be tested. No live vault or protected signing
runtime is deployed. Only the standalone C++ identity parser and
metadata policy test has been compiled locally; a full protected
ARM64 build and real root-config/receipt integration remain mandatory.
