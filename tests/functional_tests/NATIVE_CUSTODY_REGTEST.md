# Native custody regtest smoke test

Isolated candidate, pinned to native source 62778c85441f300c41dced831611c24b5c0bccd7. No production multisig enablement, no consensus changes, no deposit or BridgeManager changes.

Prerequisites: Linux with unprivileged user/network namespaces enabled, iproute2, Python requests, and native CryLo-daemon / CryLo-wallet-rpc built from this review branch. Use a disposable build and preferably a disposable VM. Run:

```bash
bash tests/functional_tests/run_native_custody_regtest.sh /absolute/path/to/build/bin
```

Fails closed if namespace creation is unavailable. It starts fresh offline regtest daemon and six authenticated loopback wallet RPCs using temporary directories and synthetic random wallets. Never connects to existing nodes, never resets a chain, never accepts external RPC endpoints. The provisional 3-of-5 case tests key exchange, one/two signature submission rejection, construction review and confirmed threshold payment. Temporary logs and synthetic wallets are removed on exit. No production keys or funds.

This is initial smoke coverage, not cryptographic audit or approval of 3-of-5 for mainnet. Actual execution is required; build/flag/chain compatibility is not yet established. More tests needed for malicious signers, all threshold subsets, nonce reuse, restart, backup recovery, frozen inputs, reorgs, independently enforced policy before signature release and separate vault keys. Never enable experimental multisig on real funds.

First CI run 47471484145: native build and namespace preflight passed; daemon exited before readiness. Startup logs were lost, so exact runtime cause is unconfirmed. Source inspection found unconditional terminal UI and shutdown on TUI exit even for non-interactive runs. Review branch now bypasses TUI only for non-interactive FAKECHAIN, preserving regular daemon behavior and capturing bounded daemon-only startup diagnostics before wallet creation. No consensus, production wallet or bridge change. This candidate requires CI execution.

Second CI run 47474111285: compilation passed; genesis was rejected before daemon run loop. Source comparison establishes inherited regtest version 1 at height 0 conflicts with generated version 17 and exact HardFork::check. Correct only the regtest schedule to use existing mainnet first version at height 0 and latest version at height 2, matching current native version/activation heights (regtest zero vote threshold retained). No genesis blob, PoW, production hardfork table or verification bypass changed. Disable optional RandomX large pages and full dataset via existing mask 5, remove inherited seed epoch overrides, and enable verification diagnostics. The exact runtime rejection and successful initialization still require CI verification. The previous bad_alloc may have been a handled large-page allocation failure.
