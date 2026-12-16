CryLo — Windows x64 installation (Testnet v4)

The historical WSL, third-party miner, pool, and old mainnet instructions are retired. Do not follow copies of those instructions.

Use the official guide: https://crylo.network/participate/
Official releases: https://github.com/Heff546/CryLo/releases

For a first-time source-checkout installation with Git already installed, use Windows Command Prompt (CMD):

  git clone --branch testnet --single-branch https://github.com/Heff546/CryLo.git "%USERPROFILE%\CryLo" && cd /d "%USERPROFILE%\CryLo"
  crylo.cmd update

For an existing supported installation, open a new Command Prompt and run:

  crylo update

Verify release authenticity using the signed manifest and matching platform package. Open CryLo Daemon, synchronize, and keep it running while using CryLo Wallet. Start CPU solo mining from the wallet's Mining tab. No public pool or third-party miner is required. Keep recovery information offline and never mix Testnet and Mainnet data.

Mainnet has not launched. Fresh-machine source-checkout validation remains a separate release task.
