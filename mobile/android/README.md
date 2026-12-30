# CryLo Android testnet miner — engine validation stage

ARM64 Android APK intended for device hash-parity testing. No wallet, proxy connection, background mining, auto-start or transaction support is present in this stage. The APK is signed with an ephemeral CI test key, not an official release key.

Build from the existing CryLo RandomWOW source through the Android APK workflow. The same fixed input is hashed on the Linux host to generate the reference value packaged in the APK. On a physical Android device, tap Verify engine; PASS means one Android hash matched that host-produced reference.

Payout-address binding and support for the approved CryLoProxy protocol must be verified before enabling network mining.
