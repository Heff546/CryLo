'use strict';

require('dotenv').config({ quiet: true });

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, session } = require('electron');

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const http = require('http');
const os = require('os');
const { ethers } = require('ethers');
const {
  activateNodeWithReceipt
} = require('./security/node-activation');
const {
  assertNodeServiceMayStart
} = require('./security/node-service-policy');
const { privateReleaseCommitment, requireBridgeApiUrl } = require('./security/private-bridge');
const { rememberBridgeStatusCapability, bridgeStatusCapability } = require('./security/bridge-status-capabilities');
const NEXUS_PROFILE = require('./security/nexus-network-profile.json');
const {
  isWalletDocument,
  trustedIpcSender,
  safeExternalHttpsUrl
} = require('./security/renderer-policy');

// All renderer-to-main IPC handlers, including wallet RPC, bridge, staking,
// miner and local file actions, are gated to the top-level local wallet page.
// Never authorize a child frame solely because it belongs to our window.
function secureIpcHandle(channel, handler) {
  return ipcMain.handle(channel, (event, ...args) => {
    if (!trustedIpcSender(event, mainWindow)) {
      throw new Error('CryLo blocked an unauthorized renderer IPC request.');
    }
    return handler(event, ...args);
  });
}

function openVerifiedExternalLink(value) {
  const safeUrl = safeExternalHttpsUrl(value);
  if (!safeUrl) return;
  void shell.openExternal(safeUrl).catch(error => {
    console.error('CryLo could not open validated external link:', error);
  });
}

// ─── Constants ───────────────────────────────────────────────────────────────
const DAEMON_RPC_PORT   = 22641;
const WALLET_RPC_PORT   = 22643;
const WALLET_DIR_NAME   = 'wallets';
const LOG_DIR_NAME      = 'logs';
const DATA_DIR_NAME     = 'CryLo-testnet';

// CryLo and wCryLo use 11 decimal places. Nexus native CRYLO uses 18.
const CRYLO_DECIMALS = 11;
const wCryLo_DECIMALS = 11;
const NEXUS_GAS_DECIMALS = 18;

function parseWcryloUnits(amountText) {
  return ethers.parseUnits(String(amountText), wCryLo_DECIMALS);
}

function formatWcryloUnits(amount) {
  return ethers.formatUnits(amount, wCryLo_DECIMALS);
}

function formatNexusGasUnits(amount) {
  return ethers.formatUnits(amount, NEXUS_GAS_DECIMALS);
}

const BRIDGE_API_URL = process.env.CRYLONEXUS_API_URL || NEXUS_PROFILE.bridgeApiUrl;
function bridgeApiEndpoint() { return requireBridgeApiUrl(BRIDGE_API_URL); }
function assertPinnedTestnetNexusProfile() {
  if (NEXUS_PROFILE.network !== 'testnet' ||
      NEXUS_PROFILE.l1Network !== 'testnet' ||
      NEXUS_PROFILE.bridgePrivacyVersion !== 'private-v3-canonical' ||
      !Number.isSafeInteger(NEXUS_PROFILE.chainId) ||
      NEXUS_PROFILE.chainId !== 5546 ||
      !ethers.isHexString(NEXUS_PROFILE.genesisHash, 32)) {
    throw new Error('Nexus Private V3 chain identity not yet pinned into this Electron release');
  }
}


const NEXUS_RUNTIME_CACHE_MS = 60_000;

let nexusRuntimeCache = null;
let nexusRuntimeLoadedAt = 0;
let nexusRuntimeInFlight = null;
let nexusRuntimeGeneration = 0;
let nexusRuntimeRetryAt = 0;
let nexusRuntimeRetryDelay = 30_000;

function isNexusRateLimit(error) {
  return [
    error?.message, error?.shortMessage, error?.reason, error?.status,
    error?.statusCode, error?.response?.status, error?.response?.statusCode,
    error?.info?.responseStatus, error?.info?.error?.message
  ].some(value => /\b429\b|too many requests|rate.limit/i.test(String(value || '')));
}

const REQUIRED_NEXUS_CONTRACTS = [
  'wCryLo',
  'BridgeManager',
  'BridgeLedger',
  'BridgeReserveVault',
  'WalletRegistry',
  'GasManager',
  'GasTreasuryVault',
  'RewardManager',
  'RewardVault',
  'Staking',
  'NodeStaking',
  'RevenueRouter',
  'RevenuePolicy'
];

const OPTIONAL_NEXUS_CONTRACTS = [
  'CryLoInteractiveNFT',
  'CryLoBuybackVault',
  'NFTRevenueSplitter'
];

async function getNexusRuntimeConfig(forceRefresh = false) {
  assertPinnedTestnetNexusProfile();
  if (nexusRuntimeInFlight) return nexusRuntimeInFlight;
  const now = Date.now();

  if (now < nexusRuntimeRetryAt) {
    throw new Error('Nexus rate limited (HTTP 429); waiting before retrying');
  }
  if (
    !forceRefresh &&
    nexusRuntimeCache &&
    now - nexusRuntimeLoadedAt < NEXUS_RUNTIME_CACHE_MS
  ) {
    return nexusRuntimeCache;
  }
  const generation = nexusRuntimeGeneration;
  nexusRuntimeInFlight = (async () => {
    try {
      const runtime = await loadNexusRuntimeConfig();
      if (generation !== nexusRuntimeGeneration) {
        throw new Error('Nexus runtime validation was invalidated');
      }
      nexusRuntimeCache = runtime;
      nexusRuntimeLoadedAt = Date.now();
      nexusRuntimeRetryAt = 0;
      nexusRuntimeRetryDelay = 30_000;
      return runtime;
    } catch (error) {
      nexusRuntimeCache = null;
      nexusRuntimeLoadedAt = 0;
      if (isNexusRateLimit(error)) {
        nexusRuntimeRetryAt = Date.now() + nexusRuntimeRetryDelay;
        nexusRuntimeRetryDelay = Math.min(nexusRuntimeRetryDelay * 2, 300_000);
      }
      throw error;
    }
  })();
  try {
    return await nexusRuntimeInFlight;
  } finally {
    nexusRuntimeInFlight = null;
  }
}

async function loadNexusRuntimeConfig() {
  const response = await fetch(
    `${bridgeApiEndpoint()}/nexus/bridge-config`,
    {
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: 'application/json'
      }
    }
  );

  if (response.status === 429) throw new Error('Nexus configuration HTTP 429 Too Many Requests');
  const raw = await response.text();

  let data;
  try {
    data = JSON.parse(raw);
  } catch (_) {
    throw new Error(
      `CryLoNexus Foundation returned invalid JSON: ${raw.slice(0, 200)}`
    );
  }

  if (!response.ok || !data?.ok) {
    throw new Error(
      data?.error ||
      `CryLoNexus Foundation configuration failed with HTTP ${response.status}`
    );
  }

  const rpc = String(data.rpc || '').trim();
  const chainId = Number(data.chainId);
  const sourceContracts = data.contracts || {};

  requireBridgeApiUrl(rpc);

  if (!Number.isSafeInteger(chainId) || chainId !== NEXUS_PROFILE.chainId ||
      data.bridgePrivacyVersion !== 'private-v3-canonical' ||
      data.cryloL1Network !== NEXUS_PROFILE.l1Network) {
    throw new Error('Nexus bridge API does not match the signed Electron network identity');
  }

  const contracts = {};

  for (const name of REQUIRED_NEXUS_CONTRACTS) {
    const address = sourceContracts[name];

    if (!ethers.isAddress(address)) {
      throw new Error(
        `CryLoNexus Foundation returned an invalid ${name} address.`
      );
    }

    const normalized = ethers.getAddress(address);

    if (normalized === ethers.ZeroAddress) {
      throw new Error(
        `CryLoNexus Foundation returned a zero ${name} address.`
      );
    }

    contracts[name] = normalized;
  }

  // The V3 private bridge is a protocol upgrade, NOT a separate token.
  // Do not accept a Foundation manifest pointing at the unused parallel
  // wrapped asset or its new BridgeManager on existing Nexus 5546.
  for (const [name,pinned] of [
    ['wCryLo',NEXUS_PROFILE.wCryLoAddress],
    ['BridgeManager',NEXUS_PROFILE.bridgeManagerAddress],
    ['BridgeLedger',NEXUS_PROFILE.bridgeLedgerAddress],
    ['BridgeReserveVault',NEXUS_PROFILE.bridgeReserveVaultAddress]
  ]) {
    if (!ethers.isAddress(pinned) ||
        contracts[name] !== ethers.getAddress(pinned)) {
      throw new Error('Nexus single-token V3 contract identity mismatch: '+name);
    }
  }

  /*
   * NFT and buyback contracts are optional until those features are
   * deployed on the active CryLoNexus network. A missing optional
   * contract must not block balances, staking, gas, bridge, or nodes.
   */
  for (const name of OPTIONAL_NEXUS_CONTRACTS) {
    const address = sourceContracts[name];

    if (!address) {
      continue;
    }

    if (!ethers.isAddress(address)) {
      console.warn(
        `Ignoring invalid optional Nexus contract ${name}:`,
        address
      );
      continue;
    }

    const normalized = ethers.getAddress(address);

    if (normalized === ethers.ZeroAddress) {
      console.warn(
        `Ignoring zero optional Nexus contract ${name}.`
      );
      continue;
    }

    contracts[name] = normalized;
  }

  const provider = new ethers.JsonRpcProvider(rpc);
  const network = await provider.getNetwork();

  if (Number(network.chainId) !== chainId) {
    throw new Error(
      `CryLoNexus chain mismatch: Foundation reports ${chainId}, RPC reports ${network.chainId}.`
    );
  }

  const genesis = await provider.getBlock(0);
  if (!genesis || genesis.hash.toLowerCase() !== NEXUS_PROFILE.genesisHash.toLowerCase()) {
    throw new Error('Nexus genesis mismatch: refusing to connect this wallet');
  }
  // Verify the EXISTING on-chain bridge lock, not merely the API manifest.
  // An empty separate V3 token or newly published bridge must never replace
  // the canonical 11-decimal wrapped asset displayed by Electron.
  const canonicalToken = new ethers.Contract(contracts.wCryLo,[
    'function bridgeManager() view returns(address)',
    'function bridgeManagerLocked() view returns(bool)',
    'function decimals() view returns(uint8)',
    'function totalSupply() view returns(uint256)'
  ],provider);
  const canonicalManager = new ethers.Contract(contracts.BridgeManager,[
    'function wCryLo() view returns(address)',
    'function bridgeLedger() view returns(address)',
    'function bridgeReserveVault() view returns(address)'
  ],provider);
  const canonicalReserve = new ethers.Contract(contracts.BridgeReserveVault,[
    'function totalReserved() view returns(uint256)'
  ],provider);
  const [realManager,isLocked,precision,wrappedSupply,
    managerToken,managerLedger,managerReserve,reserved] = await Promise.all([
      canonicalToken.bridgeManager(),canonicalToken.bridgeManagerLocked(),
      canonicalToken.decimals(),canonicalToken.totalSupply(),
      canonicalManager.wCryLo(),canonicalManager.bridgeLedger(),
      canonicalManager.bridgeReserveVault(),canonicalReserve.totalReserved()
    ]);
  if (!isLocked || Number(precision)!==11 ||
      ethers.getAddress(realManager)!==contracts.BridgeManager ||
      ethers.getAddress(managerToken)!==contracts.wCryLo ||
      ethers.getAddress(managerLedger)!==contracts.BridgeLedger ||
      ethers.getAddress(managerReserve)!==contracts.BridgeReserveVault ||
      wrappedSupply!==reserved) {
    throw new Error('Nexus canonical wCryLo bridge backing and authority mismatch');
  }
  const runtime = Object.freeze({
    platform: data.platform,
    configVersion: data.configVersion,
    environment: data.environment,
    networkName: data.networkName,
    version: data.version,
    bridgePrivacyVersion: data.bridgePrivacyVersion,
    cryloL1Network: data.cryloL1Network,
    chainId,
    chainIdHex: data.chainIdHex,
    blockchainId: data.blockchainId,
    rpc,
    nativeToken: Object.freeze({ ...(data.nativeToken || {}) }),
    features: Object.freeze({ ...(data.features || {}) }),
    contracts: Object.freeze(contracts),
    provider,
    generatedAt: data.generatedAt
  });

  return runtime;
}

function clearNexusRuntimeConfig() {
  nexusRuntimeGeneration++;
  nexusRuntimeCache = null;
  nexusRuntimeLoadedAt = 0;
}

secureIpcHandle('nexus-runtime-status', async () => {
  try {
    const runtime = await getNexusRuntimeConfig(true);
    const latestBlock = await runtime.provider.getBlockNumber();

    return {
      ok: true,
      platform: runtime.platform,
      environment: runtime.environment,
      networkName: runtime.networkName,
      version: runtime.version,
      chainId: runtime.chainId,
      chainIdHex: runtime.chainIdHex,
      blockchainId: runtime.blockchainId,
      rpc: runtime.rpc,
      latestBlock,
      contractCount: Object.keys(runtime.contracts).length,
      contracts: runtime.contracts,
      features: runtime.features,
      generatedAt: runtime.generatedAt
    };
  } catch (e) {
    clearNexusRuntimeConfig();

    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});

// Detect OS
const IS_WIN   = process.platform === 'win32';
const IS_MAC   = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';

// ─── Paths ───────────────────────────────────────────────────────────────────
function getResourcesPath() {
  // In packaged app: process.resourcesPath
  // In dev mode: __dirname/..  (electron/ folder)
  return app.isPackaged ? process.resourcesPath : path.join(__dirname);
}

function getBinPath(name) {
  const platform = IS_WIN ? 'win' : IS_MAC ? 'mac' : 'linux';
  const ext      = IS_WIN ? '.exe' : '';
  return path.join(getResourcesPath(), 'bin', platform, name + ext);
}

function getUserDataPath() {
  return path.join(app.getPath('userData'));
}

function getWalletDir() {
  const p = path.join(getUserDataPath(), WALLET_DIR_NAME);
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
  return p;
}

function getDataDir() {
  const p = path.join(getUserDataPath(), DATA_DIR_NAME);
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
  return p;
}

function getLogDir() {
  const p = path.join(getUserDataPath(), LOG_DIR_NAME);
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
  return p;
}

// ─── State ───────────────────────────────────────────────────────────────────
let mainWindow  = null;
let daemonProc  = null;
let walletProc  = null;
let minerProc   = null;
let minerStats  = { hashrate: 0, sharesAccepted: 0, sharesRejected: 0, running: false };
let shuttingDown = false;

// ─── Logging ─────────────────────────────────────────────────────────────────
function makeLogger(name) {
  const logFile = path.join(getLogDir(), `${name}.log`);
  // Rotate: keep only last 2MB
  try {
    const st = fs.statSync(logFile);
    if (st.size > 2 * 1024 * 1024) fs.unlinkSync(logFile);
  } catch (_) {}
  const stream = fs.createWriteStream(logFile, { flags: 'a' });
  return {
    write: (data) => {
      const line = `[${new Date().toISOString()}] ${data}`;
      stream.write(line);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('log', { source: name, line: line.trim() });
      }
    }
  };
}

// ─── RPC helpers ─────────────────────────────────────────────────────────────
const { exactNativeTransferParams } = require('./security/exact-native-transfer');
const { executeBoundedBridge, inboundJournal, exactNativeResponse, validIntent } = require('./security/bridge-bounded-transfer');
const { executeBounded, journal: paymentJournal } = require('./security/bounded-wallet-operation');

function rpcCall(port, method, params = {}, timeoutMs = 10000, exactIntegers = false) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: '0',
      method,
      params: method === 'transfer_split'
        ? exactNativeTransferParams(params)
        : params
    });
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/json_rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed = exactIntegers ? exactNativeResponse(data) : JSON.parse(data);
            if (parsed.error) reject(new Error(parsed.error.message));
            else resolve(parsed.result);
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function daemonHttp(path, bodyObj = {}, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(bodyObj);

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: DAEMON_RPC_PORT,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error('timeout'));
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function daemonRpc(method, params = {}) {
  return rpcCall(DAEMON_RPC_PORT, method, params);
}

function walletRpc(method, params = {}, timeoutMs = 10000, exactIntegers = false) {
  return rpcCall(WALLET_RPC_PORT, method, params, timeoutMs, exactIntegers);
}

// Poll until port responds or timeout
function waitForRpc(port, maxMs = 120000) {
  // daemon uses get_info, wallet-rpc uses get_languages
  const method = (port === DAEMON_RPC_PORT) ? 'get_info' : 'get_languages';
  return new Promise((resolve, reject) => {
    const start    = Date.now();
    const interval = 1000;
    function attempt() {
      if (shuttingDown) return reject(new Error('shutting down'));
      rpcCall(port, method)
        .then(() => resolve())
        .catch(() => {
          if (Date.now() - start > maxMs) {
            reject(new Error(`RPC on port ${port} did not start within ${maxMs / 1000}s`));
          } else {
            setTimeout(attempt, interval);
          }
        });
    }
    attempt();
  });
}

// ─── Process management ──────────────────────────────────────────────────────
function spawnDaemon() {
  const logger = makeLogger('daemon');

  logger.write(
    `Using existing CryLo daemon on 127.0.0.1:${DAEMON_RPC_PORT}\n`
  );

  return {
    exitCode: null,
    once: () => {},
    kill: () => {}
  };
}

function spawnWalletRpc() {
  const bin = getBinPath('CryLo-wallet-rpc');
  if (!fs.existsSync(bin)) {
    sendStatus('error', `Wallet-RPC binary not found: ${bin}`);
    return null;
  }
  const logger = makeLogger('wallet-rpc');
  const args = [
    '--testnet',
    `--rpc-bind-port=${WALLET_RPC_PORT}`,
    `--daemon-address=127.0.0.1:${DAEMON_RPC_PORT}`,
    `--wallet-dir=${getWalletDir()}`,
    '--disable-rpc-login',
    '--log-level=1'
  ];
  logger.write(`Spawning wallet-rpc: ${bin} ${args.join(' ')}\n`);
  const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => logger.write(d.toString()));
  proc.stderr.on('data', (d) => logger.write(d.toString()));
  proc.on('exit', (code) => {
    logger.write(`Wallet-RPC exited with code ${code}\n`);
    if (!shuttingDown && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('wallet-rpc-exit', code);
    }
  });
  return proc;
}

function killProc(proc, name) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) return resolve();
    proc.once('exit', resolve);
    proc.kill('SIGTERM');
    // Force kill after 5s
    setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_) {}
      resolve();
    }, 5000);
  });
}

function sendStatus(state, message) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('startup-status', { state, message });
  }
}

// ─── Startup sequence ─────────────────────────────────────────────────────────
async function startBackend() {
  try {
    sendStatus('starting', 'Starting CryLo daemon...');
    daemonProc = spawnDaemon();
    if (!daemonProc) return;

    sendStatus('starting', 'Waiting for daemon RPC...');
    await waitForRpc(DAEMON_RPC_PORT, 180000);

    sendStatus('starting', 'Daemon ready. Starting wallet RPC...');
    walletProc = spawnWalletRpc();
    if (!walletProc) return;

    sendStatus('starting', 'Waiting for wallet RPC...');
    await waitForRpc(WALLET_RPC_PORT, 60000);

    sendStatus('ready', 'All services ready.');
  } catch (err) {
    sendStatus('error', `Startup failed: ${err.message}`);
  }
}

