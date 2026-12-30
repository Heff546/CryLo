# CryLo Android testnet miner — engine validation stage

ARM64 Android APK intended for device hash-parity testing. No wallet, proxy connection, background mining, auto-start or transaction support is present in this stage. The APK is signed with an ephemeral CI test key, not an official release key.

Build from CryLo's existing embedded proof-of-work source (the internal upstream library directory is unchanged) through the Android APK workflow. The same fixed input is hashed on the Linux host to generate the reference value packaged in the APK. On a physical Android device, tap Verify engine; PASS means one Android hash matched that host-produced reference.

Payout-address binding and support for the approved CryLoProxy protocol must be verified before enabling network mining.

## Device enrollment stage

The Android Keystore creates a P-256 mining-device signing key. Pairing requests contain a public device key, identifier and fresh nonce only. The host enrollment contract invokes the existing wallet's get_address, sign and verify methods following explicit local approval, and rejects mismatched payout or ownership. The host challenge is single-use and expires after one minute. The phone can sign only mining-specific challenges and stores no wallet data. Unit tests use a simulated wallet RPC; live wallet and proxy integration are not yet validated. No internet permission is present in this candidate.

## Host proxy adapter candidate

The host-side TLS adapter connects exclusively to an already authorized CryLoProxy at loopback. It binds to an explicit private IPv4 address, accepts a mining-only device challenge response, uses the configured payout address only in the local proxy login, and permits only validated CryLo proof-of-work jobs and share submissions. Unsupported job fields (including signature key material) cause disconnection. The host-only POSIX launcher checks local testnet daemon health, restores protected persistent enrollment records, and closes connections after revocation or loss of daemon health. Live proxy configuration must be checked against the actual running proxy before deployment. It does not change or bypass proxy authorization, hashrate limits, or consensus. This stage is not a deployment or live proxy test.

### Host candidate (non-root POSIX, testnet only)

Use a host configuration JSON with `bindIp`, `bindPort`, `proxyPort`, `proxyConfig` (existing CryLoProxy config path), `tlsCert`, `tlsKey`, and `registryDir` (private directory). No passwords or wallet keys belong in this configuration. The certificate must identify the LAN address; the Android network client must pin its exact certificate fingerprint before connecting. With the desktop wallet open and its primary address matching the proxy payout, `node mobile/android/host/miner-host.mjs pair CONFIG REQUEST.json --approve` enrolls a device after local approval. `serve CONFIG` starts the gate; `revoke CONFIG DEVICE_ID` removes the enrollment and the running gate closes the corresponding session on its next health check. The desktop wallet is not required for serving jobs. Do not expose the legacy proxy or wallet RPC to mobile clients; the host gate does not itself reconfigure their listeners. This candidate has no Android network client yet and must not be enabled as an operational public service.
