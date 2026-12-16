# CryLo release checklist

- [ ] Confirm intended network, source commit and release scope; preserve Testnet v4 and signed tags.
- [ ] Validate consensus, historical replay, wallet compatibility, mining, treasury policy and security regressions appropriate to the release.
- [ ] Verify Nexus compatibility, bridge custody restrictions and node-service integration where applicable.
- [ ] Build and test Windows x64, Linux x64/ARM64 and macOS x64/ARM64 packages; validate architecture and rollback.
- [ ] Verify exact binaries, signed manifest and checksums; disclose unsigned/unnotarized macOS package status.
- [ ] Confirm installation/update instructions and official website links.
- [ ] Publish only after explicit approval. Mainnet requires separate genesis, consensus, custody and operational approval.

See the [contributor policy](https://github.com/Heff546/CryLo/blob/testnet/docs/TESTNET_MAINNET_CONTRIBUTING.md) and [official releases](https://github.com/Heff546/CryLo/releases). Historical upstream pool, wallet and exchange notification instructions do not apply to CryLo.