// ─── IPC handlers ─────────────────────────────────────────────────────────────
// Daemon RPC
secureIpcHandle('daemon-rpc', async (_, method, params) => {
  try { return { ok: true,  result: await daemonRpc(method, params) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

// Serialize approved native payment, consolidation and bridge plans against wallet mutation RPCs.
let bridgeDepositActive = false;
let boundedWalletActive = false;
let walletMutationsInFlight = 0;
const bridgeReadMethods = new Set([
  'get_address', 'get_balance', 'get_height', 'get_transfers', 'get_transfer_by_txid',
  'incoming_transfers', 'get_accounts', 'get_version', 'get_languages', 'validate_address'
]);
secureIpcHandle('wallet-rpc', async (_, method, params, timeoutMs) => {
  const mutation = !bridgeReadMethods.has(method);
  if (['transfer', 'transfer_split', 'sweep_all', 'relay_tx', 'sweep_single', 'sweep_dust', 'submit_transfer'].includes(method))
    return { ok: false, error: 'Use the approved CryLo payment or bridge flow.' };
  if ((bridgeDepositActive || boundedWalletActive) && mutation)
    return { ok: false, error: 'A CryLo wallet operation is active. Wait for its result.' };
  if (mutation) walletMutationsInFlight++;
  try { return { ok: true, result: await walletRpc(method, params, timeoutMs || 10000) }; }
  catch (e) { return { ok: false, error: e.message }; }
  finally { if (mutation) walletMutationsInFlight--; }
});

secureIpcHandle('bounded-wallet-operation', async (_, request) => {
  if (bridgeRequestActive || bridgeDepositActive || boundedWalletActive || walletMutationsInFlight || shuttingDown)
    return { ok: false, error: 'Wallet busy; no new payment was submitted.' };
  boundedWalletActive = true;
  try {
    const pendingBridge = inboundJournal(getUserDataPath()).read();
    if (pendingBridge && pendingBridge.sourceAddress === request?.sourceAddress)
      return { ok: false, error: 'A prior bridge remains unresolved. No new payment was submitted.' };
    return await executeBounded({
      request,
      rpc: (method, params, timeout) => {
        if (shuttingDown) throw new Error('Wallet is shutting down');
        return walletRpc(method, params, timeout, true);
      },
      network: () => daemonRpc('get_info'),
      getJournal: address => paymentJournal(path.join(getUserDataPath(), 'bounded-payment-pending'), address),
      confirm: async opts => {
        if (!mainWindow || mainWindow.isDestroyed() || shuttingDown) return false;
        const result = await dialog.showMessageBox(mainWindow, {
          type: 'question', buttons: ['Submit transactions', 'Cancel'],
          defaultId: 1, cancelId: 1, noLink: true, title: opts.title, message: opts.message
        });
        return result.response === 0 && !shuttingDown;
      }
    });
  } catch (_) {
    return { ok: false, error: 'Pending wallet operation could not be verified. No new payment was submitted.' };
  } finally { boundedWalletActive = false; }
});

// List wallet files in wallet dir
secureIpcHandle('list-wallets', async () => {
  try {
    const dir = getWalletDir();
    const files = fs.readdirSync(dir);

    const wallets = files
      .filter(f => {
        const fullPath = path.join(dir, f);
        const keysPath = path.join(dir, `${f}.keys`);

        return (
          fs.existsSync(keysPath) &&
          fs.statSync(fullPath).isFile() &&
          !f.endsWith('.keys') &&
          !f.endsWith('.address.txt') &&
          !f.endsWith('.lock')
        );
      })
      .sort();

    return { ok: true, wallets };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Create/load Nexus wallet bound to opened CryLo wallet address
function safeNexusFileName(cryloAddress) {
  return String(cryloAddress || '').replace(/[^a-zA-Z0-9]/g, '_');
}


async function readOnboardingResponse(response, operation) {
  if (!response.ok) {
    throw new Error(operation + ' unavailable (HTTP ' + response.status + ')');
  }
  let data;
  try { data = await response.json(); }
  catch (_) { throw new Error(operation + ' returned invalid JSON'); }
  if (!data || data.ok !== true) {
    throw new Error(operation + ' was not accepted');
  }
  return data;
}

async function performBoundNexusWalletRegistration(wallet) {
  if (!wallet || !wallet.address || !wallet.privateKey) {
    throw new Error(
      'A bound Nexus wallet is required for onboarding'
    );
  }

  const challengeResponse = await fetch(
    `${bridgeApiEndpoint()}/nexus/onboarding-challenge`,
    {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        nexusAddress: wallet.address
      })
    }
  );

  const challenge = await readOnboardingResponse(challengeResponse, 'Nexus onboarding challenge');

  const signature =
    await wallet.signMessage(challenge.message);

  const registerResponse = await fetch(
    `${bridgeApiEndpoint()}/nexus/register-bound-wallet`,
    {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        nexusAddress: wallet.address,
        signature
      })
    }
  );

  const registration = await readOnboardingResponse(registerResponse, 'Nexus wallet registration');

  return registration;
}

/*
 * Only one Foundation onboarding request may run at a time for a
 * particular bound Nexus wallet.
 *
 * This prevents two Electron lifecycle paths from requesting separate
 * challenges for the same address and invalidating one another.
 */
const nexusOnboardingRequests = new Map();

async function registerBoundNexusWallet(wallet) {
  if (!wallet || !wallet.address) {
    return performBoundNexusWalletRegistration(wallet);
  }

  const addressKey =
    ethers.getAddress(wallet.address).toLowerCase();

  const existingRequest =
    nexusOnboardingRequests.get(addressKey);

  if (existingRequest) {
    return existingRequest;
  }

  const request =
    performBoundNexusWalletRegistration(wallet)
      .finally(() => {
        if (
          nexusOnboardingRequests.get(addressKey) === request
        ) {
          nexusOnboardingRequests.delete(addressKey);
        }
      });

  nexusOnboardingRequests.set(addressKey, request);

  return request;
}


secureIpcHandle('nexus-wallet-create', async (_, walletName, cryloAddress) => {
  try {
    if (!walletName || !cryloAddress) {
      throw new Error('Open a CryLo wallet before creating a Nexus wallet');
    }

    const file = path.join(getWalletDir(), `${safeNexusFileName(walletName)}.nexus.json`);

    if (fs.existsSync(file)) {
      const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (existing.cryloAddress !== cryloAddress || !existing.nexusAddress || !existing.privateKey) {
        throw new Error('Existing Nexus binding is incomplete or belongs to another CryLo wallet');
      }
      let registration = null;

      if (
        existing.nexusAddress &&
        existing.privateKey
      ) {
        const existingWallet =
          new ethers.Wallet(existing.privateKey);

        if (
          ethers.getAddress(existingWallet.address) !==
          ethers.getAddress(existing.nexusAddress)
        ) {
          throw new Error(
            'Stored Nexus private key does not match the bound address'
          );
        }

        registration =
          await registerBoundNexusWallet(existingWallet);
      }

      return {
        ok: true,
        alreadyExists: true,
        nexusAddress: existing.nexusAddress || '',
        gasRegistered: !!registration?.ok
      };
    }

    const wallet = ethers.Wallet.createRandom();

    fs.writeFileSync(file, JSON.stringify({
      walletName,
      cryloAddress,
      nexusAddress: wallet.address,
      privateKey: wallet.privateKey,
      createdAt: new Date().toISOString()
    }, null, 2), { mode: 0o600 });

    /*
     * Return the newly created address immediately.
     *
     * Registration and starter gas continue using the exact
     * same saved wallet and binding. No second Nexus wallet is
     * created and the CryLo-to-Nexus binding remains one-to-one.
     */
    registerBoundNexusWallet(wallet)
      .then(registration => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(
            'nexus-wallet-onboarding-result',
            {
              ok: true,
              nexusAddress: wallet.address,
              registration
            }
          );
        }
      })
      .catch(error => {
        console.error(
          'Nexus wallet onboarding failed:',
          error
        );

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(
            'nexus-wallet-onboarding-result',
            {
              ok: false,
              nexusAddress: wallet.address,
              error:
                error?.shortMessage ||
                error?.reason ||
                error?.message ||
                String(error)
            }
          );
        }
      });

    return {
      ok: true,
      alreadyExists: false,
      nexusAddress: wallet.address,
      onboardingPending: true,
      gasRegistered: false
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

secureIpcHandle('nexus-wallet-load', async (_, walletName, cryloAddress) => {
  try {
    if (!walletName || !cryloAddress) {
      return { ok: true, nexusAddress: '' };
    }

    const file = path.join(getWalletDir(), `${safeNexusFileName(walletName)}.nexus.json`);

    if (!fs.existsSync(file)) {
      return { ok: true, nexusAddress: '' };
    }

    const data = JSON.parse(fs.readFileSync(file, 'utf8'));

    if (data.cryloAddress !== cryloAddress) {
      return { ok: true, nexusAddress: '' };
    }

    if (!data.nexusAddress || !data.privateKey) {
      throw new Error(
        'Bound Nexus wallet file is incomplete'
      );
    }

    const existingWallet =
      new ethers.Wallet(data.privateKey);

    if (
      ethers.getAddress(existingWallet.address) !==
      ethers.getAddress(data.nexusAddress)
    ) {
      throw new Error(
        'Stored Nexus private key does not match the bound address'
      );
    }

    // Loading an existing permanent binding is strictly read-only.
    // Registration is initiated by explicit wallet creation, never by refresh.
    return {
      ok: true,
      nexusAddress: data.nexusAddress,
      onboardingPending: false
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

function loadBoundNexusWallet(walletName, cryloAddress) {
  if (!walletName || !cryloAddress) {
    throw new Error('Open a CryLo wallet first');
  }

  const file = path.join(
    getWalletDir(),
    `${safeNexusFileName(walletName)}.nexus.json`
  );

  if (!fs.existsSync(file)) {
    throw new Error('Create a Nexus wallet for this CryLo wallet first');
  }

  const data = JSON.parse(fs.readFileSync(file, 'utf8'));

  if (data.cryloAddress !== cryloAddress) {
    throw new Error('Invalid Nexus wallet binding');
  }

  if (!data.privateKey) {
    throw new Error('Missing Nexus private key');
  }

  return new ethers.Wallet(data.privateKey);
}


// Open log directory
secureIpcHandle('open-log-dir', async () => {
  shell.openPath(getLogDir());
});

// Open wallet data directory
secureIpcHandle('open-data-dir', async () => {
  shell.openPath(getUserDataPath());
});

// Get app version
secureIpcHandle('get-version', async () => {
  return app.getVersion();
});

// Confirm dialog
secureIpcHandle('confirm-dialog', async (_, opts) => {
  const result = await dialog.showMessageBox(mainWindow, {
    type: opts.type || 'question',
    buttons: opts.buttons || ['OK', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    title: opts.title || '',
    message: opts.message || ''
  });
  return result.response === 0;
});


// ─── Miner ───────────────────────────────────────────────────────────────────

// Miner IPC — CryLo daemon mining
secureIpcHandle('miner-get-info', async () => {
  return {
    ok: true,
    cpuCount: os.cpus().length,
    totalMemMB: Math.floor(os.totalmem() / 1024 / 1024)
  };
});

async function stopDaemonMining() {
  try {
    await daemonHttp('/stop_mining', {});
    console.log('CryLo daemon mining stopped.');
  } catch (error) {
    /*
     * Safe to ignore when mining is already stopped or the
     * daemon is unavailable during shutdown.
     */
    console.log(
      'Daemon mining stop completed with no active miner:',
      error?.message || String(error)
    );
  }
}

let backendShutdownPromise = null;

async function shutdownBackendsSafely() {
  if (backendShutdownPromise) {
    return backendShutdownPromise;
  }

  backendShutdownPromise = (async () => {
    shuttingDown = true;

    // Required shutdown order:
    // 1. Stop daemon mining.
    // 2. Stop wallet-rpc.
    // 3. Stop an optional miner process.
    // 4. Stop the daemon.
    await stopDaemonMining();
    await killProc(walletProc, 'wallet-rpc');
    await killProc(minerProc, 'miner');
    await killProc(daemonProc, 'daemon');
  })();

  return backendShutdownPromise;
}


secureIpcHandle('miner-start', async (_, opts) => {
  try {
    const result = await daemonHttp('/start_mining', {
      miner_address: opts.walletAddress,
      threads_count: opts.threads || 2,
      do_background_mining: false,
      ignore_battery: true
    });

    return { ok: true, result };
  } catch(e) {
    return { ok: false, error: e.message };
  }
});

secureIpcHandle('miner-stop', async () => {
  try {
    await stopDaemonMining();
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e.message
    };
  }
});

secureIpcHandle('miner-get-status', async () => {
  try {
    const result = await daemonHttp('/mining_status', {});

    return {
      ok: true,
      running: !!result.active,
      hashrate: result.speed || 0,
      threads: result.threads_count || 0,
      blockReward: result.block_reward || 0
    };
  } catch(e) {
    return { ok: false, error: e.message };
  }
});

// ─── CryLo Nexus ──────────────────────────────────────────────────────────────
secureIpcHandle('nexus-scan-nfts', async (_, linkedAddress) => {
  try {
    const normalizedLinked = String(linkedAddress || '').toLowerCase();

    if (!ethers.isAddress(normalizedLinked)) {
      return { ok: false, error: 'Invalid linked Nexus address' };
    }

    const runtime = await getNexusRuntimeConfig();

    const tokenArtifact = require('./src/abis/WrappedCryLo.json');
    const nftArtifact = require('./src/abis/CryLoInteractiveNFT.json');
    const vaultArtifact = require('./src/abis/CryLoBuybackVault.json');

    const token = new ethers.Contract(
      runtime.contracts.wCryLo,
      tokenArtifact.abi,
      runtime.provider
    );

    const nft = new ethers.Contract(
      runtime.contracts.CryLoInteractiveNFT,
      nftArtifact.abi,
      runtime.provider
    );

    const vault = new ethers.Contract(
      runtime.contracts.CryLoBuybackVault,
      vaultArtifact.abi,
      runtime.provider
    );

    const nextTokenId = Number(await nft.nextTokenId());
    const vaultBalance = await token.balanceOf(
      runtime.contracts.CryLoBuybackVault
    );

    const owned = [];

    for (let tokenId = 0; tokenId < nextTokenId; tokenId++) {
      let owner;
      try {
        owner = await nft.ownerOf(tokenId);
      } catch (error) {
        // Only a contract rejection can mean a burned or nonexistent token.
        if (isNexusRateLimit(error) || error.code !== 'CALL_EXCEPTION') throw error;
        continue;
      }
      if (owner.toLowerCase() !== normalizedLinked) continue;
      const code = await nft.getMintCode(tokenId);
      const codeHash = ethers.keccak256(ethers.toUtf8Bytes(code));
      const poolData = await vault.codePools(codeHash);

      owned.push({
        tokenId,
        owner,
        code,
        eligible: !!poolData[0],
        codePool: formatWcryloUnits(poolData[1]),
        redeemed: poolData[2].toString()
      });
    }

    return {
      ok: true,
      linkedAddress,
      nextTokenId,
      vaultBalance: formatWcryloUnits(vaultBalance),
      nfts: owned
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

secureIpcHandle('nexus-buyback-nft', async (_, tokenId, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const nftArtifact = require('./src/abis/CryLoInteractiveNFT.json');
    const vaultArtifact = require('./src/abis/CryLoBuybackVault.json');

    const nft = new ethers.Contract(
      runtime.contracts.CryLoInteractiveNFT,
      nftArtifact.abi,
      wallet
    );

    const vault = new ethers.Contract(
      runtime.contracts.CryLoBuybackVault,
      vaultArtifact.abi,
      wallet
    );

    const id = Number(tokenId);
    const owner = await nft.ownerOf(id);

    if (owner.toLowerCase() !== wallet.address.toLowerCase()) {
      return { ok: false, error: 'Linked wallet does not own this NFT.' };
    }

    let nonce = await provider.getTransactionCount(wallet.address, 'pending');

    let tx = await nft.approve(
      runtime.contracts.CryLoBuybackVault,
      id,
      { nonce }
    );
    await tx.wait();
    nonce++;

    tx = await vault.buyBack(id, { nonce });
    const receipt = await tx.wait();

    const newOwner = await nft.ownerOf(id);

    if (
      newOwner.toLowerCase() !==
      runtime.contracts.CryLoBuybackVault.toLowerCase()
    ) {
      return {
        ok: false,
        error: `Buyback transaction completed, but NFT #${id} is still owned by ${newOwner}`,
        txHash: tx.hash
      };
    }

    return {
      ok: true,
      tokenId: id,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
      newOwner
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});

secureIpcHandle('nexus-burn-nft', async (_, tokenId, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const nftArtifact = require('./src/abis/CryLoInteractiveNFT.json');

    const nft = new ethers.Contract(
      runtime.contracts.CryLoInteractiveNFT,
      nftArtifact.abi,
      wallet
    );

    const id = Number(tokenId);
    const owner = await nft.ownerOf(id);

    if (owner.toLowerCase() !== wallet.address.toLowerCase()) {
      return { ok: false, error: 'Linked wallet does not own this NFT.' };
    }

    const nonce = await provider.getTransactionCount(wallet.address, 'pending');
    const tx = await nft.burn(id, { nonce });
    const receipt = await tx.wait();

    try {
      await nft.ownerOf(id);

      return {
        ok: false,
        error: `Burn transaction completed, but NFT #${id} still exists.`,
        txHash: tx.hash
      };
    } catch (_) {
      return {
        ok: true,
        tokenId: id,
        txHash: tx.hash,
        blockNumber: receipt.blockNumber
      };
    }
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});


secureIpcHandle('nexus-burn-for-crylo', async (_, amountText, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;
    const wallet = loadBoundNexusWallet(walletName, cryloAddress).connect(provider);
    if (typeof cryloAddress !== 'string' ||
        cryloAddress.length < 50 || cryloAddress.length > 128) {
      throw new Error('A valid private CryLo destination is required');
    }
    const amount = parseWcryloUnits(amountText);
    if (amount <= 0n) throw new Error('Invalid reverse bridge amount');

    const burnId = ethers.hexlify(ethers.randomBytes(32));
    const salt = ethers.hexlify(ethers.randomBytes(32));
    const fields = { chainId: runtime.chainId,
      bridgeManager: runtime.contracts.BridgeManager, burnId,
      nexusAddress: wallet.address, amountAtomic: amount.toString(),
      cryloAddress, salt };
    const commitment = privateReleaseCommitment(fields);
    const signature = await wallet.signMessage(ethers.getBytes(commitment));

    // Store the owner-signed private payout intent before any public burn.
    const response = await fetch(`${bridgeApiEndpoint()}/bridge/outbound-intent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        burnId, nexusAddress: wallet.address,
        amountAtomic: amount.toString(), cryloAddress, salt, signature
      })
    });
    // The custody perimeter deliberately blocks outbound intents until protected payouts are ready.
    // Treat denial as unavailable, never as permission to burn or as a malformed success.
    if (response.status === 403 || response.status === 503) {
      throw new Error('Outbound bridge temporarily unavailable. No burn submitted.');
    }
    const raw = await response.text();
    let privateIntent;
    try { privateIntent = JSON.parse(raw); }
    catch (_) { throw new Error('Private bridge service returned invalid JSON; no burn submitted'); }
    if (!response.ok || !privateIntent?.ok ||
        privateIntent.burnId?.toLowerCase() !== burnId.toLowerCase() ||
        privateIntent.destinationCommitment?.toLowerCase() !== commitment.toLowerCase()) {
      throw new Error('Private payout intent could not be verified; no burn submitted');
    }

    const bridgeArtifact = require('./src/abis/BridgeManagerCanonical5546.json');
    const bridge = new ethers.Contract(
      runtime.contracts.BridgeManager, bridgeArtifact.abi, wallet
    );
    const nonce = await provider.getTransactionCount(wallet.address, 'pending');
    const tx = await bridge.burnForCryLo(burnId, commitment, amount, { nonce });
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error('Nexus burn was not confirmed');
    return { ok: true, txHash: tx.hash, blockNumber: receipt.blockNumber, burnId };
  } catch (e) {
    return { ok: false, error: e.shortMessage || e.reason || e.message };
  }
});

let issuedBridgeIntent = null;
let bridgeRequestActive = false;
secureIpcHandle('bridge-request', async (_, payload) => {
  if (bridgeRequestActive || bridgeDepositActive || boundedWalletActive || shuttingDown)
    return { ok: false, error: 'A bridge request is already active.' };
  bridgeRequestActive = true;
  try {
    const previous = inboundJournal(getUserDataPath()).read();
    if (previous) {
      const active = await walletRpc('get_address', { account_index: 0 });
      const ownsPending = active?.address === previous.sourceAddress &&
        payload?.cryloAddress === previous.sourceAddress;
      return { ok: false, ...(ownsPending ? { pending: previous } : {}),
        error: 'A previous bridge is awaiting verified minting. No new request created.' };
    }
    if (typeof payload?.cryloAddress === 'string' && payload.cryloAddress.length <= 256 &&
        paymentJournal(path.join(getUserDataPath(), 'bounded-payment-pending'), payload.cryloAddress).read())
      return { ok: false, error: 'A prior native payment remains unresolved. Review payment history before bridging.' };
    issuedBridgeIntent = null;
    await getNexusRuntimeConfig();
    const res = await fetch(`${bridgeApiEndpoint()}/bridge/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ...payload, sponsorNativeFees: true }),
      signal: AbortSignal.timeout(30000), redirect: 'error'
    });
    const raw = await res.text();
    let data;
    try { data = JSON.parse(raw); }
    catch (_) { throw new Error('Bridge request returned invalid JSON'); }
    if (!res.ok || !data?.paymentId || !data?.integratedAddress ||
        !data?.statusToken) {
      return { ok: false, error: data?.error || 'Incomplete private bridge request' };
    }
    // Never return the 256-bit status bearer capability to renderer localStorage.
    // If persistence fails, never expose this address for a native deposit.
    rememberBridgeStatusCapability(getUserDataPath(), data.paymentId, data.statusToken);
    const intent = { paymentId: data.paymentId, sourceAddress: payload?.cryloAddress,
      destination: data.integratedAddress, amountAtomic: payload?.amountAtomic };
    if (!validIntent(intent) || data.amountAtomic !== intent.amountAtomic)
      throw new Error('Private bridge request does not match the exact amount');
    const quote = data.nativeFeeSponsorship;
    if (!quote || quote.version !== 1 || quote.paymentId !== intent.paymentId ||
        quote.destination !== intent.destination || quote.amountAtomic !== intent.amountAtomic ||
        typeof quote.maxFeeAtomic !== 'string' || !/^[1-9][0-9]{0,19}$/.test(quote.maxFeeAtomic) ||
        BigInt(quote.maxFeeAtomic) > 18446744073709551615n)
      throw new Error('Native bridge fee sponsorship unavailable; no CryLo submitted');
    issuedBridgeIntent = Object.freeze({ ...intent, sponsorQuote: Object.freeze({ ...quote }) });
    const { statusToken, ...publicResult } = data;
    return { ok: true, ...publicResult };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    bridgeRequestActive = false;
  }
});

secureIpcHandle('bridge-deposit', async (_, paymentId) => {
  if (bridgeRequestActive || bridgeDepositActive || boundedWalletActive || walletMutationsInFlight || shuttingDown)
    return { ok: false, error: 'Wallet busy; no new deposit was submitted.' };
  const intent = issuedBridgeIntent;
  if (!intent || intent.paymentId !== paymentId)
    return { ok: false, error: 'No matching private bridge request; no transfer was submitted.' };
  bridgeDepositActive = true;
  issuedBridgeIntent = null;
  try {
    if (paymentJournal(path.join(getUserDataPath(), 'bounded-payment-pending'), intent.sourceAddress).read())
      return { ok: false, error: 'A prior native payment remains unresolved. No bridge transfer was submitted.' };
    return await executeBoundedBridge({
      intent,
      rpc: (method, params, timeout) => {
        if (shuttingDown) throw new Error('Wallet is shutting down');
        return walletRpc(method, params, timeout, true);
      },
      network: () => daemonRpc('get_info'),
      journal: inboundJournal(getUserDataPath()),
      sponsorship: {
        quote: intent.sponsorQuote,
        authorize: async authorization => {
          if (shuttingDown) throw Error('Wallet is shutting down');
          await getNexusRuntimeConfig();
          const token = bridgeStatusCapability(getUserDataPath(), intent.paymentId);
          const res = await fetch(`${bridgeApiEndpoint()}/bridge/request`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json',
              'X-Bridge-Status-Token': token },
            body: JSON.stringify({ operation: 'authorize-native-fee-sponsor-v1', ...authorization }),
            signal: AbortSignal.timeout(30000), redirect: 'error'
          });
          if (!res.ok) throw Error('Treasury sponsorship unavailable');
          return res.json();
        }
      },
      confirm: async opts => {
        if (!mainWindow || mainWindow.isDestroyed() || shuttingDown) return false;
        const result = await dialog.showMessageBox(mainWindow, {
          type: 'question', buttons: ['Submit bridge deposit', 'Cancel'],
          defaultId: 1, cancelId: 1, noLink: true, title: opts.title, message: opts.message
        });
        return result.response === 0 && !shuttingDown;
      }
    });
  } catch (_) {
    return { ok: false, error: 'Pending wallet operation could not be verified. No new bridge transfer was submitted.' };
  } finally { bridgeDepositActive = false; }
});

secureIpcHandle('bridge-status', async (_, paymentId) => {
  try {
    await getNexusRuntimeConfig();
    const token = bridgeStatusCapability(getUserDataPath(), paymentId);
    const res = await fetch(`${bridgeApiEndpoint()}/bridge/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        'X-Bridge-Status-Token': token },
      body: JSON.stringify({ paymentId })
    });
    const data = await res.json();
    if (!res.ok || !data?.ok) {
      return { ok: false, error: data?.error || `Bridge status HTTP ${res.status}` };
    }
    // The authenticated private status proves that this exact full intent minted.
    if (data.status === 'minted') inboundJournal(getUserDataPath()).clearMinted(paymentId);
    return { ok: true, status: data.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

secureIpcHandle('bridge-release-status', async (_, nexusTxHash) => {
  try {
    await getNexusRuntimeConfig();
    const res = await fetch(`${bridgeApiEndpoint()}/bridge/release-status/${encodeURIComponent(nexusTxHash)}`);
    const data = await res.json();
    if (!res.ok || !data?.ok) {
      return { ok: false, error: data?.error || `Release status HTTP ${res.status}` };
    }
    return { ok: true, status: data.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

secureIpcHandle('nexus-wcrylo-balance', async (_, linkedAddress) => {
  try {
    if (!ethers.isAddress(linkedAddress)) {
      return { ok: false, error: 'Invalid Nexus address' };
    }

    const runtime = await getNexusRuntimeConfig();
    const tokenArtifact = require('./src/abis/WrappedCryLo.json');

    const token = new ethers.Contract(
      runtime.contracts.wCryLo,
      tokenArtifact.abi,
      runtime.provider
    );

    const balance = await token.balanceOf(linkedAddress);

    return {
      ok: true,
      balance: formatWcryloUnits(balance)
    };
  } catch (e) {
    console.error('[nexus-wcrylo-balance] failed', {
      message: e?.message,
      shortMessage: e?.shortMessage,
      reason: e?.reason,
      code: e?.code
    });

    return {
      ok: false,
      error: e?.shortMessage || e?.reason || e?.message || String(e)
    };
  }
});

secureIpcHandle('nexus-staked-balance', async (_, linkedAddress) => {
  try {
    if (!ethers.isAddress(linkedAddress)) {
      return { ok: false, error: 'Invalid Nexus address' };
    }

    const runtime = await getNexusRuntimeConfig();
    const stakingArtifact = require('./src/abis/CryLoStaking.json');

    const staking = new ethers.Contract(
      runtime.contracts.Staking,
      stakingArtifact.abi,
      runtime.provider
    );

    const balance = await staking.stakedBalance(linkedAddress);

    return {
      ok: true,
      balance: formatWcryloUnits(balance)
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

secureIpcHandle('nexus-pending-rewards', async (_, linkedAddress) => {
  try {
    if (!ethers.isAddress(linkedAddress)) {
      return { ok: false, error: 'Invalid Nexus address' };
    }

    const runtime = await getNexusRuntimeConfig();
    const vaultArtifact = require('./src/abis/RewardVault.json');

    const vault = new ethers.Contract(
      runtime.contracts.RewardVault,
      vaultArtifact.abi,
      runtime.provider
    );

    const rewards = await vault.pendingRewards(linkedAddress);

    return {
      ok: true,
      rewards: formatWcryloUnits(rewards)
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

secureIpcHandle('nexus-claim-rewards', async (_, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(runtime.provider);

    const vaultArtifact = require('./src/abis/RewardVault.json');

    const vault = new ethers.Contract(
      runtime.contracts.RewardVault,
      vaultArtifact.abi,
      wallet
    );

    const tx = await vault.claim();
    const receipt = await tx.wait();

    return {
      ok: true,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});

secureIpcHandle('nexus-stake-wcrylo', async (_, amountText, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const tokenArtifact = require('./src/abis/WrappedCryLo.json');
    const stakingArtifact = require('./src/abis/CryLoStaking.json');

    const token = new ethers.Contract(
      runtime.contracts.wCryLo,
      tokenArtifact.abi,
      wallet
    );

    const staking = new ethers.Contract(
      runtime.contracts.Staking,
      stakingArtifact.abi,
      wallet
    );

    const amount = parseWcryloUnits(amountText);
    let nonce = await provider.getTransactionCount(wallet.address, 'pending');

    let tx = await token.approve(
      runtime.contracts.Staking,
      amount,
      { nonce }
    );
    await tx.wait();
    nonce++;

    tx = await staking.stake(amount, { nonce });
    const receipt = await tx.wait();

    return {
      ok: true,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});

secureIpcHandle('nexus-unstake-wcrylo', async (_, amountText, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const stakingArtifact = require('./src/abis/CryLoStaking.json');

    const staking = new ethers.Contract(
      runtime.contracts.Staking,
      stakingArtifact.abi,
      wallet
    );

    const amount = parseWcryloUnits(amountText);
    const nonce = await provider.getTransactionCount(wallet.address, 'pending');

    const tx = await staking.unstake(amount, { nonce });
    const receipt = await tx.wait();

    return {
      ok: true,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});

secureIpcHandle('nexus-node-status', async (_, linkedAddress) => {
  try {
    if (!ethers.isAddress(linkedAddress)) {
      return { ok: false, error: 'Invalid Nexus address' };
    }

    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const nodeArtifact =
      require('./src/abis/CryLoNodeStaking.json');

    const rewardVaultArtifact =
      require('./src/abis/RewardVault.json');

    const node = new ethers.Contract(
      runtime.contracts.NodeStaking,
      nodeArtifact.abi,
      provider
    );

    const rewardVault = new ethers.Contract(
      runtime.contracts.RewardVault,
      rewardVaultArtifact.abi,
      provider
    );

    const [
      registered,
      tier,
      stake,
      pending,
      operatorStake,
      validatorStake
    ] = await Promise.all([
      node.isNodeWallet(linkedAddress),
      node.nodeTier(linkedAddress),
      node.nodeStake(linkedAddress),
      rewardVault.pendingRewards(linkedAddress),
      node.operatorStakeRequirement(),
      node.validatorStakeRequirement()
    ]);

    return {
      ok: true,
      registered: !!registered,
      tier: tier.toString(),
      stake: formatWcryloUnits(stake),
      pending: formatWcryloUnits(pending),
      operatorStake: formatWcryloUnits(operatorStake),
      validatorStake: formatWcryloUnits(validatorStake)
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});


const CRYLO_MANAGED_NODE_VERSION = '24.21.0';
const CRYLO_MANAGED_NODE_SHA256 =
  'ba4e6d110e8c1592a1ecd390f6b05f3da124b13871a5be62b341a07a853c6c32';

function trustedWindowsPowerShellPath() {
  const windowsRoot =
    process.env.SystemRoot ||
    process.env.WINDIR ||
    'C:\\Windows';

  return path.join(
    windowsRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
}

function secureWindowsOperatorPathSync(
  targetPath,
  isDirectory
) {
  if (!IS_WIN) {
    return;
  }

  const script = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:CRYLO_ACL_TARGET
$isDirectory = $env:CRYLO_ACL_DIRECTORY -eq '1'

if ([string]::IsNullOrWhiteSpace($target)) {
  throw 'CryLo ACL target is missing.'
}

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$userSid = $identity.User
$systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$administratorsSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
$allow = [System.Security.AccessControl.AccessControlType]::Allow
$fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl

if ($isDirectory) {
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  $propagation = [System.Security.AccessControl.PropagationFlags]::None
} else {
  $acl = New-Object System.Security.AccessControl.FileSecurity
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
  $propagation = [System.Security.AccessControl.PropagationFlags]::None
}

$acl.SetOwner($userSid)
$acl.SetAccessRuleProtection($true, $false)

foreach ($sid in @($userSid, $systemSid, $administratorsSid)) {
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, $fullControl, $inheritance, $propagation, $allow)
  [void]$acl.AddAccessRule($rule)
}

Set-Acl -LiteralPath $target -AclObject $acl

$verified = Get-Acl -LiteralPath $target
if (-not $verified.AreAccessRulesProtected) {
  throw 'CryLo private ACL inheritance remains enabled.'
}

$allowed = @($userSid.Value, $systemSid.Value, $administratorsSid.Value)
$rules = $verified.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
$seen = @{}

foreach ($rule in $rules) {
  $sid = $rule.IdentityReference.Value
  if ($allowed -notcontains $sid) { throw ('Unexpected ACL principal: ' + $sid) }
  if ($rule.IsInherited) { throw ('Inherited ACL entry detected: ' + $sid) }
  if ($rule.AccessControlType -ne $allow) { throw ('Non-Allow ACL entry detected: ' + $sid) }
  $granted = [int64]$rule.FileSystemRights
  $required = [int64][System.Security.AccessControl.FileSystemRights]::FullControl
  if (($granted -band $required) -ne $required) { throw ('Incomplete ACL rights for: ' + $sid) }
  $seen[$sid] = $true
}

foreach ($sid in $allowed) {
  if (-not $seen.ContainsKey($sid)) { throw ('Required ACL principal is missing: ' + $sid) }
}
`;

  const encodedScript =
    Buffer.from(
      script,
      'utf16le'
    ).toString('base64');

  const result = spawnSync(
    trustedWindowsPowerShellPath(),
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodedScript
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        CRYLO_ACL_TARGET:
          targetPath,
        CRYLO_ACL_DIRECTORY:
          isDirectory ? '1' : '0'
      }
    }
  );

  if (result.error) {
    throw new Error(
      `Unable to protect CryLo operator path: ${targetPath}`,
      { cause: result.error }
    );
  }

  if (result.status !== 0) {
    const detail = String(
      result.stderr ||
      result.stdout ||
      'Windows ACL protection failed.'
    ).trim();

    throw new Error(
      `Unable to protect CryLo operator path: ${targetPath}: ${detail}`
    );
  }
}
function saveOperatorConfig({
  operatorAddress,
  tier,
  rpcUrl,
  chainId,
  wrappedCryLoContract,
  nodeStakingContract,
  rewardManagerContract
}) {
  const dir = getOperatorBaseDirectory();

  fs.mkdirSync(dir, {
    recursive: true,
    mode: 0o700
  });

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      dir,
      true
    );
  }

  const file = path.join(dir, 'operator.json');

  const requireEvmAddress = (value, fieldName) => {
    if (
      typeof value !== 'string' ||
      !/^0x[0-9a-fA-F]{40}$/.test(value)
    ) {
      throw new Error(
        `Invalid operator configuration ${fieldName}`
      );
    }

    return value;
  };

  if (!['Operator', 'Validator'].includes(tier)) {
    throw new Error(
      `Invalid operator tier: ${tier}`
    );
  }

  if (Number(chainId) !== 5546) {
    throw new Error(
      `Invalid CryLoNexus chain ID: ${chainId}`
    );
  }

  const normalizedOperatorAddress =
    requireEvmAddress(
      operatorAddress,
      'operatorAddress'
    );

  const config = {
    schemaVersion: 1,
    protocolVersion: 1,
    network: 'CryLoNexus Testnet',
    chainId: 5546,
    operatorAddress: normalizedOperatorAddress,
    tier,
    rpcUrl,
    contracts: {
      wrappedCryLo: requireEvmAddress(
        wrappedCryLoContract,
        'contracts.wrappedCryLo'
      ),
      nodeStaking: requireEvmAddress(
        nodeStakingContract,
        'contracts.nodeStaking'
      ),
      rewardManager: requireEvmAddress(
        rewardManagerContract,
        'contracts.rewardManager'
      )
    },
    service: {
      serviceName:
        'crylo-nexus-operator.service',
      statusPath:
        path.join(
          dir,
          'status.json'
        ),
      dataDirectory:
        path.join(
          dir,
          'data'
        ),
      logDirectory:
        path.join(
          dir,
          'logs'
        )
    },
    nodeIdentity: {
      publicId:
        `operator-${normalizedOperatorAddress
          .slice(2)
          .toLowerCase()}`,
      pairingRequired: true
    },
    generatedAt: new Date().toISOString(),
    expiresAt: null
  };

  const temporaryFile =
    `${file}.${process.pid}.${Date.now()}.tmp`;

  fs.writeFileSync(
    temporaryFile,
    `${JSON.stringify(config, null, 2)}\n`,
    {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'w'
    }
  );

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      temporaryFile,
      false
    );
  } else {
    fs.chmodSync(temporaryFile, 0o600);
  }

  fs.renameSync(temporaryFile, file);

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      file,
      false
    );
  } else {
    fs.chmodSync(file, 0o600);
  }

  return config;
}

secureIpcHandle('nexus-register-operator', async (_, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const tokenArtifact =
      require('./src/abis/WrappedCryLo.json');

    const nodeArtifact =
      require('./src/abis/CryLoNodeStaking.json');

    const token = new ethers.Contract(
      runtime.contracts.wCryLo,
      tokenArtifact.abi,
      wallet
    );

    const node = new ethers.Contract(
      runtime.contracts.NodeStaking,
      nodeArtifact.abi,
      wallet
    );

    const amount = await node.operatorStakeRequirement();

    let nonce = await provider.getTransactionCount(
      wallet.address,
      'pending'
    );

    let tx = await token.approve(
      runtime.contracts.NodeStaking,
      amount,
      { nonce }
    );

    await tx.wait();
    nonce++;

    tx = await node.registerOperator({ nonce });
    const receipt = await tx.wait();

    const operatorConfig = saveOperatorConfig({
      operatorAddress: wallet.address,
      tier: 'Operator',
      rpcUrl: runtime.rpc,
      chainId: runtime.chainId,
      wrappedCryLoContract:
        runtime.contracts.wCryLo,
      nodeStakingContract:
        runtime.contracts.NodeStaking,
      rewardManagerContract:
        runtime.contracts.RewardManager
    });

    return {
      ok: true,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
      operatorConfig
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});

secureIpcHandle('nexus-register-validator', async (_, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const tokenArtifact =
      require('./src/abis/WrappedCryLo.json');

    const nodeArtifact =
      require('./src/abis/CryLoNodeStaking.json');

    const token = new ethers.Contract(
      runtime.contracts.wCryLo,
      tokenArtifact.abi,
      wallet
    );

    const node = new ethers.Contract(
      runtime.contracts.NodeStaking,
      nodeArtifact.abi,
      wallet
    );

    const amount = await node.validatorStakeRequirement();

    let nonce = await provider.getTransactionCount(
      wallet.address,
      'pending'
    );

    let tx = await token.approve(
      runtime.contracts.NodeStaking,
      amount,
      { nonce }
    );

    await tx.wait();
    nonce++;

    tx = await node.registerValidator({ nonce });
    const receipt = await tx.wait();

    const operatorConfig = saveOperatorConfig({
      operatorAddress: wallet.address,
      tier: 'Validator',
      rpcUrl: runtime.rpc,
      chainId: runtime.chainId,
      wrappedCryLoContract:
        runtime.contracts.wCryLo,
      nodeStakingContract:
        runtime.contracts.NodeStaking,
      rewardManagerContract:
        runtime.contracts.RewardManager
    });

    return {
      ok: true,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
      operatorConfig
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});

secureIpcHandle('nexus-unregister-node', async (_, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const nodeArtifact =
      require('./src/abis/CryLoNodeStaking.json');

    const node = new ethers.Contract(
      runtime.contracts.NodeStaking,
      nodeArtifact.abi,
      wallet
    );

    const nonce = await provider.getTransactionCount(
      wallet.address,
      'pending'
    );

    const tx = await node.unregisterNode({ nonce });
    const receipt = await tx.wait();

    return {
      ok: true,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});

secureIpcHandle('nexus-claim-node-rewards', async (_, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const rewardVaultArtifact =
      require('./src/abis/RewardVault.json');

    const rewardVault = new ethers.Contract(
      runtime.contracts.RewardVault,
      rewardVaultArtifact.abi,
      wallet
    );

    const pending =
      await rewardVault.pendingRewards(wallet.address);

    if (pending <= 0n) {
      return {
        ok: false,
        error:
          'No node rewards are currently available to claim.'
      };
    }

    const nonce = await provider.getTransactionCount(
      wallet.address,
      'pending'
    );

    const tx = await rewardVault.claim({ nonce });
    const receipt = await tx.wait();

    return {
      ok: true,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
      claimed: formatWcryloUnits(pending)
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});




// ─── Nexus Operator Dashboard ─────────────────────────────────────────────────

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return { exists: false, data: null, error: null };
    }

    return {
      exists: true,
      data: JSON.parse(fs.readFileSync(filePath, 'utf8')),
      error: null
    };
  } catch (error) {
    return {
      exists: true,
      data: null,
      error: error.message
    };
  }
}

function getOperatorBaseDirectory() {
  if (IS_WIN) {
    return path.join(
      process.env.APPDATA ||
        path.join(os.homedir(), 'AppData', 'Roaming'),
      'crylo-wallet',
      'operator'
    );
  }

  if (IS_MAC) {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      'crylo-wallet',
      'operator'
    );
  }

  return path.join(
    os.homedir(),
    '.config',
    'crylo-wallet',
    'operator'
  );
}

function getOperatorPaths() {
  const operatorDir =
    getOperatorBaseDirectory();

  return {
    directory: operatorDir,
    config: path.join(operatorDir, 'operator.json'),
    authorization: path.join(
      operatorDir,
      'authorization.json'
    ),
    signingKey: path.join(
      operatorDir,
      'signing-key'
    ),
    localQualification: path.join(
      operatorDir,
      'verification',
      'local-window.json'
    ),
    statusCandidates: [
      path.join(operatorDir, 'status.json'),
      path.join(operatorDir, 'operator-status.json'),
      path.join(operatorDir, 'runtime', 'status.json')
    ]
  };
}

function findOperatorStatusFile(statusCandidates) {
  for (const candidate of statusCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return statusCandidates[0];
}

function runLocalCommand(command, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;

    let child;

    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      resolve({
        ok: false,
        code: null,
        stdout: '',
        stderr: error.message
      });
      return;
    }

    const timeout = setTimeout(() => {
      if (finished) return;

      finished = true;
      child.kill('SIGTERM');

      resolve({
        ok: false,
        code: null,
        stdout,
        stderr: `Command timed out after ${timeoutMs}ms`
      });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (error) => {
      if (finished) return;

      finished = true;
      clearTimeout(timeout);

      resolve({
        ok: false,
        code: null,
        stdout,
        stderr: error.message
      });
    });

    child.on('close', (code) => {
      if (finished) return;

      finished = true;
      clearTimeout(timeout);

      resolve({
        ok: code === 0,
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim()
      });
    });
  });
}


const OPERATOR_SYSTEMD_SERVICE =
  'crylo-nexus-operator.service';
const OPERATOR_LAUNCHD_LABEL =
  'com.crylo.nexus-operator';
const OPERATOR_WINDOWS_TASK =
  'CryLoNexusNodeService';

function getOperatorServiceName() {
  if (IS_MAC) return OPERATOR_LAUNCHD_LABEL;
  if (IS_WIN) return OPERATOR_WINDOWS_TASK;
  return OPERATOR_SYSTEMD_SERVICE;
}

function getOperatorLaunchdDomain() {
  if (!IS_MAC) return null;

  if (typeof process.getuid !== 'function') {
    throw new Error(
      'Unable to determine the macOS user ID for the Node Service.'
    );
  }

  return `gui/${process.getuid()}`;
}

function getOperatorInstallPaths() {
  const operatorDirectory =
    getOperatorBaseDirectory();

  const servicePath = IS_MAC
    ? path.join(
        os.homedir(),
        'Library',
        'LaunchAgents',
        `${OPERATOR_LAUNCHD_LABEL}.plist`
      )
    : IS_WIN
      ? path.join(
          operatorDirectory,
          'crylo-nexus-operator.cmd'
        )
      : path.join(
          os.homedir(),
          '.config',
          'systemd',
          'user',
          OPERATOR_SYSTEMD_SERVICE
        );

  return {
    operatorDirectory,
    configPath: path.join(
      operatorDirectory,
      'operator.json'
    ),
    authorizationPath: path.join(
      operatorDirectory,
      'authorization.json'
    ),
    signingKeyPath: path.join(
      operatorDirectory,
      'signing-key'
    ),
    statusPath: path.join(
      operatorDirectory,
      'status.json'
    ),
    runtimesDirectory: path.join(
      operatorDirectory,
      'runtimes'
    ),
    currentRuntimePath: path.join(
      operatorDirectory,
      'runtime-current'
    ),
    servicePath,
    serviceName: getOperatorServiceName()
  };
}

async function pathExists(candidatePath) {
  const fs = require('node:fs');

  try {
    await fs.promises.access(candidatePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFileStrict(filePath) {
  const fs = require('node:fs');

  const text = await fs.promises.readFile(
    filePath,
    'utf8'
  );

  return JSON.parse(text);
}

async function inspectOperatorInstallationHealth() {
  const path = require('node:path');
  const paths = getOperatorInstallPaths();

  const runtimePackagePath = path.join(
    paths.currentRuntimePath,
    'package.json'
  );

  const runtimeEntryPath = path.join(
    paths.currentRuntimePath,
    'src',
    'main.js'
  );

  const requiredAbiPaths = [
    'CryLoNodeStaking.json',
    'RewardManager.json',
    'RewardVault.json',
    'CryLoStaking.json'
  ].map(filename =>
    path.join(
      paths.currentRuntimePath,
      'abis',
      filename
    )
  );

  const [
    configured,
    runtimePresent,
    runtimePackagePresent,
    runtimeEntryPresent,
    serviceFilePresent,
    requiredAbiPresence
  ] = await Promise.all([
    pathExists(paths.configPath),
    pathExists(paths.currentRuntimePath),
    pathExists(runtimePackagePath),
    pathExists(runtimeEntryPath),
    pathExists(paths.servicePath),
    Promise.all(
      requiredAbiPaths.map(
        abiPath =>
          pathExists(abiPath)
      )
    )
  ]);

  const runtimeAbisPresent =
    requiredAbiPresence.every(Boolean);

  const runtimeValid =
    runtimePresent &&
    runtimePackagePresent &&
    runtimeEntryPresent &&
    runtimeAbisPresent;

  const healthy =
    configured &&
    runtimeValid &&
    serviceFilePresent;

  return {
    configured,
    runtimePresent,
    runtimePackagePresent,
    runtimeEntryPresent,
    runtimeAbisPresent,
    runtimeValid,
    serviceFilePresent,
    healthy,
    repairRequired:
      configured && !healthy,
    configPath: paths.configPath,
    runtimePath: paths.currentRuntimePath,
    runtimePackagePath,
    runtimeEntryPath,
    servicePath: paths.servicePath
  };
}

async function resolveBundledOperatorRuntimePath() {
  const path = require('node:path');

  const candidates = [
    path.join(
      process.resourcesPath || '',
      'operator-runtime'
    ),
    path.join(
      app.getAppPath(),
      'operator-runtime'
    ),
    path.join(
      app.getAppPath(),
      'node-operator',
      'runtime'
    ),
    path.resolve(
      __dirname,
      '..',
      'node-operator',
      'runtime'
    )
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;

    const packagePath = path.join(
      candidate,
      'package.json'
    );

    const mainPath = path.join(
      candidate,
      'src',
      'main.js'
    );

    if (
      await pathExists(packagePath) &&
      await pathExists(mainPath)
    ) {
      return candidate;
    }
  }

  throw new Error(
    'The bundled CryLoNexus Node Service runtime could not be found.'
  );
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash =
      crypto.createHash('sha256');

    const stream =
      fs.createReadStream(filePath);

    stream.on('error', reject);

    stream.on('data', (chunk) => {
      hash.update(chunk);
    });

    stream.on('end', () => {
      resolve(hash.digest('hex'));
    });
  });
}

function getCryLoManagedWindowsNodeBinary() {
  const localAppData =
    process.env.LOCALAPPDATA ||
    path.join(
      os.homedir(),
      'AppData',
      'Local'
    );

  return path.join(
    localAppData,
    'CryLo',
    'runtime',
    `node-v${CRYLO_MANAGED_NODE_VERSION}-win-x64`,
    'node.exe'
  );
}

async function resolveNodeServiceBinary() {
  if (!IS_WIN) {
    return resolveSystemNodeBinary();
  }

  const managedNode =
    getCryLoManagedWindowsNodeBinary();

  if (!(await pathExists(managedNode))) {
    throw new Error(
      `CryLo-managed Node.js ${CRYLO_MANAGED_NODE_VERSION} is required for the Windows Node Service. ` +
      'Run the CryLo installer or crylo update to repair the managed runtime.'
    );
  }

  const managedNodeStat =
    await fs.promises.lstat(managedNode);

  if (
    !managedNodeStat.isFile() ||
    managedNodeStat.isSymbolicLink()
  ) {
    throw new Error(
      'CryLo-managed Node.js runtime is not a trusted regular file.'
    );
  }

  const managedNodeHash =
    await sha256File(managedNode);

  if (
    managedNodeHash.toLowerCase() !==
      CRYLO_MANAGED_NODE_SHA256
  ) {
    throw new Error(
      'CryLo-managed Node.js runtime SHA256 validation failed. Run the CryLo installer or crylo update to repair the managed runtime.'
    );
  }

  const versionResult =
    await runLocalCommand(
      managedNode,
      ['--version']
    );

  const expectedVersion =
    `v${CRYLO_MANAGED_NODE_VERSION}`;

  if (
    !versionResult.ok ||
    String(versionResult.stdout).trim() !==
      expectedVersion
  ) {
    throw new Error(
      `CryLo-managed Node.js runtime validation failed. Expected ${expectedVersion}.`
    );
  }

  const architectureResult =
    await runLocalCommand(
      managedNode,
      [
        '-p',
        'process.arch'
      ]
    );

  if (
    !architectureResult.ok ||
    String(architectureResult.stdout).trim() !==
      'x64'
  ) {
    throw new Error(
      'CryLo-managed Node.js runtime must be Windows x64.'
    );
  }

  return managedNode;
}
async function resolveSystemNodeBinary() {
  const configured =
    process.env.CRYLONEXUS_NODE_BINARY;

  if (
    configured &&
    await pathExists(configured)
  ) {
    return configured;
  }

  const lookupCommand =
    IS_WIN ? 'where.exe' : 'which';

  const lookupResult =
    await runLocalCommand(
      lookupCommand,
      ['node']
    );

  if (
    lookupResult.ok &&
    lookupResult.stdout
  ) {
    const candidates =
      lookupResult.stdout
        .split(/\r?\n/)
        .map(value => value.trim())
        .filter(Boolean);

    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        return candidate;
      }
    }
  }

  const commonPaths = IS_WIN
    ? [
        path.join(
          process.env.ProgramFiles || 'C:\\Program Files',
          'nodejs',
          'node.exe'
        ),
        path.join(
          process.env.LOCALAPPDATA ||
            path.join(
              os.homedir(),
              'AppData',
              'Local'
            ),
          'Programs',
          'nodejs',
          'node.exe'
        )
      ]
    : IS_MAC
      ? [
          '/opt/homebrew/bin/node',
          '/usr/local/bin/node',
          '/usr/bin/node'
        ]
      : [
          '/usr/bin/node',
          '/usr/local/bin/node'
        ];

  for (const candidate of commonPaths) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    'Node.js 18 or newer is required to run the Node Service.'
  );
}

