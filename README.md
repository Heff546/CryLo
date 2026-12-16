# CryLo Network — Layer 1 and desktop wallet

**Status: Public Testnet v4. Mainnet has not launched.** The latest published five-platform prerelease as of December 15, 2026 is [v1.1.1-testnet.35](https://github.com/Heff546/CryLo/releases/tag/v1.1.1-testnet.35). Publication is not a claim that all live bridge and mainnet security gates have passed.

## Source and release navigation

| Reference | Purpose |
| --- | --- |
| [testnet](https://github.com/Heff546/CryLo/tree/testnet) | Preserved Testnet v4 development foundation |
| [v1.1.1-testnet.35](https://github.com/Heff546/CryLo/tree/v1.1.1-testnet.35) | Fixed published Testnet release tag |
| [main](https://github.com/Heff546/CryLo/tree/main) | Mainnet preparation; not approved production source |
| [Contributor policy](https://github.com/Heff546/CryLo/blob/testnet/docs/TESTNET_MAINNET_CONTRIBUTING.md) | Network separation and release gates |

Moving branches may differ from the release tag. Do not deploy historical mainnet candidates or merge testnet wholesale into main. Preserve published tags, manifests and rollback evidence. Mainnet requires independent consensus, genesis, custody and release authorization.

## Network at a glance

CryLo is a privacy-focused, CryptoNote-derived Layer 1 for private payments and independent CPU solo mining. CryLo Nexus is the companion Layer 2 execution network for wallet-bound applications, staking and node services. Nexus uses a separate EVM execution chain; its bridge and privacy controls do not imply that every EVM transaction is confidential.

| Parameter | Testnet v4 policy |
| --- | --- |
| Maximum supply | 5,000,000 CryLo |
| Mining | CPU solo mining (rx/crylo); no public pools |
| Block target | 210 seconds |
| Starting reward / floor | 2.5 / 0.2 CryLo |
| Linear emission | 3,703,704 blocks |
| Miner reward vesting | 50% immediate; 50% over 45 days |
| Funding allocations | 0.75% development; 0.25% liquidity; 0.50% gas treasury |
| Native CryLo / wCryLo precision | 11 decimals |
| Nexus CRYLO gas precision | 18 decimals |

The optional authorized LAN proxy has a 40 kH/s aggregate policy ceiling; independent daemon solo mining is not subject to that proxy limit. The desktop wallet integrates payments, vesting, mining, a permanently bound Nexus wallet, bridge controls, staking and node management. Nexus testnet chain ID is 5546; Operator and Validator stake requirements are 300 and 750 wCryLo respectively. Bridge-in and bridge-out are subject to live custody policy; outbound lockdown may prevent withdrawals. NFTs and DEX are upcoming, not launched features.

## Getting started

- Follow the official [Participate guide](https://crylo.network/participate/) or use the [Testnet.35 prerelease](https://github.com/Heff546/CryLo/releases/tag/v1.1.1-testnet.35) with its signed manifest and checksums. Available packages: Windows x64, Linux x64/ARM64, macOS Intel/Apple Silicon. macOS packages are unsigned/unnotarized by Apple; follow the [documented installation process](https://github.com/Heff546/CryLo/blob/testnet/docs/macos-unsigned-release-installation.md).
- For existing supported installations, run `crylo update` from a new terminal or Command Prompt. Source-checkout installation requires Git; see the Participate guide for platform-specific commands.
- Open CryLo Daemon first and wait for synchronization. Keep it running while using CryLo Wallet. Use the wallet Mining tab for solo mining.
- Verify artifacts with the signed release manifest. Never mix Testnet and Mainnet wallet or chain data.

## Links and attribution

[Official website](https://crylo.network/) · [Block explorer](https://crylo.network/explorer/) · [All releases](https://github.com/Heff546/CryLo/releases) · [Community](https://discord.gg/Vd5HtkGHQU)

CryLo is an independent network. Inherited open-source components retain their original copyright and license notices; see [LICENSE](LICENSE) for BSD-3-Clause and MIT terms and the individual files for component-specific terms.
