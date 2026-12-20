# CryLo — Testnet

> **TESTNET V4 SOURCE — NOT MAINNET.** The latest published five-platform prerelease as of December 15, 2026 is [Testnet.35](https://github.com/Heff546/CryLo/releases/tag/v1.1.1-testnet.35). Reproduce the release using its [immutable tag](https://github.com/Heff546/CryLo/tree/v1.1.1-testnet.35), not a moving branch.
>
> **Mainnet has not launched.** The [main branch](https://github.com/Heff546/CryLo/tree/main) is preparation only. Keep Testnet and Mainnet data and wallets separate.
>
> Supported packages: Windows x64, Linux x64/ARM64, macOS Intel/Apple Silicon. macOS packages are unsigned/unnotarized. Use the [installation guide](https://crylo.network/participate/) and signed release manifest. Existing installations update with `crylo update`. Open the daemon before the wallet and keep it running.

**Testnet security completion:** See [the Testnet security gates](docs/security/TESTNET_SECURITY_COMPLETION_GATES.md) for the L1 treasury-proof, Electron/Nexus private-bridge, staking, gas and proxy checks still required before Mainnet development.

**For contributors:** See [Testnet-to-Mainnet source policy](docs/TESTNET_MAINNET_CONTRIBUTING.md) for which changes belong on `testnet`, which remain Mainnet-only, how Testnet V4 consensus is protected, and what evidence is still required before Mainnet release.

CryLo is a privacy-focused, CryptoNote-derived Layer 1 for private payments and independent CPU solo mining. CryLoNexus is its companion Layer 2 execution network. Privacy-aware wallet and bridge controls do not make every EVM transaction confidential.

The ecosystem consists of:

- **CryLo** — the mineable Layer 1 asset
- **wCryLo** — the bridged CryLo asset used on CryLoNexus
- **CRYLO** — the native CryLoNexus gas asset
- **CryLo Wallet** — the Electron desktop wallet and control interface
- **CryLoNexus** — the companion execution network for bridge, staking, node services, and additional CryLo functionality
- **CryLo-Proxy** — an optional authorized LAN mining proxy with a 40 kH/s aggregate policy ceiling

CryLo is currently in public testnet development ahead of mainnet release.

## CryLo Network

| Parameter | Value |
| --- | --- |
| Maximum supply | 5,000,000 CryLo |
| Mining | CPU-only |
| Algorithm | rx/crylo |
| Block target | 210 seconds |
| Starting block reward | 2.5 CryLo |
| Reward floor | 0.2 CryLo |
| Linear emission | 3,703,704 blocks |
| Miner unlock | 50% immediate |
| Miner vesting | 50% over 45 days |
| Development allocation | 0.75% |
| Liquidity allocation | 0.25% |
| CryLo Gas Treasury allocation | 0.50% |
| P2P port | 22640 |
| RPC port | 22641 |
| ZMQ port | 22642 |

CryLo and wCryLo use **11 decimal places**.

## Mining

CryLo uses native daemon-based solo mining.

Supported mining interfaces are:

- CryLo Wallet mining
- direct CryLo daemon mining
- CryLo-Proxy mining

Every normal mining machine runs its own CryLo daemon and connects independently to the CryLo P2P network.

CryLo-Proxy may be used when multiple lower-hashrate machines share one local daemon while remaining within the approved 40 kH/s aggregate proxy policy ceiling. Direct local-daemon solo mining is not subject to this proxy ceiling.

CryLo does not use public mining gateways, pooled template distribution, or Stratum-style shared mining infrastructure.

## CryLo Wallet

The CryLo Electron wallet provides the primary desktop interface for the ecosystem.

Current wallet functionality includes:

- create, open, and restore CryLo wallets
- send and receive CryLo
- transaction history
- vested mining reward tracking
- integrated daemon mining controls
- live mining statistics
- CryLoNexus wallet binding
- CryLo ↔ wCryLo bridge controls
- wCryLo balances
- CryLoNexus gas management
- staking and reward controls
- Operator and Validator registration
- Node Center installation, connection, verification, and operation
- node diagnostics and service controls
- CryLoNexus transaction history

Wallet data and bound CryLoNexus wallet information remain in the user's existing CryLo Wallet application-data directories across updates.

## CryLoNexus

CryLoNexus extends the CryLo ecosystem without replacing CryLo Layer 1.

Current testnet network parameters include:

| Parameter | Value |
| --- | --- |
| Chain ID | 5546 |
| Native gas asset | CRYLO |
| Bridged asset | wCryLo |
| CryLo / wCryLo decimals | 11 |
| CRYLO gas decimals | 18 |

A CryLoNexus wallet is permanently bound to a single CryLo wallet; the binding cannot be reassigned.

The Electron wallet retrieves active CryLoNexus runtime and contract configuration from the CryLoNexus Foundation service rather than relying on user-entered contract addresses.

## Bridge

The CryLo bridge connects the mineable Layer 1 CryLo asset with wCryLo on CryLoNexus.

The bridge architecture supports the following directions, subject to live custody authorization:

- **CryLo → wCryLo**
- **wCryLo → CryLo**

Bridge activity is handled through the CryLo Wallet and the CryLoNexus bridge services. Outbound releases may be disabled by custody lockdown; do not assume withdrawals are available. Mainnet custody requires explicit launch approval. NFTs and DEX remain upcoming features.

## Staking and Nodes

CryLoNexus currently supports two node staking tiers:

| Tier | Required stake |
| --- | ---: |
| Operator | 300 wCryLo |
| Validator | 750 wCryLo |

Validator is treated as an upgrade from Operator within the unified Node Center workflow.

The Node Center guides operators through:

1. Register
2. Install
3. Connect
4. Verify
5. Operate

The persistent CryLoNexus Node Service provides runtime status, diagnostics, RPC monitoring, bridge monitoring, gas monitoring, revenue monitoring, metrics, and verification functions used by the wallet.

## Release Architecture

CryLo releases support native packaging for the host operating system and architecture.

The release pipeline detects the current platform and selects the matching CryLo binaries before packaging the Electron wallet.

Supported release targets include:

- Linux ARM64
- Linux x64
- Windows x64
- macOS x64
- macOS ARM64

Release packaging verifies that bundled CryLo daemon and wallet-RPC binaries match the intended architecture.

## Repository Layout

Major project areas include:

```text
electron/        CryLo Electron wallet
node-operator/   Bundled node protocol/runtime integration; canonical service source in CryLo-Nexus
src/             CryLo core source
cmake/           CMake support
scripts/         build and release tooling
tests/           CryLo core tests
external/        upstream third-party dependencies
```

Files under `external/` may retain upstream project naming, metadata, contract-address filenames, and attribution required by those dependencies.

## Security

Never commit wallet files, wallet key files, private keys, seeds, credentials, or local runtime secrets to the repository.

Local wallet and node configuration belongs in the user's application-data or service configuration directories, not in Git.

## Community

[Official website](https://crylo.network/) · [Participate](https://crylo.network/participate/) · [Block explorer](https://crylo.network/explorer/) · [Discord](https://discord.gg/Vd5HtkGHQU)

## Credits and License

CryLo is an independent network built on inherited open-source technology.

CryLo includes substantial project-specific work covering its network economics, mining architecture, Electron wallet, CryLoNexus integration, bridge, staking, Node Center, and supporting infrastructure.

The repository LICENSE contains BSD-3-Clause and MIT terms. Individual components may have additional applicable license terms.

See [LICENSE](LICENSE) for complete licensing information.

All applicable upstream copyright and attribution notices remain preserved.