async function copyBundledRuntime(
  sourceDirectory,
  destinationDirectory
) {
  const fs = require('node:fs');
  const path = require('node:path');

  await fs.promises.cp(
    sourceDirectory,
    destinationDirectory,
    {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter(sourcePath) {
        const relative = path.relative(
          sourceDirectory,
          sourcePath
        );

        if (!relative) return true;

        const firstPart =
          relative.split(path.sep)[0];

        return ![
          'test',
          '.git',
          '.github'
        ].includes(firstPart);
      }
    }
  );

  const protocolSourceDirectory =
    path.resolve(
      sourceDirectory,
      '..',
      'protocol'
    );

  const protocolDestinationDirectory =
    path.join(
      destinationDirectory,
      'protocol'
    );

  if (!(await pathExists(protocolSourceDirectory))) {
    throw new Error(
      `Bundled operator protocol directory was not found: ${protocolSourceDirectory}`
    );
  }

  await fs.promises.cp(
    protocolSourceDirectory,
    protocolDestinationDirectory,
    {
      recursive: true,
      force: false,
      errorOnExist: true,
      filter(sourcePath) {
        const relative = path.relative(
          protocolSourceDirectory,
          sourcePath
        );

        if (!relative) return true;

        const firstPart =
          relative.split(path.sep)[0];

        return ![
          'tests',
          '.git',
          '.github',
          'node_modules'
        ].includes(firstPart);
      }
    }
  );
}

