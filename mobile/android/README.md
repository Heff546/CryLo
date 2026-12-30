# CryLo Android testnet miner — engine validation stage

ARM64 Android APK intended for device hash-parity testing. No wallet, proxy connection, background mining, auto-start or transaction support is present in this stage. The APK is signed with an ephemeral CI test key, not an official release key.

Build from the existing CryLo RandomWOW source through the Android APK workflow. The same fixed input is hashed on the Linux host to generate the reference value packaged in the APK. On a physical Android device, tap Verify engine; PASS means one Android hash matched that host-produced reference.

Payout-address binding and support for the approved CryLoProxy protocol must be verified before enabling network mining.

## Device enrollment stage

The Android Keystore creates a P-256 mining-device signing key. Pairing requests contain a public device key, identifier and fresh nonce only. The host enrollment contract invokes the existing wallet's get_address, sign and verify methods following explicit local approval, and rejects mismatched payout or ownership. The host challenge is single-use and expires after one minute. The phone can sign only mining-specific challenges and stores no wallet data. Unit tests use a simulated wallet RPC; live wallet and proxy integration, durable host registry and device network session/revocation enforcement are not yet implemented. No internet permission is present in this candidate.