async function activateOperatorRuntime(
  targetDirectory,
  activeRuntimePath
) {
  const fs = require('node:fs');
  const path = require('node:path');

  if (IS_WIN) {
    const temporaryDirectory =
      `${activeRuntimePath}.next-${process.pid}`;

    const previousDirectory =
      `${activeRuntimePath}.previous-${process.pid}`;

    await fs.promises.rm(
      temporaryDirectory,
      {
        force: true,
        recursive: true
      }
    );

    await fs.promises.rm(
      previousDirectory,
      {
        force: true,
        recursive: true
      }
    );

    await fs.promises.cp(
      targetDirectory,
      temporaryDirectory,
      {
        recursive: true,
        force: false,
        errorOnExist: true
      }
    );

    if (await pathExists(activeRuntimePath)) {
      await fs.promises.rename(
        activeRuntimePath,
        previousDirectory
      );
    }

    try {
      await fs.promises.rename(
        temporaryDirectory,
        activeRuntimePath
      );

      await fs.promises.rm(
        previousDirectory,
        {
          force: true,
          recursive: true
        }
      );
    } catch (replaceError) {
      if (await pathExists(previousDirectory)) {
        await fs.promises.rename(
          previousDirectory,
          activeRuntimePath
        );
      }

      throw replaceError;
    }

    return;
  }

  const temporaryLink =
    `${activeRuntimePath}.next-${process.pid}`;

  await fs.promises.rm(
    temporaryLink,
    {
      force: true,
      recursive: true
    }
  );

  await fs.promises.symlink(
    targetDirectory,
    temporaryLink,
    'dir'
  );

  await fs.promises.rename(
    temporaryLink,
    activeRuntimePath
  ).catch(async error => {
    if (
      error.code !== 'EEXIST' &&
      error.code !== 'ENOTEMPTY'
    ) {
      throw error;
    }

    const previousLink =
      `${activeRuntimePath}.previous-${process.pid}`;

    await fs.promises.rm(
      previousLink,
      {
        force: true,
        recursive: true
      }
    );

    if (await pathExists(activeRuntimePath)) {
      await fs.promises.rename(
        activeRuntimePath,
        previousLink
      );
    }

    try {
      await fs.promises.rename(
        temporaryLink,
        activeRuntimePath
      );

      await fs.promises.rm(
        previousLink,
        {
          force: true,
          recursive: true
        }
      );
    } catch (replaceError) {
      if (await pathExists(previousLink)) {
        await fs.promises.rename(
          previousLink,
          activeRuntimePath
        );
      }

      throw replaceError;
    }
  });

  const resolved =
    await fs.promises.realpath(
      activeRuntimePath
    );

  if (
    path.resolve(resolved) !==
    path.resolve(targetDirectory)
  ) {
    throw new Error(
      'The active runtime link does not point to the installed runtime.'
    );
  }
}

function operatorLocalHeartbeatValue(tier) {
  return tier === 'Operator' ? '1' : '0';
}

function buildOperatorServiceUnit({
  nodeBinary,
  currentRuntimePath,
  operatorDirectory,
  operatorAddress,
  tier
}) {
  const localHeartbeats =
    operatorLocalHeartbeatValue(tier);

  return [
    '[Unit]',
    'Description=CryLoNexus Node Service',
    'Documentation=https://crylonexus.com',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${currentRuntimePath}`,
    `ExecStart=${nodeBinary} ${currentRuntimePath}/src/main.js`,
    `Environment=CRYLONEXUS_LINKED_ADDRESS=${operatorAddress}`,
    `Environment=CRYLONEXUS_LOCAL_HEARTBEATS=${localHeartbeats}`,
    `Environment=CRYLONEXUS_ELECTRON_STATUS_PATH=${operatorDirectory}/status.json`,
    'Restart=on-failure',
    'RestartSec=5',
    'TimeoutStopSec=30',
    'KillSignal=SIGTERM',
    'NoNewPrivileges=true',
    'PrivateTmp=true',
    'ProtectSystem=strict',
    'ProtectHome=read-only',
    `ReadWritePaths=${operatorDirectory}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n');
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildOperatorLaunchAgent({
  nodeBinary,
  currentRuntimePath,
  operatorDirectory,
  operatorAddress,
  tier
}) {
  const mainPath =
    path.join(
      currentRuntimePath,
      'src',
      'main.js'
    );

  const stdoutPath =
    path.join(
      operatorDirectory,
      'logs',
      'service.stdout.log'
    );

  const stderrPath =
    path.join(
      operatorDirectory,
      'logs',
      'service.stderr.log'
    );

  const localHeartbeats =
    operatorLocalHeartbeatValue(tier);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" ' +
      '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${OPERATOR_LAUNCHD_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodeBinary)}</string>`,
    `    <string>${escapeXml(mainPath)}</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(currentRuntimePath)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>CRYLONEXUS_LINKED_ADDRESS</key>',
    `    <string>${escapeXml(operatorAddress)}</string>`,
    '    <key>CRYLONEXUS_LOCAL_HEARTBEATS</key>',
    `    <string>${localHeartbeats}</string>`,
    '    <key>CRYLONEXUS_ELECTRON_STATUS_PATH</key>',
    `    <string>${escapeXml(path.join(operatorDirectory, 'status.json'))}</string>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(stdoutPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(stderrPath)}</string>`,
    '</dict>',
    '</plist>',
    ''
  ].join('\n');
}

function quoteWindowsCmdArgument(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function buildOperatorWindowsCommand({
  nodeBinary,
  currentRuntimePath,
  operatorDirectory,
  operatorAddress,
  tier
}) {
  const mainPath =
    path.join(
      currentRuntimePath,
      'src',
      'main.js'
    );

  const localHeartbeats =
    operatorLocalHeartbeatValue(tier);

  return [
    '@echo off',
    'setlocal',
    `set "CRYLONEXUS_LINKED_ADDRESS=${operatorAddress}"`,
    `set "CRYLONEXUS_LOCAL_HEARTBEATS=${localHeartbeats}"`,
    `set "CRYLONEXUS_ELECTRON_STATUS_PATH=${path.join(
      operatorDirectory,
      'status.json'
    )}"`,
    `cd /d ${quoteWindowsCmdArgument(currentRuntimePath)}`,
    ':restart',
    `${quoteWindowsCmdArgument(nodeBinary)} ${quoteWindowsCmdArgument(mainPath)}`,
    'if not errorlevel 1 exit /b 0',
    'timeout /t 5 /nobreak >nul',
    'goto restart',
    ''
  ].join('\r\n');
}

async function writeOperatorServiceDefinition({
  servicePath,
  serviceText
}) {
  const fs = require('node:fs');
  const path = require('node:path');

  await fs.promises.mkdir(
    path.dirname(servicePath),
    {
      recursive: true,
      mode: 0o700
    }
  );

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      path.dirname(servicePath),
      true
    );
  }

  const temporaryPath =
    `${servicePath}.tmp-${process.pid}`;

  await fs.promises.writeFile(
    temporaryPath,
    serviceText,
    {
      encoding: 'utf8',
      mode: 0o600
    }
  );

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      temporaryPath,
      false
    );
  } else {
    await fs.promises.chmod(
      temporaryPath,
      0o600
    );
  }

  await fs.promises.rename(
    temporaryPath,
    servicePath
  );

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      servicePath,
      false
    );
  }
}

async function registerOperatorServiceDefinition(
  paths
) {
  if (IS_LINUX) {
    const daemonReload =
      await runLocalCommand(
        'systemctl',
        ['--user', 'daemon-reload']
      );

    if (!daemonReload.ok) {
      throw new Error(
        daemonReload.stderr ||
        'systemctl --user daemon-reload failed.'
      );
    }

    const enableResult =
      await runLocalCommand(
        'systemctl',
        [
          '--user',
          'enable',
          OPERATOR_SYSTEMD_SERVICE
        ]
      );

    if (!enableResult.ok) {
      throw new Error(
        enableResult.stderr ||
        'The Node Service could not be enabled.'
      );
    }

    return;
  }

  if (IS_MAC) {
    const domain = getOperatorLaunchdDomain();
    await runLocalCommand(
      'launchctl',
      [
        'enable',
        `${domain}/${OPERATOR_LAUNCHD_LABEL}`
      ]
    );
    return;
  }

  if (IS_WIN) {
    const createResult =
      await runLocalCommand(
        'schtasks.exe',
        [
          '/Create',
          '/TN',
          OPERATOR_WINDOWS_TASK,
          '/TR',
          paths.servicePath,
          '/SC',
          'ONLOGON',
          '/RL',
          'LIMITED',
          '/F'
        ],
        15_000
      );

    if (!createResult.ok) {
      throw new Error(
        createResult.stderr ||
        createResult.stdout ||
        'The Windows Node Service startup task could not be created.'
      );
    }

    return;
  }

  throw new Error(
    `Unsupported Node Service platform: ${process.platform}`
  );
}

async function installBundledOperatorRuntime() {
  if (!IS_LINUX && !IS_MAC && !IS_WIN) {
    throw new Error(
      `Unsupported Node Service platform: ${process.platform}`
    );
  }

  const fs = require('node:fs');
  const path = require('node:path');

  const paths = getOperatorInstallPaths();

  const previousServiceStatus =
    await readOperatorServiceStatus();

  const serviceWasRunning =
    previousServiceStatus.running === true;

  if (!(await pathExists(paths.configPath))) {
    throw new Error(
      'Register the Operator or Validator before installing the service.'
    );
  }

  const operatorConfig =
    await readJsonFileStrict(
      paths.configPath
    );

  if (
    !operatorConfig ||
    typeof operatorConfig !== 'object' ||
    !ethers.isAddress(
      operatorConfig.operatorAddress
    ) ||
    !['Operator', 'Validator'].includes(
      operatorConfig.tier
    )
  ) {
    throw new Error(
      'operator.json does not contain a valid operator identity and tier.'
    );
  }

  const sourceDirectory =
    await resolveBundledOperatorRuntimePath();

  const sourcePackage =
    await readJsonFileStrict(
      path.join(
        sourceDirectory,
        'package.json'
      )
    );

  const runtimeVersion =
    typeof sourcePackage.version === 'string' &&
    sourcePackage.version.trim()
      ? sourcePackage.version.trim()
      : '0.0.0';

  const releaseId = [
    runtimeVersion,
    new Date()
      .toISOString()
      .replace(/[-:.TZ]/g, '')
  ].join('-');

  const destinationDirectory =
    path.join(
      paths.runtimesDirectory,
      releaseId
    );

  await fs.promises.mkdir(
    paths.operatorDirectory,
    {
      recursive: true,
      mode: 0o700
    }
  );

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      paths.operatorDirectory,
      true
    );
  }

  await fs.promises.mkdir(
    path.join(
      paths.operatorDirectory,
      'logs'
    ),
    {
      recursive: true,
      mode: 0o700
    }
  );

  await fs.promises.mkdir(
    paths.runtimesDirectory,
    {
      recursive: true,
      mode: 0o700
    }
  );

  await copyBundledRuntime(
    sourceDirectory,
    destinationDirectory
  );

  const installedMainPath =
    path.join(
      destinationDirectory,
      'src',
      'main.js'
    );

  const installedPackagePath =
    path.join(
      destinationDirectory,
      'package.json'
    );

  const installedConfigSchemaPath =
    path.join(
      destinationDirectory,
      'protocol',
      'schemas',
      'operator-config.schema.json'
    );

  const installedStatusSchemaPath =
    path.join(
      destinationDirectory,
      'protocol',
      'schemas',
      'operator-status.schema.json'
    );

  const requiredAbiPaths = [
    'CryLoNodeStaking.json',
    'RewardManager.json',
    'RewardVault.json',
    'CryLoStaking.json'
  ].map(filename =>
    path.join(
      destinationDirectory,
      'abis',
      filename
    )
  );

  const requiredAbiResults =
    await Promise.all(
      requiredAbiPaths.map(
        async abiPath => {
          if (!(await pathExists(abiPath))) {
            return false;
          }

          try {
            const artifact =
              await readJsonFileStrict(
                abiPath
              );

            return (
              Array.isArray(artifact) ||
              Array.isArray(artifact?.abi)
            );
          } catch {
            return false;
          }
        }
      )
    );

  const requiredAbisValid =
    requiredAbiResults.every(Boolean);

  if (
    !(await pathExists(installedMainPath)) ||
    !(await pathExists(installedPackagePath)) ||
    !(await pathExists(installedConfigSchemaPath)) ||
    !(await pathExists(installedStatusSchemaPath)) ||
    !requiredAbisValid
  ) {
    await fs.promises.rm(
      destinationDirectory,
      {
        force: true,
        recursive: true
      }
    );

    throw new Error(
      'The bundled Node Service runtime failed installation validation.'
    );
  }

  const nodeBinary =
    await resolveNodeServiceBinary();

  const nodeVersionResult =
    await runLocalCommand(
      nodeBinary,
      ['--version']
    );

  if (!nodeVersionResult.ok) {
    throw new Error(
      nodeVersionResult.stderr ||
      'Unable to validate the selected Node.js runtime.'
    );
  }

  const majorVersion =
    Number.parseInt(
      String(nodeVersionResult.stdout)
        .replace(/^v/, '')
        .split('.')[0],
      10
    );

  if (
    !Number.isInteger(majorVersion) ||
    majorVersion < 18
  ) {
    throw new Error(
      `Node.js 18 or newer is required. Found ${nodeVersionResult.stdout}.`
    );
  }

  await activateOperatorRuntime(
    destinationDirectory,
    paths.currentRuntimePath
  );

  const serviceOptions = {
    nodeBinary,
    currentRuntimePath:
      paths.currentRuntimePath,
    operatorDirectory:
      paths.operatorDirectory,
    operatorAddress:
      operatorConfig.operatorAddress,
    tier:
      operatorConfig.tier
  };

  const serviceText = IS_MAC
    ? buildOperatorLaunchAgent(serviceOptions)
    : IS_WIN
      ? buildOperatorWindowsCommand(serviceOptions)
      : buildOperatorServiceUnit(serviceOptions);

  await writeOperatorServiceDefinition({
    servicePath: paths.servicePath,
    serviceText
  });

  await registerOperatorServiceDefinition(paths);

  if (serviceWasRunning) {
    await controlOperatorService('restart');
  }

  const warnings = [];

  if (IS_LINUX) {
    const lingerResult =
      await runLocalCommand(
        'loginctl',
        [
          'enable-linger',
          process.env.USER ||
            require('node:os').userInfo().username
        ]
      );

    if (!lingerResult.ok) {
      warnings.push(
        'The service is installed, but Linux lingering could not be enabled automatically. It may require administrator approval to start before login.'
      );
    }
  }

  const installedManifest = {
    schemaVersion: 1,
    runtimeVersion,
    releaseId,
    sourcePackage:
      sourcePackage.name || null,
    installedAt:
      new Date().toISOString(),
    runtimePath:
      destinationDirectory,
    activeRuntimePath:
      paths.currentRuntimePath,
    nodeBinary,
    serviceName:
      paths.serviceName,
    servicePath:
      paths.servicePath,
    servicePlatform:
      process.platform
  };

  const manifestPath =
    path.join(
      paths.operatorDirectory,
      'runtime-installation.json'
    );

  const temporaryManifest =
    `${manifestPath}.tmp-${process.pid}`;

  await fs.promises.writeFile(
    temporaryManifest,
    JSON.stringify(
      installedManifest,
      null,
      2
    ) + '\n',
    {
      encoding: 'utf8',
      mode: 0o600
    }
  );

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      temporaryManifest,
      false
    );
  }

  await fs.promises.rename(
    temporaryManifest,
    manifestPath
  );

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      manifestPath,
      false
    );
  }

  const service =
    await readOperatorServiceStatus();

  return {
    ok: true,
    installed: true,
    updated: true,
    runtimeVersion,
    releaseId,
    runtimePath:
      destinationDirectory,
    activeRuntimePath:
      paths.currentRuntimePath,
    service,
    warnings
  };
}

function resolveNodeCredentials(paths, tier) {
  // Use the existing runtime's committed-session
  // resolver for both initial and renewed sessions.
  const storeLocations = [
    path.join(
      process.resourcesPath,
      'operator-runtime',
      'src',
      'evidence',
      'renewal-session-store.js'
    ),
    path.join(
      __dirname,
      '..',
      'node-operator',
      'runtime',
      'src',
      'evidence',
      'renewal-session-store.js'
    )
  ];

  const storeFile = storeLocations.find(
    candidate => fs.existsSync(candidate)
  );

  if (!storeFile) {
    throw new Error(
      'Bundled Node Service session resolver unavailable'
    );
  }

  const {
    resolveSelectedSession
  } = require(storeFile);

  const defaultAuthorizationPath =
    tier === 'Operator'
      ? paths.authorization
      : (
          process.env
            .CRYLONEXUS_VALIDATOR_REWARD_APPROVAL_AUTHORIZATION_FILE ||
          path.join(
            paths.directory,
            'validator-reward-approval-authorization.json'
          )
        );

  const defaultSigningKeyPath =
    tier === 'Operator'
      ? paths.signingKey
      : (
          process.env
            .CRYLONEXUS_VALIDATOR_SESSION_KEY_FILE ||
          path.join(
            paths.directory,
            'validator-session.key'
          )
        );

  return resolveSelectedSession({
    directory: paths.directory,
    tier,
    defaultAuthorizationPath,
    defaultSigningKeyPath
  });

}

async function controlOperatorService(action) {
  const supportedActions = new Set([
    'start',
    'stop',
    'restart'
  ]);

  if (!supportedActions.has(action)) {
    throw new Error(
      'Unsupported Node Service action.'
    );
  }

  const paths = getOperatorInstallPaths();
  const currentStatus =
    await readOperatorServiceStatus();

  if (!currentStatus.installed) {
    throw new Error(
      'The Node Service is not installed or requires repair.'
    );
  }

  // Stop is always permitted. Starting or restarting
  // requires the current wallet-signed, on-chain activation.
  if (action !== 'stop') {
    const nodePaths = getOperatorPaths();

    const configResult =
      readJsonFileSafe(nodePaths.config);

    const selected = resolveNodeCredentials(nodePaths, configResult.data?.tier);
    const authorizationResult = readJsonFileSafe(selected.authorizationPath);

    if (
      !configResult.data ||
      !authorizationResult.data
    ) {
      throw new Error(
        'Node Service requires a valid 72-hour authorization'
      );
    }

    const runtime =
      await getNexusRuntimeConfig();

    await assertNodeServiceMayStart({
      config: configResult.data,
      authorization: authorizationResult.data,
      runtime,
      ethers
    });
  }

  if (IS_LINUX) {
    const result = await runLocalCommand(
      'systemctl',
      [
        '--user',
        action,
        OPERATOR_SYSTEMD_SERVICE
      ],
      15_000
    );

    if (!result.ok) {
      throw new Error(
        result.stderr ||
        `Unable to ${action} the Node Service.`
      );
    }
  } else if (IS_MAC) {
    const domain = getOperatorLaunchdDomain();
    const serviceTarget =
      `${domain}/${OPERATOR_LAUNCHD_LABEL}`;

    if (action === 'stop') {
      if (currentStatus.loaded) {
        const result = await runLocalCommand(
          'launchctl',
          ['bootout', serviceTarget],
          15_000
        );

        if (!result.ok) {
          throw new Error(
            result.stderr ||
            'Unable to stop the macOS Node Service.'
          );
        }
      }
    } else {
      if (currentStatus.loaded) {
        if (action === 'restart') {
          const stopResult = await runLocalCommand(
            'launchctl',
            ['bootout', serviceTarget],
            15_000
          );

          if (!stopResult.ok) {
            throw new Error(
              stopResult.stderr ||
              'Unable to restart the macOS Node Service.'
            );
          }
        } else if (currentStatus.running) {
          return {
            ok: true,
            action,
            service: currentStatus
          };
        }
      }

      const startResult = await runLocalCommand(
        'launchctl',
        [
          'bootstrap',
          domain,
          paths.servicePath
        ],
        15_000
      );

      if (!startResult.ok) {
        throw new Error(
          startResult.stderr ||
          'Unable to start the macOS Node Service.'
        );
      }
    }
  } else if (IS_WIN) {
    if (action === 'stop') {
      if (currentStatus.running) {
        const result = await runLocalCommand(
          'schtasks.exe',
          [
            '/End',
            '/TN',
            OPERATOR_WINDOWS_TASK
          ],
          15_000
        );

        if (!result.ok) {
          throw new Error(
            result.stderr ||
            result.stdout ||
            'Unable to stop the Windows Node Service.'
          );
        }
      }
    } else {
      if (
        action === 'restart' &&
        currentStatus.running
      ) {
        const endResult = await runLocalCommand(
          'schtasks.exe',
          [
            '/End',
            '/TN',
            OPERATOR_WINDOWS_TASK
          ],
          15_000
        );

        if (!endResult.ok) {
          throw new Error(
            endResult.stderr ||
            endResult.stdout ||
            'Unable to restart the Windows Node Service.'
          );
        }
      } else if (
        action === 'start' &&
        currentStatus.running
      ) {
        return {
          ok: true,
          action,
          service: currentStatus
        };
      }

      const runResult = await runLocalCommand(
        'schtasks.exe',
        [
          '/Run',
          '/TN',
          OPERATOR_WINDOWS_TASK
        ],
        15_000
      );

      if (!runResult.ok) {
        throw new Error(
          runResult.stderr ||
          runResult.stdout ||
          'Unable to start the Windows Node Service.'
        );
      }
    }
  } else {
    throw new Error(
      `Unsupported Node Service platform: ${process.platform}`
    );
  }

  await new Promise(resolve => {
    setTimeout(resolve, 750);
  });

  return {
    ok: true,
    action,
    service:
      await readOperatorServiceStatus()
  };
}

async function readOperatorServiceStatus() {
  const installation =
    await inspectOperatorInstallationHealth();
  const paths = getOperatorInstallPaths();

  if (IS_LINUX) {
    const serviceName = OPERATOR_SYSTEMD_SERVICE;
    const checks = [
      {
        scope: 'system',
        args: [
          'show',
          serviceName,
          '--no-page',
          '--property=LoadState,ActiveState,SubState,MainPID,ExecMainStartTimestamp'
        ]
      },
      {
        scope: 'user',
        args: [
          '--user',
          'show',
          serviceName,
          '--no-page',
          '--property=LoadState,ActiveState,SubState,MainPID,ExecMainStartTimestamp'
        ]
      }
    ];

    for (const check of checks) {
      const result = await runLocalCommand(
        'systemctl',
        check.args
      );

      if (!result.stdout) continue;

      const values = {};

      for (const line of result.stdout.split(/\r?\n/)) {
        const separator = line.indexOf('=');
        if (separator < 0) continue;

        const key = line.slice(0, separator);
        const value = line.slice(separator + 1);
        values[key] = value;
      }

      if (
        values.LoadState &&
        values.LoadState !== 'not-found'
      ) {
        return {
          supported: true,
          installed: installation.healthy,
          running:
            installation.healthy &&
            values.ActiveState === 'active',
          loaded: true,
          activeState:
            values.ActiveState || 'unknown',
          subState:
            values.SubState || 'unknown',
          mainPid:
            values.MainPID || '0',
          startedAt:
            values.ExecMainStartTimestamp || null,
          serviceScope: check.scope,
          serviceName,
          ...installation,
          message:
            installation.healthy
              ? result.stderr || null
              : 'The Node Service installation is incomplete and must be repaired.'
        };
      }
    }

    return {
      supported: true,
      installed: false,
      running: false,
      loaded: false,
      activeState: 'not-found',
      subState: 'not-found',
      mainPid: '0',
      startedAt: null,
      serviceScope: null,
      serviceName,
      ...installation,
      message:
        installation.repairRequired
          ? 'The Node Service installation is incomplete and must be repaired.'
          : 'Node Service is not installed.'
    };
  }

  if (IS_MAC) {
    const domain = getOperatorLaunchdDomain();
    const serviceTarget =
      `${domain}/${OPERATOR_LAUNCHD_LABEL}`;
    const result = await runLocalCommand(
      'launchctl',
      ['print', serviceTarget]
    );

    const loaded = result.ok;
    const running =
      installation.healthy &&
      loaded &&
      /\bstate\s*=\s*running\b/i.test(
        result.stdout
      );
    const pidMatch =
      result.stdout.match(/\bpid\s*=\s*(\d+)/i);

    return {
      supported: true,
      installed: installation.healthy,
      running,
      loaded,
      activeState:
        running
          ? 'active'
          : loaded
            ? 'inactive'
            : 'not-loaded',
      subState:
        running
          ? 'running'
          : loaded
            ? 'loaded'
            : 'not-loaded',
      mainPid:
        pidMatch ? pidMatch[1] : '0',
      startedAt: null,
      serviceScope: 'user',
      serviceName: OPERATOR_LAUNCHD_LABEL,
      ...installation,
      message:
        installation.healthy
          ? null
          : installation.repairRequired
            ? 'The Node Service installation is incomplete and must be repaired.'
            : 'Node Service is not installed.'
    };
  }

  if (IS_WIN) {
    const queryResult = await runLocalCommand(
      'schtasks.exe',
      [
        '/Query',
        '/TN',
        OPERATOR_WINDOWS_TASK
      ]
    );

    const taskExists = queryResult.ok;
    let taskState = null;
    let lastRunTime = null;

    if (taskExists) {
      const stateResult = await runLocalCommand(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$task=Get-ScheduledTask -TaskName '${OPERATOR_WINDOWS_TASK}' -ErrorAction Stop; ` +
          `$info=Get-ScheduledTaskInfo -TaskName '${OPERATOR_WINDOWS_TASK}' -ErrorAction Stop; ` +
          `[Console]::WriteLine('State=' + $task.State); ` +
          `[Console]::WriteLine('LastRunTime=' + $info.LastRunTime.ToString('o'))`
        ],
        10_000
      );

      if (stateResult.ok) {
        for (
          const line of
          stateResult.stdout.split(/\r?\n/)
        ) {
          if (line.startsWith('State=')) {
            taskState = line.slice(6).trim();
          }

          if (line.startsWith('LastRunTime=')) {
            lastRunTime = line.slice(12).trim();
          }
        }
      }
    }

    const running =
      installation.healthy &&
      taskExists &&
      String(taskState).toLowerCase() === 'running';

    return {
      supported: true,
      installed:
        installation.healthy && taskExists,
      running,
      loaded: taskExists,
      activeState:
        running
          ? 'active'
          : taskExists
            ? 'inactive'
            : 'not-found',
      subState:
        taskState
          ? String(taskState).toLowerCase()
          : taskExists
            ? 'unknown'
            : 'not-found',
      mainPid: '0',
      startedAt: lastRunTime,
      serviceScope: 'user-task',
      serviceName: OPERATOR_WINDOWS_TASK,
      ...installation,
      message:
        installation.healthy && taskExists
          ? null
          : installation.repairRequired || taskExists
            ? 'The Node Service installation is incomplete and must be repaired.'
            : 'Node Service is not installed.'
    };
  }

  return {
    supported: false,
    installed: false,
    running: false,
    loaded: false,
    activeState: 'unsupported',
    subState: 'unsupported',
    mainPid: '0',
    startedAt: null,
    serviceScope: null,
    serviceName: null,
    ...installation,
    message:
      `Unsupported Node Service platform: ${process.platform}`
  };
}

function normalizeOperatorWorkers(statusData) {
  if (!statusData || typeof statusData !== 'object') return [];

  const rawWorkers =
    statusData.health?.workers ||
    statusData.workers ||
    statusData.workerHealth ||
    statusData.health ||
    {};

  if (Array.isArray(rawWorkers)) {
    return rawWorkers.map((worker, index) => ({
      name: worker.name || `Worker ${index + 1}`,
      enabled: worker.enabled !== false,
      healthy: worker.enabled === false ? null : worker.healthy === true,
      lastRun: worker.lastRunAt || worker.lastRun || null,
      lastSuccess: worker.lastSuccessAt || worker.lastSuccess || worker.lastRunAt || null,
      errors: Number(worker.errors || worker.errorCount || 0),
      message: worker.message || null
    }));
  }

  if (!rawWorkers || typeof rawWorkers !== 'object') return [];

  return Object.entries(rawWorkers)
    .filter(([, value]) => value && typeof value === 'object')
    .map(([name, worker]) => ({
      name: worker.name || name,
      enabled: worker.enabled !== false,
      healthy: worker.enabled === false ? null : worker.healthy === true,
      lastRun: worker.lastRunAt || worker.lastRun || null,
      lastSuccess: worker.lastSuccessAt || worker.lastSuccess || worker.lastRunAt || null,
      errors: Number(worker.errors || worker.errorCount || 0),
      message: worker.message || null
    }));
}


// CRYLONEXUS_OPERATOR_AUTHORIZATION_V1
const OPERATOR_AUTHORIZATION_LIFETIME_MS =
  72 * 60 * 60 * 1000;

function writePrivateJsonAtomic(filePath, value) {
  const directory = path.dirname(filePath);
  const temporaryPath =
    `${filePath}.${process.pid}.${Date.now()}.tmp`;

  fs.mkdirSync(directory, {
    recursive: true,
    mode: 0o700
  });

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      directory,
      true
    );
  }

  fs.writeFileSync(
    temporaryPath,
    `${JSON.stringify(value, null, 2)}\n`,
    {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'w'
    }
  );

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      temporaryPath,
      false
    );
  } else {
    fs.chmodSync(temporaryPath, 0o600);
  }

  fs.renameSync(temporaryPath, filePath);

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      filePath,
      false
    );
  } else {
    fs.chmodSync(filePath, 0o600);
  }
}

function writePrivateTextAtomic(filePath, value) {
  const directory = path.dirname(filePath);
  const temporaryPath =
    `${filePath}.${process.pid}.${Date.now()}.tmp`;

  fs.mkdirSync(directory, {
    recursive: true,
    mode: 0o700
  });

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      directory,
      true
    );
  }

  fs.writeFileSync(
    temporaryPath,
    `${String(value).trim()}\n`,
    {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'w'
    }
  );

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      temporaryPath,
      false
    );
  } else {
    fs.chmodSync(temporaryPath, 0o600);
  }

  fs.renameSync(temporaryPath, filePath);

  if (IS_WIN) {
    secureWindowsOperatorPathSync(
      filePath,
      false
    );
  } else {
    fs.chmodSync(filePath, 0o600);
  }
}

function readOperatorAuthorization(filePath, expectedAddress, tier = 'Operator') {
  const result = readJsonFileSafe(filePath);

  if (!result.exists) {
    return {
      exists: false,
      valid: false,
      expired: false,
      status: 'Not Authorized',
      expiresAt: null,
      remainingSeconds: 0,
      sessionAddress: null,
      error: null
    };
  }

  if (!result.data) {
    return {
      exists: true,
      valid: false,
      expired: false,
      status: 'Invalid Authorization',
      expiresAt: null,
      remainingSeconds: 0,
      sessionAddress: null,
      error: result.error || 'Authorization file is invalid'
    };
  }

  const authorization = result.data;
  const expiresMs =
    Date.parse(authorization.delegation?.expiresAt || '');

  const validator = tier === 'Validator';
  const owner = validator ? authorization.delegation?.validatorAddress : authorization.delegation?.operatorAddress;
  const addressMatches = ethers.isAddress(expectedAddress) && ethers.isAddress(owner) &&
    ethers.getAddress(owner) === ethers.getAddress(expectedAddress);

  const validExpiration =
    Number.isFinite(expiresMs);

  const remainingSeconds =
    validExpiration
      ? Math.max(
          0,
          Math.floor((expiresMs - Date.now()) / 1000)
        )
      : 0;

  const expired =
    validExpiration && remainingSeconds === 0;

  const structurallyValid =
    authorization.version === (validator ? 2 : 1) &&
    authorization.delegation?.purpose === (validator ? 'validator-reward-approval' : 'operator-heartbeat') &&
    authorization.delegation?.chainId === 5546 &&
    ethers.isAddress(
      authorization.delegation?.sessionAddress
    ) &&
    !Object.prototype.hasOwnProperty.call(
      authorization,
      'sessionPrivateKey'
    ) &&
    typeof authorization.delegationSignature ===
      'string';

  const valid =
    structurallyValid &&
    addressMatches &&
    validExpiration &&
    !expired;

  return {
    exists: true,
    valid,
    expired,
    status: valid
      ? 'Authorized'
      : expired
        ? 'Authorization Expired'
        : 'Invalid Authorization',
    issuedAt:
      authorization.delegation?.issuedAt || null,
    expiresAt:
      authorization.delegation?.expiresAt || null,
    remainingSeconds,
    sessionAddress:
      authorization.delegation?.sessionAddress ||
      null,
    sessionId:
      authorization.delegation?.sessionId || null,
    error:
      valid || expired
        ? null
        : 'Authorization does not match this registered operator'
  };
}



secureIpcHandle(
  'nexus-operator-installation-status',
  async () => {
    try {
      const path = require('node:path');

      const paths =
        getOperatorInstallPaths();

      const health =
        await inspectOperatorInstallationHealth();

      const sourceDirectory =
        await resolveBundledOperatorRuntimePath();

      const bundledPackage =
        await readJsonFileStrict(
          path.join(
            sourceDirectory,
            'package.json'
          )
        );

      const bundledVersion =
        typeof bundledPackage.version === 'string'
          ? bundledPackage.version
          : null;

      const manifestPath =
        path.join(
          paths.operatorDirectory,
          'runtime-installation.json'
        );

      let installation = null;

      if (await pathExists(manifestPath)) {
        try {
          installation =
            await readJsonFileStrict(
              manifestPath
            );
        } catch (error) {
          return {
            ok: false,
            supported: true,
            installed: health.healthy,
            healthy: health.healthy,
            repairRequired:
              health.repairRequired,
            ...health,
            bundledVersion,
            installedVersion: null,
            updateAvailable: false,
            error:
              `Unable to read the installed runtime manifest: ${error.message}`
          };
        }
      }

      const installedVersion =
        typeof installation?.runtimeVersion ===
          'string'
          ? installation.runtimeVersion
          : null;

      return {
        ok: true,
        supported: true,
        installed: health.healthy,
        healthy: health.healthy,
        repairRequired:
          health.repairRequired,
        ...health,
        bundledVersion,
        installedVersion,
        updateAvailable:
          Boolean(
            bundledVersion &&
            installedVersion &&
            bundledVersion !==
              installedVersion
          ),
        installedAt:
          installation?.installedAt ||
          null,
        releaseId:
          installation?.releaseId ||
          null,
        runtimePath:
          installation?.runtimePath ||
          null
      };
    } catch (error) {
      return {
        ok: false,
        supported: IS_LINUX || IS_MAC || IS_WIN,
        installed: false,
        updateAvailable: false,
        bundledVersion: null,
        installedVersion: null,
        error:
          error?.message ||
          'Unable to inspect the operator installation.'
      };
    }
  }
);

secureIpcHandle(
  'nexus-install-operator-service',
  async () => {
    try {
      return await installBundledOperatorRuntime();
    } catch (error) {
      console.error(
        'Node Service installation failed:',
        error
      );

      return {
        ok: false,
        error:
          error?.message ||
          'Node Service installation failed.'
      };
    }
  }
);

secureIpcHandle(
  'nexus-control-operator-service',
  async (_event, action) => {
    try {
      return await controlOperatorService(
        action
      );
    } catch (error) {
      console.error(
        'Node Service control failed:',
        error
      );

      return {
        ok: false,
        action,
        error:
          error?.message ||
          'Node Service control failed.'
      };
    }
  }
);

secureIpcHandle(
  'nexus-authorize-operator',
  async (_, walletName, cryloAddress) => {
    try {
      const paths = getOperatorPaths();
      const configResult =
        readJsonFileSafe(paths.config);

      if (!configResult.data) {
        throw new Error(
          'Install and configure the Node Service first'
        );
      }

      const service =
        await readOperatorServiceStatus();

      if (!service.installed) {
        throw new Error(
          'Install the CryLoNexus Node Service before authorizing this node'
        );
      }

      // Initial authorization only.
      // Existing sessions require safe renewal.
      const existingCredentials = [
        paths.authorization,
        paths.signingKey,
        path.join(
          paths.directory,
          'validator-reward-approval-authorization.json'
        ),
        path.join(
          paths.directory,
          'validator-session.key'
        ),
        path.join(
          paths.directory,
          'active-operator-session.json'
        ),
        path.join(
          paths.directory,
          'active-validator-session.json'
        ),
        path.join(
          paths.directory,
          'pending-renewal'
        ),
        path.join(
          paths.directory,
          'pending-validator-renewal'
        )
      ];

      if (
        service.running === true ||
        existingCredentials.some(file => fs.existsSync(file))
      ) {
        throw new Error(
          'Existing node authorization cannot be replaced or restarted. ' +
          'Use the protected Node Renewal workflow.'
        );
      }

      if (configResult.data.tier === 'Validator') {
        throw new Error(
          'Validator authorization requires the dedicated EIP-712 workflow.'
        );
      }

      const runtime =
        await getNexusRuntimeConfig();

      const wallet =
        loadBoundNexusWallet(
          walletName,
          cryloAddress
        ).connect(runtime.provider);

      const configuredAddress =
        configResult.data.operatorAddress;

      if (
        !ethers.isAddress(configuredAddress) ||
        ethers.getAddress(configuredAddress) !==
          ethers.getAddress(wallet.address)
      ) {
        throw new Error(
          'The operator configuration does not match the bound Nexus wallet'
        );
      }

      const configuredNodeStakingAddress =
        configResult.data.contracts?.nodeStaking;

      if (
        !ethers.isAddress(configuredNodeStakingAddress) ||
        ethers.getAddress(configuredNodeStakingAddress) !==
          runtime.contracts.NodeStaking
      ) {
        throw new Error(
          'Node Service configuration references a different NodeStaking contract. Current Nexus registration is required.'
        );
      }

      const nodeStakingAddress =
        runtime.contracts.NodeStaking;

      const nodeArtifact =
        require('./src/abis/CryLoNodeStaking.json');

      const node =
        new ethers.Contract(
          nodeStakingAddress,
          nodeArtifact.abi,
          runtime.provider
        );

      const [
        tier,
        network
      ] = await Promise.all([
        node.nodeTier(wallet.address),
        runtime.provider.getNetwork()
      ]);

      const tierText = tier.toString();

      if (
        tierText !== '1' &&
        tierText !== '2'
      ) {
        throw new Error(
          'Only registered Operators and Validators can authorize a node'
        );
      }

      if (network.chainId !== 5546n) {
        throw new Error(
          `Unexpected CryLoNexus chain ID: ${network.chainId}`
        );
      }

      try {
        await node.getActivationCheckpointCount(wallet.address);
      } catch (_) {
        throw new Error(
          'The deployed NodeStaking contract does not support the required 72-hour activation interface.'
        );
      }

      const nodeId =
        configResult.data.nodeIdentity?.publicId ||
        `operator-${wallet.address.slice(2)}`;

      const confirmation =
        await dialog.showMessageBox(mainWindow, {
          type: 'question',
          buttons: [
            'Authorize Node',
            'Cancel'
          ],
          defaultId: 0,
          cancelId: 1,
          title: 'Authorize CryLoNexus Node',
          message:
            'Authorize this registered node for 72 hours?',
          detail:
            'Electron will create a temporary session key. ' +
            'Your bound Nexus wallet private key remains inside Electron ' +
            'and is not stored in the Node Service.'
        });

      if (confirmation.response !== 0) {
        return {
          ok: false,
          cancelled: true,
          error: 'Authorization cancelled'
        };
      }

      const activation =
        await activateNodeWithReceipt({
          node,
          wallet,
          provider: runtime.provider
        });

      // Never issue local service credentials until
      // the wallet owner's on-chain activation is verified.
      const sessionWallet =
        ethers.Wallet.createRandom();

      const issuedAt = activation.issuedAt;
      const expiresAt = activation.expiresAt;

      if (
        Date.parse(expiresAt) - Date.parse(issuedAt) !==
        OPERATOR_AUTHORIZATION_LIFETIME_MS
      ) {
        throw new Error('Node activation lifetime mismatch');
      }

      const delegation = {
        version: 1,
        purpose: 'operator-heartbeat',
        chainId: 5546,
        operatorAddress:
          ethers.getAddress(wallet.address),
        nodeId,
        sessionAddress:
          ethers.getAddress(
            sessionWallet.address
          ),
        issuedAt,
        expiresAt,
        sessionId:
          ethers.hexlify(
            ethers.randomBytes(32)
          ),
        nonce:
          ethers.hexlify(
            ethers.randomBytes(32)
          )
      };

      /*
       * JSON insertion order is intentionally fixed.
       * The runtime verifier will use the same canonical field order.
       */
      const delegationMessage =
        JSON.stringify(delegation);

      const delegationSignature =
        await wallet.signMessage(
          delegationMessage
        );

      const recoveredAddress =
        ethers.verifyMessage(
          delegationMessage,
          delegationSignature
        );

      if (
        ethers.getAddress(recoveredAddress) !==
        ethers.getAddress(wallet.address)
      ) {
        throw new Error(
          'Delegation signature self-verification failed'
        );
      }

      const authorization = {
        version: 1,
        delegation,
        delegationSignature,
        createdBy: 'CryLo Electron',
        createdAt: issuedAt
      };

      /*
       * Write the session private key separately from the public
       * authorization document. The bound Nexus wallet key remains
       * inside Electron and is never written to the operator service.
       */
      writePrivateTextAtomic(
        paths.signingKey,
        sessionWallet.privateKey
      );

      try {
        writePrivateJsonAtomic(
          paths.authorization,
          authorization
        );
      } catch (writeError) {
        try {
          fs.rmSync(
            paths.signingKey,
            {
              force: true
            }
          );
        } catch (_) {}

        throw writeError;
      }

      const restartResult =
        await controlOperatorService(
          'restart'
        );

      if (!restartResult.ok) {
        throw new Error(
          'The authorized Node Service could not be started'
        );
      }

      await new Promise(resolve => {
        setTimeout(resolve, 1500);
      });

      const authorizedService =
        await readOperatorServiceStatus();

      if (!authorizedService.running) {
        throw new Error(
          authorizedService.message ||
          `The authorized service did not become active ` +
          `(${authorizedService.activeState}/${authorizedService.subState})`
        );
      }

      return {
        ok: true,
        status: 'Authorized',
        operatorAddress:
          delegation.operatorAddress,
        sessionAddress:
          delegation.sessionAddress,
        issuedAt,
        expiresAt,
        remainingSeconds:
          Math.max(
            0,
            Math.floor(
              (Date.parse(expiresAt) - Date.now()) / 1000
            )
          ),
        activationTxHash: activation.txHash,
        activationBlockNumber: activation.blockNumber,
        authorizationPath:
          paths.authorization
      };
    } catch (error) {
      return {
        ok: false,
        error:
          error.shortMessage ||
          error.reason ||
          error.message
      };
    }
  }
);

secureIpcHandle(
  'nexus-renew-node',
  async (_event, walletName, cryloAddress) => {
    try {
      const {
        NODE_STAKING
      } = require(
        './security/node-activation-checkpoint'
      );

      const {
        activateAndStageNodeRenewal
      } = require(
        './security/activate-and-stage-node-renewal'
      );

      const paths = getOperatorPaths();
      const configResult = readJsonFileSafe(paths.config);

      if (!configResult.data) {
        throw new Error(
          'Node Service configuration is unavailable'
        );
      }

      const config = configResult.data;
      const tier = config.tier;
      const nodeId = config.nodeIdentity?.publicId;

      if (
        (tier !== 'Operator' && tier !== 'Validator') ||
        !nodeId
      ) {
        throw new Error(
          'Configured node tier or identity is invalid'
        );
      }

      const service = await readOperatorServiceStatus();

      if (!service.installed) {
        throw new Error('The existing Node Service must be installed');
      }

      const runtime = await getNexusRuntimeConfig();

      if (
        ethers.getAddress(runtime.contracts.NodeStaking) !==
          ethers.getAddress(NODE_STAKING) ||
        ethers.getAddress(config.contracts.nodeStaking) !==
          ethers.getAddress(NODE_STAKING)
      ) {
        throw new Error(
          'Canonical NodeStaking contract mismatch'
        );
      }

      const wallet = loadBoundNexusWallet(
        walletName,
        cryloAddress
      ).connect(runtime.provider);

      if (
        ethers.getAddress(wallet.address) !==
        ethers.getAddress(config.operatorAddress)
      ) {
        throw new Error(
          'Bound Nexus wallet does not match the node'
        );
      }

      const selected = resolveNodeCredentials(paths, tier);

      const authorizationPath =
        selected.authorizationPath;

      const signingKeyPath =
        selected.signingKeyPath;

      if (!authorizationPath || !signingKeyPath) {
        throw new Error(
          'Current Node Service credentials cannot be resolved'
        );
      }

      const prior = readJsonFileSafe(authorizationPath);
      const expires = Date.parse(prior.data?.delegation?.expiresAt);
      const expiredRecovery = Number.isFinite(expires) && expires <= Date.now();
      if (!expiredRecovery && !service.running) {
        throw new Error('Start the existing Node Service before renewing active authorization');
      }
      let finalizationContract;

      if (tier === 'Validator') {
        const activeAuthorization =
          readJsonFileSafe(authorizationPath);

        finalizationContract =
          activeAuthorization.data
            ?.delegation
            ?.finalizationContract;

        if (!ethers.isAddress(finalizationContract)) {
          throw new Error(
            'Current Validator finalization contract unavailable'
          );
        }
      }

      const staged =
        await activateAndStageNodeRenewal({
          provider: runtime.provider,
          signer: wallet,
          tier,
          directory: paths.directory,
          nodeId,
          nodeStaking: NODE_STAKING,
          finalizationContract,
          activeAuthorizationPath: authorizationPath,
          activeKeyPath: signingKeyPath,
          ...(expiredRecovery ? { stopForExpiredRecovery: async () => {
            if (IS_LINUX && service.serviceScope !== 'user') {
              throw new Error('Recovery requires the installed user Node Service');
            }
            await controlOperatorService('stop');
            const stopped = await readOperatorServiceStatus();
            return stopped.installed && !stopped.running && (IS_LINUX
              ? stopped.serviceScope === 'user' && stopped.mainPid === '0' &&
                ['inactive', 'failed'].includes(stopped.activeState)
              : IS_MAC ? !stopped.loaded : stopped.subState === 'ready');
          } } : {}),

          requestConfirmation: async details => {
            const confirmation =
              await dialog.showMessageBox(mainWindow, {
                type: 'question',
                buttons: [
                  details.resumeExistingActivation ? 'Complete Authorization' :
                    expiredRecovery ? 'Authorize Node' : 'Renew Node',
                  'Cancel'
                ],
                defaultId: 1,
                cancelId: 1,
                title: 'Renew CryLoNexus Node',
                message:
                  details.resumeExistingActivation
                    ? `Complete the existing ${details.tier} authorization?`
                    : `Renew ${details.tier} activation for 72 hours?`,
                detail:
                  details.resumeExistingActivation
                    ? 'The activation is already on Nexus. No new transaction or gas payment will be submitted. After verifying the existing receipt, the expired session is preserved and a fresh verified session is selected.' :
                  'This submits a Nexus activation transaction. ' +
                  (expiredRecovery
                    ? 'The expired session is preserved and a fresh verified session is selected. The Node Service will restart.'
                    : 'The current Node Service stays running. Replacement signing credentials are staged until the runtime completes its verified handoff.')
              });

            return confirmation.response === 0;
          }
        });

      if (staged.status === 'CANCELLED') {
        return {
          ok: false,
          cancelled: true,
          status: 'CANCELLED'
        };
      }

      if (staged.status === 'RECOVERED') {
        // Credential selection has already committed. A rate-limited
        // service start must not misreport that authorization as failed.
        try {
          const restarted = await controlOperatorService('start');
          return { ok: true, ...staged, serviceRestarted: restarted.service?.running === true };
        } catch (error) {
          console.error('Node authorization committed; service start failed:', error?.shortMessage || error?.message);
          return { ok: true, ...staged, serviceRestarted: false };
        }
      }
      return { ok: true, ...staged };
    } catch (error) {
      return {
        ok: false,
        error:
          error?.shortMessage ||
          error?.reason ||
          error?.message ||
          'Node renewal failed',
        transactionHash:
          error?.transactionHash || null
      };
    }
  }
);

secureIpcHandle('nexus-operator-dashboard', async (_, linkedAddress) => {
  const paths = getOperatorPaths();
  const configResult = readJsonFileSafe(paths.config);
  const statusFile = findOperatorStatusFile(paths.statusCandidates);
  const statusResult = readJsonFileSafe(statusFile);
  const localQualificationResult =
    readJsonFileSafe(paths.localQualification);
  const service = await readOperatorServiceStatus();

  let authorization;
  try {
    const tier = configResult.data?.tier || 'Operator';
    const selected = resolveNodeCredentials(paths, tier);
    authorization = readOperatorAuthorization(selected.authorizationPath, linkedAddress, tier);
  } catch (error) {
    authorization = { exists: true, valid: false, expired: false,
      status: 'Invalid Authorization', error: error.message, remainingSeconds: 0 };
  }

  const now = Date.now();
  const statusUpdatedAt =
    statusResult.data?.updatedAt ||
    statusResult.data?.timestamp ||
    null;

  const statusUpdatedMs = statusUpdatedAt
    ? Date.parse(statusUpdatedAt)
    : NaN;

  const statusAgeSeconds = Number.isFinite(statusUpdatedMs)
    ? Math.max(0, Math.floor((now - statusUpdatedMs) / 1000))
    : null;

  const workers = normalizeOperatorWorkers(statusResult.data);

  const workerSummary = workers.reduce(
    (summary, worker) => {
      if (!worker.enabled) {
        summary.disabled += 1;
      } else if (worker.healthy) {
        summary.healthy += 1;
      } else {
        summary.unhealthy += 1;
      }

      return summary;
    },
    {
      total: workers.length,
      healthy: 0,
      unhealthy: 0,
      disabled: 0
    }
  );

  const response = {
    ok: true,

    registration: {
      available: false,
      registered: false,
      tier: '0',
      tierLabel: 'Not Registered',
      stake: '0',
      pending: '0',
      operatorStake: '300',
      validatorStake: '750',
      error: null
    },

    configuration: {
      exists: configResult.exists,
      loaded: Boolean(configResult.data),
      path: paths.config,
      error: configResult.error,
      data: configResult.data
    },

    service,

    authorization,

    runtime: {
      statusExists: statusResult.exists,
      statusLoaded: Boolean(statusResult.data),
      statusPath: statusFile,
      statusError: statusResult.error,
      nodeId: statusResult.data?.nodeId || null,
      updatedAt: statusUpdatedAt,
      ageSeconds: statusAgeSeconds,
      stale: statusAgeSeconds != null ? statusAgeSeconds > 120 : null
    },

    workers,
    workerSummary,

    metrics:
      statusResult.data?.metrics &&
      typeof statusResult.data.metrics === 'object'
        ? statusResult.data.metrics
        : {},

    rewardVerification: (() => {
      const runtimeVerification =
        statusResult.data?.verification &&
        typeof statusResult.data.verification === 'object'
          ? statusResult.data.verification
          : {};

      const localQualification =
        localQualificationResult.data &&
        typeof localQualificationResult.data === 'object'
          ? localQualificationResult.data
          : null;

      const heartbeatCount = Number(
        statusResult.data?.metrics?.heartbeatCount || 0
      );

      const connected =
        runtimeVerification.connected === true;
      const verified =
        runtimeVerification.verified === true;
      const rewardEligible =
        statusResult.data?.rewardEligible === true;
      const reasonCode =
        runtimeVerification.reasonCode ||
        (connected ? 'VERIFICATION_PENDING' : 'NOT_CONNECTED');

      const expectedHeartbeats = Number(
        localQualification?.expectedHeartbeats || 20
      );
      const localThreshold = Number(
        localQualification?.localThreshold || 18
      );
      const receivedHeartbeats = Number(
        localQualification?.receivedHeartbeats || 0
      );
      const successfulObservations = Number(
        localQualification?.successfulObservations || 0
      );
      const failedObservations = Number(
        localQualification?.failedObservations || 0
      );
      const localThresholdMet =
        localQualification?.thresholdMet === true;
      const windowComplete =
        localQualification?.windowComplete === true;
      const locallyQualified =
        localQualification?.locallyQualified === true;

      let status = 'Not Connected';
      let message =
        'Uptime evidence is not connected to the Node Service yet.';

      if (connected && verified) {
        status = 'Verified';
        message = rewardEligible
          ? 'Distributed uptime verification is complete and this node is reward eligible.'
          : 'Distributed uptime verification is complete. Reward authorization is still pending.';
      } else if (connected && locallyQualified) {
        status = 'Locally Qualified';
        message =
          `The completed local window passed (${successfulObservations}/${expectedHeartbeats} successful observations). ` +
          'Distributed consensus verification and reward authorization are not active yet.';
      } else if (connected && localThresholdMet) {
        status = 'Threshold Met';
        message =
          `The local threshold has been reached (${successfulObservations}/${expectedHeartbeats}), ` +
          'but the 20-minute observation window must finish before local qualification is final.';
      } else if (connected && localQualification) {
        status = windowComplete
          ? 'Window Not Qualified'
          : 'Collecting Evidence';
        message = windowComplete
          ? `The completed local window did not qualify (${successfulObservations} successful, ${failedObservations} failed or missing). A new window will be collected automatically.`
          : `Local uptime evidence is active (${receivedHeartbeats}/${expectedHeartbeats} one-minute observations; ${successfulObservations} successful). ` +
            `The staged local threshold is ${localThreshold} successful observations.`;
      } else if (
        connected &&
        reasonCode === 'UPTIME_VERIFICATION_PENDING'
      ) {
        status = 'Awaiting Local Window';
        message =
          `The Node Service is producing signed heartbeats (${heartbeatCount} runtime heartbeats recorded). ` +
          'A bounded local verification window will begin when the Phase 2 runtime is active.';
      } else if (connected) {
        status = 'Connected';
        message =
          `Uptime verification is connected but not complete (${reasonCode}).`;
      }

      return {
        connected,
        verified,
        rewardEligible,
        reasonCode,
        heartbeatCount,
        expectedHeartbeats,
        localThreshold,
        receivedHeartbeats,
        successfulObservations,
        failedObservations,
        localThresholdMet,
        windowComplete,
        locallyQualified,
        windowStartedAt:
          localQualification?.windowStartedAt || null,
        windowEndedAt:
          localQualification?.windowEndedAt || null,
        status,
        message
      };
    })()
  };

  try {
    if (!ethers.isAddress(linkedAddress)) {
      response.registration.error = 'Invalid Nexus address';
      return response;
    }

    const nexusRuntime =
      await getNexusRuntimeConfig();

    const configuredNodeStakingAddress =
      configResult.data?.contracts?.nodeStaking;

    if (
      configuredNodeStakingAddress &&
      (!ethers.isAddress(configuredNodeStakingAddress) ||
       ethers.getAddress(configuredNodeStakingAddress) !==
         nexusRuntime.contracts.NodeStaking)
    ) {
      response.registration.error =
        'Installed node configuration references a different NodeStaking deployment.';
      return response;
    }

    const nodeStakingAddress =
      nexusRuntime.contracts.NodeStaking;

    const nodeArtifact =
      require('./src/abis/CryLoNodeStaking.json');

    const rewardVaultArtifact =
      require('./src/abis/RewardVault.json');

    const provider = new ethers.JsonRpcProvider(
      nexusRuntime.rpc
    );

    const node = new ethers.Contract(
      nodeStakingAddress,
      nodeArtifact.abi,
      provider
    );

    const rewardVault = new ethers.Contract(
      nexusRuntime.contracts.RewardVault,
      rewardVaultArtifact.abi,
      provider
    );

    const [
      tier,
      stake,
      pending,
      operatorStake,
      validatorStake,
      network
    ] = await Promise.all([
      node.nodeTier(linkedAddress),
      node.nodeStake(linkedAddress),
      rewardVault.pendingRewards(linkedAddress),
      node.operatorStakeRequirement(),
      node.validatorStakeRequirement(),
      provider.getNetwork()
    ]);

    const tierText = tier.toString();

    response.registration = {
      available: true,
      registered: tierText !== '0',
      tier: tierText,
      tierLabel:
        tierText === '1'
          ? 'Operator'
          : tierText === '2'
            ? 'Validator'
            : 'Not Registered',
      stake: formatWcryloUnits(stake),
      pending: formatWcryloUnits(pending),
      operatorStake: formatWcryloUnits(operatorStake),
      validatorStake: formatWcryloUnits(validatorStake),
      contract: nodeStakingAddress,
      chainId: network.chainId.toString(),
      linkedAddress,
      error: null
    };
  } catch (error) {
    response.registration.error =
      error.shortMessage ||
      error.reason ||
      error.message;
  }

  return response;
});

// ─── Window ───────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 850,
    minWidth: 900,
    minHeight: 700,
    backgroundColor: '#0d0d1a',
    title: 'CryLo Wallet',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false
    },
    // No native frame for custom titlebar feel
    frame: true,
    show: false
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    startBackend();
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}


// ─── macOS edit menu and authenticated, user-approved release checking ────────
let macUpdateCheckInProgress = false;

async function macUpdateMessage(options) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return dialog.showMessageBox(mainWindow, options);
  }
  return dialog.showMessageBox(options);
}

async function prepareInstalledMacWalletUpdate() {
  if (process.platform !== 'darwin' || macUpdateCheckInProgress) return;
  macUpdateCheckInProgress = true;
  try {
    if (!app.isPackaged) {
      await macUpdateMessage({
        type: 'info', buttons: ['OK'], message: 'CryLo development mode',
        detail: 'Official verified updates are available only in installed CryLo applications.'
      });
      return;
    }

    const updater = require('./security/macos-update-client');
    const context = {
      resourcesPath: process.resourcesPath,
      userData: app.getPath('userData'),
      home: os.homedir()
    };
    const candidate = await updater.discoverVerifiedMacRelease(context);
    if (!candidate) {
      await macUpdateMessage({
        type: 'info', buttons: ['OK'],
        message: 'No authorized CryLo macOS update is available',
        detail: 'Only official Pi1-signed releases matching this Mac are considered.'
      });
      return;
    }

    const answer = await macUpdateMessage({
      type: 'question',
      buttons: ['Cancel', 'Download Verified Installer'],
      cancelId: 0, defaultId: 0,
      message: 'Prepare verified CryLo ' + candidate.version + ' update?',
      detail: 'Release: ' + candidate.tag + '\n' +
        'The unsigned PKG will be authenticated using CryLo’s official Pi1 ' +
        'release key and SHA-256. macOS will require your separate approval ' +
        'for installation. The existing wallet and configuration will not be changed.'
    });
    if (answer.response !== 1) return;

    const staged = await updater.downloadAndStageMacUpdate(context, candidate);
    await macUpdateMessage({
      type: 'info',
      buttons: ['Reveal in Finder', 'Done'], cancelId: 1, defaultId: 0,
      message: 'Verified CryLo installer prepared',
      detail: 'Release: ' + staged.releaseTag + '\n' +
        'SHA-256: ' + staged.sha256 + '\n' +
        'Installer: ' + staged.stagedPath + '\n\n' +
        'CryLo has not opened the PKG, bypassed Gatekeeper, installed software, ' +
        'or advanced the accepted release sequence.'
    }).then(result => {
      if (result.response === 0) {
        // Finder reveals the file; it does not execute it or bypass Gatekeeper.
        shell.showItemInFolder(staged.stagedPath);
      }
    });
  } catch (error) {
    console.error('CryLo verified macOS update preparation failed:', error);
    await macUpdateMessage({
      type: 'error', buttons: ['OK'],
      message: 'CryLo could not authenticate the update',
      detail: 'No installer was executed or wallet data modified.\n' +
        String(error?.message || error)
    });
  } finally {
    macUpdateCheckInProgress = false;
  }
}

if (process.platform === 'darwin') {
  const template = [
    {
      label: 'CryLo Wallet',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Check for Verified Updates…',
          click: () => { void prepareInstalledMacWalletUpdate(); }
        },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ─── App lifecycle ────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler(
    (contents, permission, callback) => {
      const localWallet =
        mainWindow &&
        !mainWindow.isDestroyed() &&
        contents === mainWindow.webContents &&
        isWalletDocument(contents.getURL());

      // Only ordinary clipboard write is necessary for copying wallet
      // addresses. Never allow camera, microphone, geolocation or other
      // renderer permissions without an explicit security review.
      callback(Boolean(localWallet && permission === 'clipboard-sanitized-write'));
    }
  );
  createWindow();
});

app.on('window-all-closed', async () => {
  await shutdownBackendsSafely();
  app.quit();
});

let quitCleanupStarted = false;

app.on('before-quit', event => {
  if (quitCleanupStarted) {
    return;
  }

  quitCleanupStarted = true;
  event.preventDefault();

  shutdownBackendsSafely()
    .catch(error => {
      console.error(
        'Safe backend shutdown failed:',
        error
      );
    })
    .finally(() => {
      app.quit();
    });
});


let signalShutdownStarted = false;

async function handleProcessShutdownSignal(signal) {
  if (signalShutdownStarted) {
    return;
  }

  signalShutdownStarted = true;

  console.log(
    `Received ${signal}; stopping CryLo services safely.`
  );

  try {
    await shutdownBackendsSafely();
  } catch (error) {
    console.error(
      `Shutdown after ${signal} failed:`,
      error
    );
  } finally {
    /*
     * Exit directly after cleanup. Calling app.quit() here can
     * re-enter before-quit while the process is already handling
     * an operating-system termination signal.
     */
    process.exit(0);
  }
}

process.once('SIGTERM', () => {
  handleProcessShutdownSignal('SIGTERM');
});

process.once('SIGINT', () => {
  handleProcessShutdownSignal('SIGINT');
});

process.once('SIGHUP', () => {
  handleProcessShutdownSignal('SIGHUP');
});


app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// Only the wallet document may remain inside Electron. All other navigation
// is blocked; only separately validated HTTPS URLs may open in the OS browser.
app.on('web-contents-created', (_, contents) => {
  contents.on('will-navigate', (event, url) => {
    if (isWalletDocument(url)) return;
    event.preventDefault();
    if (mainWindow && contents === mainWindow.webContents) {
      openVerifiedExternalLink(url);
    }
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (mainWindow && contents === mainWindow.webContents &&
        isWalletDocument(contents.getURL())) {
      openVerifiedExternalLink(url);
    }
    return { action: 'deny' };
  });
});

async function getLatestGasEpoch(gm, walletAddress) {
  const count = Number(await gm.epochCount());

  if (!Number.isFinite(count) || count <= 0) {
    return {
      epochId: null,
      epoch: null,
      eligible: false,
      claimed: false
    };
  }

  for (
    let epochId = count;
    epochId >= Math.max(0, count - 25);
    epochId--
  ) {
    try {
      const epoch = await gm.epochs(epochId);

      const [eligible, claimed] = await Promise.all([
        gm.eligible(epochId, walletAddress),
        gm.claimed(epochId, walletAddress)
      ]);

      return {
        epochId,
        epoch,
        eligible: !!eligible,
        claimed: !!claimed
      };
    } catch (error) {
      if (isNexusRateLimit(error) || error.code !== 'CALL_EXCEPTION') throw error;
    }
  }

  return {
    epochId: null,
    epoch: null,
    eligible: false,
    claimed: false
  };
}

async function getClaimableGasEpoch(gm, walletAddress) {
  const count = Number(await gm.epochCount());

  if (!Number.isFinite(count) || count <= 0) {
    return null;
  }

  for (
    let epochId = count;
    epochId >= Math.max(0, count - 50);
    epochId--
  ) {
    try {
      const [eligible, claimed] = await Promise.all([
        gm.eligible(epochId, walletAddress),
        gm.claimed(epochId, walletAddress)
      ]);

      if (eligible && !claimed) {
        return epochId;
      }
    } catch (error) {
      if (isNexusRateLimit(error) || error.code !== 'CALL_EXCEPTION') throw error;
    }
  }

  return null;
}

/*
 * Lightweight native-gas balance lookup.
 *
 * This intentionally performs only provider.getBalance(). The complete
 * nexus-gas-status handler also queries registry state, GasManager policy,
 * treasury state, and gas epochs, so it is too slow for post-onboarding
 * balance detection.
 */
secureIpcHandle('nexus-native-gas-balance', async (_, linkedAddress) => {
  try {
    if (!ethers.isAddress(linkedAddress)) {
      return {
        ok: false,
        error: 'Invalid Nexus address'
      };
    }

    const runtime = await getNexusRuntimeConfig();
    const nativeBalance =
      await runtime.provider.getBalance(linkedAddress);

    return {
      ok: true,
      nativeGas: formatNexusGasUnits(nativeBalance)
    };
  } catch (e) {
    console.error('[nexus-native-gas-balance] failed', {
      message: e?.message,
      shortMessage: e?.shortMessage,
      reason: e?.reason,
      code: e?.code
    });

    return {
      ok: false,
      error:
        e?.shortMessage ||
        e?.reason ||
        e?.message ||
        String(e)
    };
  }
});


secureIpcHandle('nexus-gas-status', async (_, linkedAddress) => {
  try {
    if (!ethers.isAddress(linkedAddress)) {
      return {
        ok: false,
        error: 'Invalid Nexus address'
      };
    }

    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const gasArtifact = require('./src/abis/GasManager.json');
    const registryArtifact = require('./src/abis/WalletRegistry.json');

    const gm = new ethers.Contract(
      runtime.contracts.GasManager,
      gasArtifact.abi,
      provider
    );

    const registry = new ethers.Contract(
      runtime.contracts.WalletRegistry,
      registryArtifact.abi,
      provider
    );

    const [
      nativeBalance,
      starterGasAmount,
      lowGasThreshold,
      purchaseRateNativePerWcrylo,
      minimumTreasuryReserve,
      starterClaimed,
      lastActivityAt,
      registered,
      active,
      treasuryBalance,
      latest
    ] = await Promise.all([
      provider.getBalance(linkedAddress),
      gm.starterGasAmount(),
      gm.lowGasThreshold(),
      gm.purchaseRateNativePerWcrylo(),
      gm.minimumTreasuryReserve(),
      gm.starterGasClaimed(linkedAddress),
      registry.lastActivityAt(linkedAddress),
      registry.isRegistered(linkedAddress),
      registry.isActive(linkedAddress),
      provider.getBalance(runtime.contracts.GasTreasuryVault),
      getLatestGasEpoch(gm, linkedAddress)
    ]);

    let dailyGasAmount = 0n;

    if (latest.epoch) {
      dailyGasAmount =
        latest.epoch.amountPerWallet ??
        latest.epoch.gasAmountPerWallet ??
        latest.epoch.claimAmount ??
        latest.epoch[2] ??
        0n;
    }

    return {
      ok: true,
      nativeGas: formatNexusGasUnits(nativeBalance),
      dailyGasAmount: formatNexusGasUnits(dailyGasAmount),
      starterGasAmount: formatNexusGasUnits(starterGasAmount),
      lowGasThreshold: formatNexusGasUnits(lowGasThreshold),
      purchaseRateNativePerWcrylo:
        formatNexusGasUnits(purchaseRateNativePerWcrylo),
      minimumTreasuryReserve:
        formatNexusGasUnits(minimumTreasuryReserve),
      lastGasClaimAt: 0,
      lastActivityAt: Number(lastActivityAt),
      canClaim: latest.eligible && !latest.claimed,
      vaultBalance: formatNexusGasUnits(treasuryBalance),
      starterGasClaimed: !!starterClaimed,
      registered: !!registered,
      active: !!active,
      epochId: latest.epochId
    };
  } catch (e) {
    console.error('[nexus-gas-status] failed', {
      message: e?.message,
      shortMessage: e?.shortMessage,
      reason: e?.reason,
      code: e?.code
    });

    return {
      ok: false,
      error: e?.shortMessage || e?.reason || e?.message || String(e)
    };
  }
});

secureIpcHandle('nexus-claim-daily-gas', async (_, walletName, cryloAddress) => {
  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const gasArtifact = require('./src/abis/GasManager.json');

    const gm = new ethers.Contract(
      runtime.contracts.GasManager,
      gasArtifact.abi,
      wallet
    );

    const epochId = await getClaimableGasEpoch(
      gm,
      wallet.address
    );

    if (epochId === null) {
      return {
        ok: false,
        error: 'No eligible unclaimed gas epoch is currently available.'
      };
    }

    const nonce = await provider.getTransactionCount(
      wallet.address,
      'pending'
    );

    const tx = await gm.claimGas(
      epochId,
      { nonce }
    );

    const receipt = await tx.wait();

    return {
      ok: true,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
      epochId
    };
  } catch (e) {
    return {
      ok: false,
      error: e.shortMessage || e.reason || e.message
    };
  }
});

secureIpcHandle('nexus-buy-gas-wcrylo', async (_, amountText, walletName, cryloAddress) => {
  let stage = 'initialization';

  try {
    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;

    const wallet = loadBoundNexusWallet(
      walletName,
      cryloAddress
    ).connect(provider);

    const tokenArtifact =
      require('./src/abis/WrappedCryLo.json');

    const gasArtifact =
      require('./src/abis/GasManager.json');

    const token = new ethers.Contract(
      runtime.contracts.wCryLo,
      tokenArtifact.abi,
      wallet
    );

    const gm = new ethers.Contract(
      runtime.contracts.GasManager,
      gasArtifact.abi,
      wallet
    );

    const amount = parseWcryloUnits(amountText);

    if (amount <= 0n) {
      throw new Error('Gas purchase amount must be greater than zero');
    }

    const [
      nativeBalance,
      tokenBalance,
      currentAllowance
    ] = await Promise.all([
      provider.getBalance(wallet.address),
      token.balanceOf(wallet.address),
      token.allowance(
        wallet.address,
        runtime.contracts.GasManager
      )
    ]);

    if (tokenBalance < amount) {
      throw new Error(
        `Insufficient wCryLo. Available: ${formatWcryloUnits(tokenBalance)}`
      );
    }

    let nonce = await provider.getTransactionCount(
      wallet.address,
      'pending'
    );

    let approvalHash = null;

    if (currentAllowance < amount) {
      stage = 'approval estimation';

      const approvalGas =
        await token.approve.estimateGas(
          runtime.contracts.GasManager,
          amount,
          { nonce }
        );

      const feeData = await provider.getFeeData();
      const gasPrice =
        feeData.maxFeePerGas ||
        feeData.gasPrice ||
        0n;

      const estimatedApprovalCost =
        approvalGas * gasPrice;

      if (
        estimatedApprovalCost > 0n &&
        nativeBalance < estimatedApprovalCost
      ) {
        return {
          ok: false,
          stage,
          stranded: true,
          nativeBalance:
            ethers.formatEther(nativeBalance),
          estimatedApprovalCost:
            ethers.formatEther(estimatedApprovalCost),
          error:
            'Native CRYLO balance is too low to authorize the gas purchase.'
        };
      }

      stage = 'approval submission';

      const approvalTx = await token.approve(
        runtime.contracts.GasManager,
        amount,
        { nonce }
      );

      approvalHash = approvalTx.hash;

      stage = 'approval confirmation';
      await approvalTx.wait();
      nonce++;
    }

    stage = 'purchase estimation';

    const purchaseGas =
      await gm.buyGasWithWcrylo.estimateGas(
        amount,
        { nonce }
      );

    const feeData = await provider.getFeeData();
    const gasPrice =
      feeData.maxFeePerGas ||
      feeData.gasPrice ||
      0n;

    const estimatedPurchaseCost =
      purchaseGas * gasPrice;

    const balanceBeforePurchase =
      await provider.getBalance(wallet.address);

    if (
      estimatedPurchaseCost > 0n &&
      balanceBeforePurchase <
        estimatedPurchaseCost
    ) {
      return {
        ok: false,
        stage,
        stranded: true,
        approvalHash,
        nativeBalance:
          ethers.formatEther(balanceBeforePurchase),
        estimatedPurchaseCost:
          ethers.formatEther(estimatedPurchaseCost),
        error:
          'Native CRYLO balance is too low to submit the gas purchase.'
      };
    }

    stage = 'purchase submission';

    const tx = await gm.buyGasWithWcrylo(
      amount,
      { nonce }
    );

    stage = 'purchase confirmation';

    const receipt = await tx.wait();

    return {
      ok: true,
      txHash: tx.hash,
      approvalHash,
      blockNumber: receipt.blockNumber
    };
  } catch (e) {
    return {
      ok: false,
      stage,
      error:
        e?.shortMessage ||
        e?.reason ||
        e?.message ||
        String(e)
    };
  }
});

secureIpcHandle('nexus-transactions', async (_, linkedAddress) => {
  try {
    if (!ethers.isAddress(linkedAddress)) {
      return { ok: false, error: 'Invalid Nexus address' };
    }

    const runtime = await getNexusRuntimeConfig();
    const provider = runtime.provider;
    const contracts = runtime.contracts;
    const user = ethers.getAddress(linkedAddress);

    const latest = await provider.getBlockNumber();
    const fromBlock = Math.max(0, latest - 50000);

    const wcrylo = contracts.wCryLo;
    const gasManager = contracts.GasManager;
    const staking = contracts.Staking;
    const nodeStaking = contracts.NodeStaking;

    const erc20Iface = new ethers.Interface([
      'event Transfer(address indexed from,address indexed to,uint256 value)'
    ]);

    const gasIface = new ethers.Interface([
      'event GasClaimed(uint256 indexed epochId,address indexed wallet,uint256 amount)',
      'event GasPurchased(address indexed wallet,uint256 wCryLoAmount,uint256 cryloGasAmount)',
      'event StarterGasSent(address indexed wallet,uint256 amount)'
    ]);
    const stakingIface = new ethers.Interface([
      'event Staked(address indexed user,uint256 amount)',
      'event Unstaked(address indexed user,uint256 amount)'
    ]);
    const nodeIface = new ethers.Interface([
      'event NodeRegistered(address indexed account,uint8 tier,uint256 amount)',
      'event NodeUnregistered(address indexed account,uint256 amount)',
      'event NodeActivationRenewed(address indexed account,uint64 activatedAt,uint64 expiresAt)'
    ]);
    const rewardIface = new ethers.Interface([
      'event RewardClaimed(address indexed account,uint256 amount)'
    ]);
    const zeroTopicUser = ethers.zeroPadValue(user, 32);
    const logs = [];
    async function safeLogs(filter, parser, label) {
      try {
        const found = await provider.getLogs(filter);
        for (const log of found) {
          try { logs.push({ log, parsed: parser.parseLog(log), label }); }
          catch (_) {}
        }
      } catch (error) {
        console.warn('Nexus history query unavailable for', label, error?.message);
        throw error;
      }
    }

    await safeLogs({
      address: wcrylo, fromBlock, toBlock: latest,
      topics: [erc20Iface.getEvent('Transfer').topicHash, zeroTopicUser]
    }, erc20Iface, 'wCryLo Sent');
    await safeLogs({
      address: wcrylo, fromBlock, toBlock: latest,
      topics: [erc20Iface.getEvent('Transfer').topicHash, null, zeroTopicUser]
    }, erc20Iface, 'wCryLo Received');

    for (const eventName of ['GasPurchased', 'StarterGasSent']) {
      await safeLogs({ address: gasManager, fromBlock, toBlock: latest,
        topics: [gasIface.getEvent(eventName).topicHash, zeroTopicUser]
      }, gasIface, eventName);
    }
    await safeLogs({address:gasManager,fromBlock,toBlock:latest,
      topics:[gasIface.getEvent('GasClaimed').topicHash,null,zeroTopicUser]
    },gasIface,'GasClaimed');

    for (const eventName of ['Staked', 'Unstaked']) {
      await safeLogs({ address: staking, fromBlock, toBlock: latest,
        topics: [stakingIface.getEvent(eventName).topicHash, zeroTopicUser]
      }, stakingIface, eventName);
    }
    for (const eventName of ['NodeRegistered','NodeUnregistered','NodeActivationRenewed']) {
      await safeLogs({ address: nodeStaking, fromBlock, toBlock: latest,
        topics: [nodeIface.getEvent(eventName).topicHash, zeroTopicUser]
      }, nodeIface, eventName);
    }
    if (contracts.RewardVault) {
      await safeLogs({address:contracts.RewardVault,fromBlock,toBlock:latest,
        topics:[rewardIface.getEvent('RewardClaimed').topicHash,zeroTopicUser]
      },rewardIface,'RewardClaimed');
    }

    const bridgeIface = new ethers.Interface([
      'event MintedFromCryLo(bytes32 indexed depositId,address indexed to,uint256 amount,uint8 intent)',
      'event BurnedForCryLo(bytes32 indexed burnId,address indexed from,string cryloAddress,uint256 amount)',
      'event CryLoReleaseCompleted(bytes32 indexed burnId,address indexed nexusAddress,string cryloAddress,uint256 amount,string cryloTxHash)'
    ]);
    for (const eventName of ['MintedFromCryLo','BurnedForCryLo','CryLoReleaseCompleted']) {
      await safeLogs({address:contracts.BridgeManager,fromBlock,toBlock:latest,
        topics:[bridgeIface.getEvent(eventName).topicHash,null,zeroTopicUser]
      },bridgeIface,eventName);
    }

    const txs = [];
    const historyBlocks = new Map();

    for (const item of logs) {
      if (!historyBlocks.has(item.log.blockNumber)) {
        historyBlocks.set(item.log.blockNumber, await provider.getBlock(item.log.blockNumber));
      }
      const block = historyBlocks.get(item.log.blockNumber);
      const p = item.parsed;
      let amount = '';

      if (p.name === 'Transfer') {
        amount = formatWcryloUnits(p.args.value) + ' wCryLo';
      } else if (['MintedFromCryLo', 'BurnedForCryLo', 'CryLoReleaseCompleted'].includes(p.name)) {
        amount = formatWcryloUnits(p.args.amount) + ' wCryLo';
      } else if (p.args.amount != null) {
        if (p.name === 'GasClaimed' || p.name === 'StarterGasSent') {
          amount = formatNexusGasUnits(p.args.amount) + ' CRYLO';
        } else {
          amount = formatWcryloUnits(p.args.amount) + ' wCryLo';
        }
      } else if (p.args.wCryLoAmount != null) {
        amount =
          formatWcryloUnits(p.args.wCryLoAmount) +
          ' wCryLo → ' +
          formatNexusGasUnits(p.args.cryloGasAmount) +
          ' CRYLO';
      }

      txs.push({
        type: p.name === 'Transfer' ? item.label : p.name,
        hash: item.log.transactionHash,
        blockNumber: item.log.blockNumber,
        timestamp: block?.timestamp || 0,
        amount,
        address: item.log.address
      });
    }

    txs.sort((a, b) => b.blockNumber - a.blockNumber);

    return { ok: true, latest, fromBlock, transactions: txs.slice(0, 100) };
  } catch (e) {
    const message = [e?.shortMessage, e?.reason, e?.message, e?.info?.responseStatus,
      e?.info?.error?.message, e?.status].filter(Boolean).join(' ');
    return { ok: false, error: /429|too many requests|rate.?limit/i.test(message)
      ? 'Nexus rate limited (429)' : 'Nexus transaction history unavailable' };
  }
});


