'use strict';

// ─── Constants ────────────────────────────────────────────────────────────────
const CRYLO_DECIMALS = 11;
const wCryLo_DECIMALS = 11;
const COIN = 100000000000; // 10^11 atomic units = 1 CryLo/wCryLo

// Nexus action estimates are client-side UX values.
// Economic policy is read live from GasManager.
const NEXUS_GAS_ESTIMATES = Object.freeze({
  // Everyday Nexus activity
  bridgeRelease: 0.006,
  nftPurchase: 0.006,
  staking: 0.006,
  unstaking: 0.006,
  claimStakingRewards: 0.006,
  standardAction: 0.006,

  // All node administration
  nodeRegistration: 0.015,
  nodeDeregistration: 0.015,
  claimNodeRewards: 0.015,
  nodeAction: 0.015,

  // NFT lifecycle
  nftBuyback: 0.050,
  nftBurn: 0.001,

  defaultAction: 0.006
});

const NEXUS_GAS_PURCHASE_MIN_WCRYLO = 0.5;

//  CryLo vesting tier unlock delays (in blocks, relative to coinbase height)
const VESTING_TIERS = [
  { tier: 1, delay: 0,     label: 'Instant Miner', cls: 't1' },
  { tier: 2, delay: 18514, label: '45-Day Vested', cls: 't2' }
];

// ─── App state ────────────────────────────────────────────────────────────────
const State = {
  ready: false,
  walletOpen: false,
  walletName: '',
  currentHeight: 0,
  activeTab: 'transactions',
  refreshTimer: null,
  blockPoller: null,
  address: '',
  unlockedBalance: 0,
  miningActive: false,
  miningStatusTimer: null,
  miningStartHeight: null,
  gasPolicy: null
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmtDecimalAmount(value, places = 4) {
  const n = Number(value);
  if (!Number.isFinite(n)) return (0).toFixed(places);
  return n.toFixed(places);
}

function decimalToAtomic(amountText, decimals, unitName) {
  const raw = String(amountText || '').trim();
  if (!raw || Number(raw) <= 0) throw new Error(`Enter a valid ${unitName} amount.`);
  if (!/^\d+(?:\.\d+)?$/.test(raw)) throw new Error(`Invalid ${unitName} amount.`);

  const [whole, fracRaw = ''] = raw.split('.');
  if (fracRaw.length > decimals) {
    throw new Error(`${unitName} supports at most ${decimals} decimal places.`);
  }

  const frac = fracRaw.padEnd(decimals, '0');
  return (BigInt(whole) * (10n ** BigInt(decimals)) + BigInt(frac || '0')).toString();
}

function fmt(atomic) {
  // Format atomic units →  CryLo string with 4 decimal places
  if (atomic == null || isNaN(atomic)) return '0.0000';
  const val = Number(atomic) / COIN;
  return val.toFixed(4);
}

function fmtFull(atomic) {
  if (atomic == null || isNaN(atomic)) return '0.000000000000';
  return (Number(atomic) / COIN).toFixed(12);
}

function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString();
}

function shortTxid(txid) {
  if (!txid) return '—';
  return txid.slice(0, 8) + '...' + txid.slice(-8);
}

function el(id) { return document.getElementById(id); }

// ─── Toast ────────────────────────────────────────────────────────────────────
function toast(message, type = 'info', ms = 4000) {
  const container = el('toast-container');
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  t.textContent = message;
  container.appendChild(t);
  setTimeout(() => { t.remove(); }, ms);
}

// ─── Startup ──────────────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  setupPasswordEnterSubmit();
  // Listen for startup status from main process
  window.crylo.onStartupStatus(({ state, message }) => {
    el('splash-msg').textContent = message;

    if (state === 'ready') {
      State.ready = true;
      // Small delay so the "ready" message is visible briefly
      setTimeout(showSetupOrMain, 600);
    } else if (state === 'error') {
      el('splash-error').textContent = message;
      el('splash-error').classList.remove('hidden');
      el('splash-progress').style.animation = 'none';
      el('splash-progress').style.background = 'var(--danger)';
      el('splash-progress').style.width = '100%';
    }
  });

  // Daemon/wallet-rpc crash notifications
  window.crylo.onDaemonExit((code) => {
    if (code !== 0 && code !== null) {
      toast(`Daemon process exited (code ${code}). Please restart the app.`, 'error', 0);
    }
  });

  window.crylo.onWalletRpcExit((code) => {
    if (code !== 0 && code !== null) {
      toast(`Wallet RPC exited (code ${code}). Please restart the app.`, 'error', 0);
    }
  });
});

async function showSetupOrMain() {
  // Check if any wallets already exist
  const res = await window.crylo.listWallets();
  const wallets = res.ok ? res.wallets : [];

  hideSplash();
  if (wallets.length > 0) {
    showSetup(); // Show setup but with populated open list
  } else {
    showSetup();
  }
}

function hideSplash() {
  el('splash').classList.add('hidden');
}

function showSetup() {
  el('setup-screen').classList.remove('hidden');
  el('main-screen').classList.add('hidden');
  // Reset to cards view
  backToSetupCards();
  // Pre-load wallet list for the open form
  loadWalletList();
}

// ─── Setup screen ─────────────────────────────────────────────────────────────
function backToSetupCards() {
  const setupScreen = el('setup-screen');
  const setupCards = el('setup-cards');

  if (setupScreen) {
    setupScreen.classList.remove('hidden');
    setupScreen.style.display = '';
  }

  if (setupCards) {
    setupCards.classList.remove('hidden');
    setupCards.style.display = '';
  }

  ['form-create', 'form-open', 'form-restore'].forEach(id => {
    const form = el(id);
    if (!form) return;

    form.classList.add('hidden');
    form.style.display = 'none';
  });
}

function showSetupForm(type) {
  const setupScreen = el('setup-screen');
  const setupCards = el('setup-cards');
  const targetForm = el(`form-${type}`);

  if (setupScreen) {
    setupScreen.classList.remove('hidden');
    setupScreen.style.display = '';
  }

  if (setupCards) {
    setupCards.classList.add('hidden');
    setupCards.style.display = 'none';
  }

  ['form-create', 'form-open', 'form-restore'].forEach(id => {
    const form = el(id);
    if (!form) return;

    form.classList.add('hidden');
    form.style.display = 'none';
  });

  if (targetForm) {
    targetForm.classList.remove('hidden');
    targetForm.style.display = '';
  }

  if (type === 'create') {
    el('create-seed-section').classList.add('hidden');
    el('create-btn').classList.remove('hidden');
    el('create-continue-btn').classList.add('hidden');
  }
}

async function loadWalletList() {
  const res = await window.crylo.listWallets();
  const sel = el('open-select');
  sel.innerHTML = '';
  if (!res.ok || res.wallets.length === 0) {
    sel.innerHTML = '<option value="">No wallets found</option>';
    if (openBtn) openBtn.disabled = false;
    if (openLoading) openLoading.classList.add('hidden');
    return;
  }
  res.wallets.forEach(w => {
    const opt = document.createElement('option');
    opt.value = w;
    opt.textContent = w;
    sel.appendChild(opt);
  });
}



// ─── Password field UX helpers ───────────────────────────────────────────────
function markPasswordInvalid(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return;

  input.style.border = '2px solid #ff4d4d';
  input.style.boxShadow = '0 0 0 2px rgba(255, 77, 77, 0.25)';
  input.focus();
}

function clearPasswordInvalid(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return;

  input.style.border = '';
  input.style.boxShadow = '';
}

function setupPasswordEnterSubmit() {
  ['create-pass', 'create-pass2', 'open-pass', 'restore-pass'].forEach((id) => {
    const input = document.getElementById(id);
    if (!input) return;

    input.addEventListener('input', () => clearPasswordInvalid(id));

    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();

      if (id === 'create-pass' || id === 'create-pass2') {
        createWallet();
      } else if (id === 'open-pass') {
        openWallet();
      } else if (id === 'restore-pass') {
        restoreWallet();
      }
    });
  });
}

async function createWallet() {
  const name = el('create-name').value.trim();
  const pass  = el('create-pass').value;
  const pass2 = el('create-pass2').value;

  if (!name)           return toast('Please enter a wallet name.', 'error');
  if (!/^[a-zA-Z0-9_\-]+$/.test(name))
                       return toast('Name: use only letters, numbers, - or _', 'error');
  if (pass !== pass2)  return toast('Passwords do not match.', 'error');

  el('create-btn').disabled = true;
  el('create-btn').textContent = 'Creating...';

  // Close any currently open wallet first (ignore error if none open)
  await window.crylo.walletRpc('close_wallet', { autosave_current: false }).catch(() => {});

  const res = await window.crylo.walletRpc('create_wallet', {
    filename: name,
    password: pass,
    language: 'English'
  }, 60000);

  if (!res.ok) {
    el('create-btn').disabled = false;
    el('create-btn').textContent = 'Create Wallet';
    return toast(`Failed: ${res.error}`, 'error');
  }
  // create_wallet already opens the wallet internally - no need to call open_wallet

  // Get mnemonic seed
  const seedRes = await window.crylo.walletRpc('query_key', { key_type: 'mnemonic' });
  const seed = seedRes.ok ? seedRes.result.key : '(could not retrieve seed – open the wallet and use "query_key mnemonic" in CLI)';

  el('create-seed-display').textContent = seed;
  el('create-seed-section').classList.remove('hidden');
  el('create-btn').classList.add('hidden');
  el('create-continue-btn').classList.remove('hidden');

  State.walletName = name;
  State.address = '';
  State.nexusAddress = '';
  clearNexusUiForWalletSwitch();
  await refreshWalletList();
  toast('Wallet created! Save your seed phrase now.', 'success');
}


function setOpenWalletLoading(isLoading) {
  const openBtn = document.getElementById('open-wallet-btn');
  const openLoading = document.getElementById('open-wallet-loading');

  if (openBtn) openBtn.disabled = !!isLoading;
  if (openLoading) {
    openLoading.classList.toggle('hidden', !isLoading);
  }
}


async function openWallet() {
  setOpenWalletLoading(true);
  const name = el('open-select').value;
  const pass = el('open-pass').value;
  if (!pass) { setOpenWalletLoading(false); markPasswordInvalid('open-pass'); return; }

  if (!name) { setOpenWalletLoading(false); return toast('Please select a wallet.', 'error'); }

  // Close any currently open wallet first (ignore error if none open)
  await window.crylo.walletRpc('close_wallet', { autosave_current: false }).catch(() => {});

  const res = await window.crylo.walletRpc('open_wallet', {
    filename: name,
    password: pass
  }, 30000);

  if (!res.ok) {
    setOpenWalletLoading(false);

    markPasswordInvalid('open-pass');

    console.error(
      'open_wallet failed:',
      res
    );

    toast(
      `Wallet RPC: ${res.error || 'Unknown error'}`,
      'error',
      10000
    );

    return;
  }

  State.walletName = name;
  State.address = '';
  State.nexusAddress = '';
  clearNexusUiForWalletSwitch();
  State.address = '';
  openMainScreen();
}

async function restoreWallet() {
  const name   = el('restore-name').value.trim();
  const seed   = el('restore-seed').value.trim();
  const height = parseInt(el('restore-height').value, 10) || 0;
  const pass   = el('restore-pass').value;

  if (!name) return toast('Please enter a wallet name.', 'error');
  if (!seed) return toast('Please enter your seed phrase.', 'error');
  if (seed.split(/\s+/).length !== 25) return toast('Seed must be exactly 25 words.', 'error');

  const res = await window.crylo.walletRpc('restore_deterministic_wallet', {
    filename: name,
    seed: seed,
    password: pass,
    restore_height: height,
    language: 'English',
    autosave_current: true
  }, 60000);

  if (!res.ok) return toast(`Failed: ${res.error}`, 'error');

  State.walletName = name;
  State.address = '';
  State.nexusAddress = '';
  clearNexusUiForWalletSwitch();
  await refreshWalletList();
  toast('Wallet restored successfully!', 'success');
  openMainScreen();
}

// ─── Main screen ──────────────────────────────────────────────────────────────
function openMainScreen() {
  const setupScreen = el('setup-screen');
  const mainScreen = el('main-screen');

  /*
   * Wallet switching may set inline display values while
   * navigating to the login form. Always clear those values
   * when opening the active wallet screen again.
   */
  if (setupScreen) {
    setupScreen.classList.add('hidden');
    setupScreen.style.display = 'none';
  }

  if (mainScreen) {
    mainScreen.classList.remove('hidden');
    mainScreen.style.display = '';
  }

  el('topbar-wallet-name').textContent = State.walletName;

  // Initial data load - poll a few times to let wallet finish scanning
  let initAttempts = 0;
  async function initialLoad() {
    await refreshAll();
    initAttempts++;
    if (initAttempts < 5) setTimeout(initialLoad, 2000);
  }
  initialLoad();

  // Auto-refresh every 30s
  if (State.refreshTimer) clearInterval(State.refreshTimer);
  State.refreshTimer = setInterval(refreshAll, 30000);

  // Refresh on new block - poll daemon height every 10s
  if (State.blockPoller) clearInterval(State.blockPoller);
  State.blockPoller = setInterval(async () => {
    const res = await window.crylo.daemonRpc('get_info');
    if (!res.ok) return;
    const newHeight = res.result.height || 0;
    if (newHeight > State.currentHeight) {
      State.currentHeight = newHeight;
      await refreshAll();
    }
  }, 10000);
}

let nexusRefreshPromise = null;
let nexusNodeAuthorizationInProgress = false;

async function refreshNexusDashboard() {
  if (nexusNodeAuthorizationInProgress) {
    return { ok: true, deferred: true, results: [] };
  }
  // Prevent the timer, button, and transaction handlers from launching
  // overlapping Nexus refreshes.
  if (nexusRefreshPromise) {
    return nexusRefreshPromise;
  }

  nexusRefreshPromise = (async () => {
    const refreshTasks = [
      ['native CRYLO gas', State.activeTab === 'nexus'
        ? refreshNexusGasStatus : refreshNexusNativeGasBalance],
      ['wCryLo balance', refreshNexusWcryloBalance],
      ['staked balance', refreshNexusStakedBalance]
    ];
    if (State.activeTab === 'nexus') {
      refreshTasks.push(['pending rewards', refreshNexusPendingRewards]);
    }
    if (State.activeTab === 'nexusNodes') {
      refreshTasks.push(['node status', refreshNexusNodeStatus]);
    }

    if (State.activeTab === 'nexusTx' && document.getElementById('nexus-tx-list')) {
      refreshTasks.push(['Nexus transactions', loadNexusTransactions]);
    }

    if (
      State.activeTab === 'nexusNfts' &&
      document.getElementById('nexus-nft-list') &&
      getLinkedNexusAddress()
    ) {
      refreshTasks.push(['Nexus NFTs and buyback', loadNexusBuyback]);
    }

    const results = await Promise.allSettled(
      refreshTasks.map(([, refreshFn]) => refreshFn())
    );

    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        console.error(
          `Nexus refresh failed for ${refreshTasks[index][0]}:`,
          result.reason
        );
      }
    });

    return {
      ok: results.every(result => result.status === 'fulfilled'),
      results
    };
  })();

  try {
    return await nexusRefreshPromise;
  } finally {
    nexusRefreshPromise = null;
  }
}

function scheduleNexusDashboardRefresh(delayMs = 5000) {
  setTimeout(() => {
    refreshNexusDashboard().catch(err => {
      console.error('Delayed Nexus dashboard refresh failed:', err);
    });
  }, delayMs);
}

async function refreshAll() {
  await Promise.allSettled([
    updateSyncStatus(),
    updateBalance(),
    refreshNexusDashboard(),
    refreshActiveTab()
  ]);
}

async function refreshActiveTab() {
  if (State.activeTab === 'transactions') await loadTransactions();
  else if (State.activeTab === 'vesting')  await loadVesting();
  else if (State.activeTab === 'receive')  await loadAddress();
}

// ─── Sync status ──────────────────────────────────────────────────────────────
async function updateSyncStatus() {
  const res = await window.crylo.daemonRpc('get_info');
  if (!res.ok) {
    el('sync-dot').className = 'sync-dot offline';
    el('sync-label').textContent = 'Daemon offline';
    return;
  }
  const info = res.result;
  State.currentHeight = info.height || 0;

  el('sb-height').textContent = (info.height || 0).toLocaleString();
  el('sb-peers').textContent  = (info.outgoing_connections_count || 0) + '/' + (info.incoming_connections_count || 0);

  // NetHR based on the last 10 blocks
  if (info.height > 10) {
    try {
      const rangeRes = await window.crylo.daemonRpc('get_block_headers_range', {
        start_height: info.height - 11,
        end_height:   info.height - 1
      });
      if (rangeRes.ok && rangeRes.result.headers && rangeRes.result.headers.length >= 2) {
        const headers = rangeRes.result.headers;
        const newest  = headers[headers.length - 1];
        const oldest  = headers[0];
        const avgTime = (newest.timestamp - oldest.timestamp) / (headers.length - 1);
        if (avgTime > 0) {
          const hr = newest.difficulty / avgTime;
          el('sb-nethr').textContent = fmtHashrate(hr);
        }
      }
    } catch (_) {
      // fallback: difficulty / target
      if (info.difficulty) {
        el('sb-nethr').textContent = fmtHashrate(info.difficulty / 210);
      }
    }
  } else if (info.difficulty) {
    el('sb-nethr').textContent = fmtHashrate(info.difficulty / 210);
  }

    const height = info.height || 0;
    const target = info.target_height || 0;

    el('sync-dot').className = 'sync-dot synced';

    if (target > height) {
      const netPct = Math.floor((height / target) * 100);

      el('sync-label').textContent =
        `Wallet Synced 100% · ${height.toLocaleString()} blocks`;
    } else {
      el('sync-label').textContent =
        `Wallet Synced · ${height.toLocaleString()} blocks`;
    }
}

function fmtHashrate(hr) {
  if (hr >= 1e9)  return (hr / 1e9).toFixed(2)  + ' GH/s';
  if (hr >= 1e6)  return (hr / 1e6).toFixed(2)  + ' MH/s';
  if (hr >= 1e3)  return (hr / 1e3).toFixed(2)  + ' KH/s';
  return hr.toFixed(0) + ' H/s';
}

function fmtDuration(seconds) {
  seconds = Math.max(0, Number(seconds) || 0);

  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${Math.floor(seconds)}s`;
}


async function getMinedSplitBalances() {
  const res = await window.crylo.walletRpc('get_transfers', { in: true });
  const r = res.result?.result || res.result || {};
  const txs = r.in || [];

  let instant = 0;
  let vested = 0;

  for (const tx of txs) {
    if (tx.type !== 'block') continue;

    const amounts = Array.isArray(tx.amounts) ? tx.amounts.map(Number) : [];
    if (amounts.length >= 2) {
      instant += amounts[0];
      vested += amounts[1];
    } else {
      const amount = Number(tx.amount || 0);
      const half = Math.floor(amount / 2);
      instant += half;
      vested += amount - half;
    }
  }

  return {
    found: (instant + vested) > 0,
    total: instant + vested,
    unlocked: instant,
    locked: vested
  };
}

// ─── Balance ──────────────────────────────────────────────────────────────────
async function updateBalance() {
  const res = await window.crylo.walletRpc('get_balance', { account_index: 0 });


  if (!res.ok) return;

  const r = res.result?.result || res.result || {};

  let total = Number(r.balance || 0);
  let unlocked = Number(r.unlocked_balance || 0);
  let locked = Math.max(0, total - unlocked);

  el('bal-total').innerHTML =
    `${fmt(total)}<span class="balance-unit"> CryLo</span>`;

  el('bal-unlocked').innerHTML =
    `${fmt(unlocked)}<span class="balance-unit"> CryLo</span>`;

  el('bal-locked').innerHTML =
    `${fmt(locked)}<span class="balance-unit"> CryLo</span>`;

  const maxSendLabel = el('send-max-label');
  const lockedInfo = el('send-locked-info');

  if (maxSendLabel)
    maxSendLabel.textContent = `Available: ${fmt(unlocked)} CryLo`;

  if (lockedInfo) {
    if (locked > 0) {
      const btu = r.blocks_to_unlock || 0;

      if (btu > 0 && btu <= 4) {
        lockedInfo.textContent =
          `⏳ ${fmt(locked)} CryLo locked — waiting confirmations (~${btu} blocks)`;
      } else if (btu > 4) {
        lockedInfo.textContent =
          `🔒 ${fmt(locked)} CryLo in vesting (${btu} blocks remaining)`;
      } else {
        lockedInfo.textContent =
          `🔒 ${fmt(locked)} CryLo locked`;
      }

      lockedInfo.classList.remove('hidden');
    } else {
      lockedInfo.classList.add('hidden');
    }
  }

  State.unlockedBalance = unlocked;
}

// ─── Address ──────────────────────────────────────────────────────────────────
async function loadAddress() {
  const res = await window.crylo.walletRpc('get_address', { account_index: 0 });
  if (!res.ok || !res.result || !res.result.address) return;

  const newAddress = res.result.address;
  const changed = State.address !== newAddress;

  State.address = newAddress;
  el('receive-address').textContent = State.address;

  if (changed) {
    clearNexusUiForWalletSwitch();
  }

  await loadSavedNexusLinkedAddress();
  await refreshNexusDashboard();
}

function copyAddress() {
  if (!State.address) return;
  navigator.clipboard.writeText(State.address).then(() => {
    toast('Address copied!', 'success', 2000);
  });
}

function copyPaymentRequest() {
  const amount = el('req-amount').value;
  if (!State.address) return toast('Address not loaded.', 'error');
  const req = amount
    ? `crylo:${State.address}?tx_amount=${amount}`
    : State.address;
  navigator.clipboard.writeText(req).then(() => {
    toast('Payment request copied!', 'success', 2000);
  });
}

// ─── Transactions ─────────────────────────────────────────────────────────────
async function loadTransactions() {
  const container = el('tx-list-container');
  container.innerHTML = '<div class="loading-row"><div class="spinner"></div> Loading transactions...</div>';

  const res = await window.crylo.walletRpc('get_transfers', {
    in: true,
    out: true,
    pending: true,
    failed: false,
    pool: true,
    coinbase: true
  });

  if (!res.ok) {
    container.innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div>${res.error}</div>`;
    return;
  }

  // Merge all transfer arrays
  // r.pending = outgoing unconfirmed (sent but not yet in a block)
  // r.pool    = incoming unconfirmed
  // r.out     = outgoing confirmed
  // r.in      = incoming confirmed
  const r = res.result;
  let txs = [
    ...(r.in      || []),
    ...(r.out     || []),
    ...(r.pool    || []),
    ...(r.pending || [])
  ];

  if (txs.length === 0) {
    container.innerHTML = `<div class="empty-state"><div class="empty-icon">📭</div>No transactions yet</div>`;
    return;
  }

  // Sort: pending (height=0) first, then by height desc
  txs.sort((a, b) => {
    const ha = a.height || 0;
    const hb = b.height || 0;
    if (ha === 0 && hb !== 0) return -1;
    if (hb === 0 && ha !== 0) return 1;
    return hb - ha;
  });

  // Detect change: outgoing TX txids
  const outTxids = new Set(txs.filter(t => t.type === 'out').map(t => t.txid));

  const list = document.createElement('div');
  list.className = 'tx-list';

  txs.forEach(tx => {
    const isMined   = tx.type === 'block';
    const isOut     = tx.type === 'out' || tx.type === 'pending';
    const isPending = !tx.height || tx.height === 0;
    // Change = incoming TX with same txid as an outgoing TX
    const isChange  = tx.type === 'in' && outTxids.has(tx.txid);

    const icon   = isMined ? '⛏' : (isOut ? '↑' : (isChange ? '↩' : '↓'));
    const cls    = isMined ? 'block' : (isOut ? 'out' : 'in');
    const amtCls = isMined ? 'mined' : (isOut ? 'negative' : 'positive');
    const amtSign = isOut ? '-' : '+';

    const isLocked = tx.locked || false;

    let statusBadge = '';
    if (isPending && !isMined) {
      statusBadge = '<div class="tx-locked-badge" style="background:rgba(110,69,226,0.2);color:#a78bfa">⏳ Pending</div>';
    } else if (isChange) {
      statusBadge = '<div class="tx-locked-badge" style="background:rgba(79,195,247,0.1);color:#4fc3f7">↩ Change</div>';
    } else if (isLocked) {
      statusBadge = '<div class="tx-locked-badge">🔒 locked</div>';
    }

    const item = document.createElement('div');
    item.className = 'tx-item';
    item.innerHTML = `
      <div class="tx-type-badge ${cls}">${icon}</div>
      <div class="tx-info">
        <div class="tx-txid">${tx.txid || '(pending)'}</div>
        <div class="tx-meta">
          ${isPending ? '<span style="color:var(--accent)">⏳ Unconfirmed</span>' : `Block ${(tx.height||0).toLocaleString()}`} · 
          ${fmtDate(tx.timestamp)}
          ${tx.confirmations != null && !isPending ? ` · ${tx.confirmations} conf` : ''}
        </div>
      </div>
      ${statusBadge}
      <div class="tx-amount ${amtCls}">${amtSign}${fmt(tx.amount)}  CryLo</div>
    `;
    item.title = `TXID: ${tx.txid}\nAmount: ${fmtFull(tx.amount)}  CryLo\nUnlock: ${tx.unlock_time || 0}`;
    list.appendChild(item);
  });

  container.innerHTML = '';
  container.appendChild(list);
}

// ─── Send ─────────────────────────────────────────────────────────────────────
async function sendTx() {
  const addr       = el('send-addr').value.trim();
  const amountText = el('send-amount').value.trim();
  const pid        = el('send-pid').value.trim();
  const note       = el('send-note').value.trim();
  let amountAtomic;

  if (!addr) return toast('Please enter a recipient address.', 'error');

  try {
    amountAtomic = cryloToAtomic(amountText);
  } catch (err) {
    return toast(err.message || 'Please enter a valid amount.', 'error');
  }

  const confirmed = await window.crylo.confirm({
    title: 'Confirm Send',
    message: `Send ${amountText}  CryLo to:\n${addr}\n\nThis cannot be undone.`,
    buttons: ['Send', 'Cancel']
  });
  if (!confirmed) return;

  el('send-btn').disabled = true;
  el('send-btn').textContent = 'Sending...';

  const destinations = [{ amount: Number(amountAtomic), address: addr }];
  const params = { destinations, account_index: 0 };
  if (pid) params.payment_id = pid;
  if (note) params.tx_extra = note;

  const res = await window.crylo.walletRpc('transfer', params);

  el('send-btn').disabled = false;
  el('send-btn').textContent = 'Send →';

  if (!res.ok) return toast(`Send failed: ${res.error}`, 'error');

  toast(`Sent! TXID: ${res.result.tx_hash.slice(0, 16)}...`, 'success', 6000);
  // Clear fields
  el('send-addr').value   = '';
  el('send-amount').value = '';
  el('send-pid').value    = '';
  el('send-note').value   = '';
  // Refresh balance
  setTimeout(updateBalance, 3000);
}


// ─── Consolidate UTXOs ───────────────────────────────────────────────────────
async function consolidateUtxos() {
  // Get own address
  const addrRes = await window.crylo.walletRpc('get_address', { account_index: 0 });
  if (!addrRes.ok) return toast('Failed to get wallet address: ' + addrRes.error, 'error');
  const myAddress = addrRes.result.address;

  const confirmed = await window.crylo.confirm({
    type: 'question',
    title: 'Consolidate UTXOs',
    message: 'This will merge all your small inputs (UTXOs) into one large output by sending your entire balance to yourself.\n\nThis is needed when you have many small mining rewards and want to send large amounts.\n\nA small network fee will be deducted.\n\nProceed?',
    buttons: ['Consolidate', 'Cancel']
  });
  if (!confirmed) return;

  el('consolidate-btn').disabled = true;
  el('consolidate-btn').textContent = '🔄 Consolidating...';
  el('consolidate-info').style.display = 'block';
  el('consolidate-info').textContent = 'Sweeping all outputs to your address...';

  try {
    const res = await window.crylo.walletRpc('sweep_all', {
      address: myAddress,
      account_index: 0
    }, 300000);  // 5 min timeout for large UTXO sets

    if (!res.ok) {
      toast('Consolidation failed: ' + res.error, 'error');
      el('consolidate-info').textContent = 'Failed: ' + res.error;
    } else {
      const txList = res.result.tx_hash_list || [];
      const txCount = txList.length || 1;
      toast('Consolidation sent! ' + txCount + ' transaction(s). Tracking confirmations...', 'success', 8000);
      el('consolidate-info').textContent = txCount + ' tx sent. Waiting for 4 block confirmations (0/4)...';
      setTimeout(updateBalance, 5000);

      // Track confirmation status
      if (txList.length > 0) {
        const txid = txList[0];
        const confirmInterval = setInterval(async () => {
          try {
            const txRes = await window.crylo.walletRpc('get_transfer_by_txid', { txid: txid });
            if (txRes.ok && txRes.result && txRes.result.transfer) {
              const conf = txRes.result.transfer.confirmations || 0;
              if (conf >= 4) {
                clearInterval(confirmInterval);
                el('consolidate-info').textContent = '✅ Consolidation confirmed! (' + conf + ' blocks)';
                el('consolidate-info').style.color = 'var(--success)';
                setTimeout(() => { el('consolidate-info').style.display = 'none'; }, 10000);
                updateBalance();
              } else {
                el('consolidate-info').textContent = 'Confirming: ' + conf + '/4 blocks...';
              }
            }
          } catch (e) { /* ignore polling errors */ }
        }, 30000); // check every 30s
      }
    }
  } catch (e) {
    toast('Consolidation error: ' + e.message, 'error');
    el('consolidate-info').textContent = 'Error: ' + e.message;
  }

  el('consolidate-btn').disabled = false;
  el('consolidate-btn').textContent = '🔄 Consolidate UTXOs (merge small inputs)';
}

// ─── Vesting ──────────────────────────────────────────────────────────────────
async function loadVesting() {
  const container = el('vesting-table-container');
  container.innerHTML = '<div class="loading-row"><div class="spinner"></div> Loading vesting data...</div>';

  // Fetch all incoming coinbase transfers
  const res = await window.crylo.walletRpc('get_transfers', {
    in: true,
    out: false,
    pending: false,
    failed: false,
    pool: false,
    coinbase: true
  });

  if (!res.ok) {
    container.innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div>${res.error}</div>`;
    return;
  }

  // Filter only coinbase (type === 'block')
  const allIn  = res.result.in || [];
  const mined  = allIn.filter(tx => tx.type === 'block');

  if (mined.length === 0) {
    container.innerHTML = `<div class="empty-state"><div class="empty-icon">⛏</div>No mined blocks found</div>`;
    // Reset summary
    ['t1','t2'].forEach(t => { el(`vest-${t}`).textContent = '0.0000  CryLo'; });
    return;
  }

  const curH = State.currentHeight;

  // Build per-tier totals and rows
  const tierTotals = [0, 0, 0, 0];
  const rows = [];

    mined.forEach(tx => {
      const blockH = tx.height || 0;

      const instantAmount = Math.floor(tx.amount / 2);
      const vestedAmount = tx.amount - instantAmount;

      const cryloRows = [
        { tier: 1, label: 'Instant Miner',  cls: 't1', amount: instantAmount, delay: 0 },
        { tier: 2, label: '45-Day Vested',  cls: 't2', amount: vestedAmount,  delay: 18514 },
      ];

      cryloRows.forEach((tier, i) => {
        const unlockH = blockH + tier.delay;
        const unlocked = curH >= unlockH;
        const blocksLeft = unlocked ? 0 : unlockH - curH;

        tierTotals[i] += tier.amount;

        rows.push({
          txid:       tx.txid,
          blockH,
          tier:       tier.tier,
          tierLabel:  tier.label,
          tierCls:    tier.cls,
          amount:     tier.amount,
          unlockH,
          unlocked,
          blocksLeft,
          timestamp:  tx.timestamp
        });
      });
    });

  // Update summary.
  // Show real spendable balance for Instant Miner because spent/bridged CRYLO
  // reduces wallet-rpc unlocked_balance even though original mined outputs still
  // appear in historical coinbase rows.
  try {
    const balRes = await window.crylo.walletRpc('get_balance', { account_index: 0 });
    const bal = balRes.result?.result || balRes.result || {};
    const realTotal = Number(bal.balance || 0);
    const realUnlocked = Number(bal.unlocked_balance || 0);
    const realLocked = Math.max(0, realTotal - realUnlocked);

    el('vest-t1').textContent = fmt(realUnlocked) + '  CryLo';
    el('vest-t2').textContent = fmt(realLocked) + '  CryLo';
  } catch (_) {
    VESTING_TIERS.forEach((t, i) => {
      el(`vest-t${t.tier}`).textContent = fmt(tierTotals[i]) + '  CryLo';
    });
  }

  // Build table
  const wrap = document.createElement('div');
  wrap.className = 'vesting-table-wrap';

  const table = document.createElement('table');
  table.className = 'vesting-table';
  table.innerHTML = `
    <thead>
      <tr>
        <th>Block</th>
        <th>Date</th>
        <th>Category</th>
        <th>Amount</th>
        <th>Unlock Block</th>
        <th>Status</th>
      </tr>
    </thead>
  `;

  const tbody = document.createElement('tbody');

  // Sort: newest block first, then tier
  rows.sort((a, b) => b.blockH - a.blockH || a.tier - b.tier);

  rows.forEach(r => {
    const tr = document.createElement('tr');

    let statusHtml;
    if (r.unlocked) {
      statusHtml = '<span class="status-unlocked">✓ Unlocked</span>';
    } else if (r.blocksLeft < 1000) {
      statusHtml = `<span class="status-locked">🔒 ${r.blocksLeft.toLocaleString()} blocks</span>`;
    } else {
      statusHtml = `<span class="status-wait">⏳ ${r.blocksLeft.toLocaleString()} blocks</span>`;
    }

    tr.innerHTML = `
      <td>${r.blockH.toLocaleString()}</td>
      <td>${fmtDate(r.timestamp)}</td>
      <td><span class="tier-badge ${r.tierCls}">${r.tierLabel}</span></td>
      <td class="text-coin">${fmt(r.amount)}  CryLo</td>
      <td>${r.unlockH.toLocaleString()}</td>
      <td>${statusHtml}</td>
    `;
    tbody.appendChild(tr);
  });

  table.appendChild(tbody);
  wrap.appendChild(table);
  container.innerHTML = '';
  container.appendChild(wrap);
}

// ─── Tab switching ────────────────────────────────────────────────────────────
function switchTab(tab) {
  State.activeTab = tab;

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  document.querySelectorAll('.tab-panel').forEach(panel => {
    panel.classList.toggle('active', panel.id === `tab-${tab}`);
  });

  // Load data on first switch
  if (tab === 'transactions') loadTransactions();
  if (tab === 'vesting')      loadVesting();
  if (tab === 'receive')      loadAddress();
  if (tab === 'mining')       initMiningTab();
  if (tab === 'nexus') {
    loadSavedNexusLinkedAddress()
      .then(async () => {
        refreshBridgeAddressFields();

        try {
          await refreshNexusDashboard();
        } catch (error) {
          console.error(
            'Nexus tab refresh failed:',
            error
          );
        }
      })
      .catch(error => {
        console.error(
          'Failed to load bound Nexus wallet:',
          error
        );
      });
  }
  if (tab === 'nexusNodes') {
    loadSavedNexusLinkedAddress()
      .then(() =>
        refreshNexusOperatorDashboard()
      )
      .catch(error => {
        console.error(
          'Failed to load Nexus Nodes dashboard:',
          error
        );
      });
  }
  if (tab === 'nexusTx' && !nexusNodeAuthorizationInProgress) loadNexusTransactions();
  if (tab === 'nexusNfts') {
    loadSavedNexusLinkedAddress().then(() => {
      if (State.activeTab === 'nexusNfts' && !nexusNodeAuthorizationInProgress) {
        return refreshNexusDashboard();
      }
    }).catch(error => console.error('Nexus NFT tab refresh failed:', error));
  }
}

async function switchWallet() {
  const confirmed = await window.crylo.confirm({
    title: 'Switch Wallet',
    message:
      'Close current wallet and go back to wallet selection?',
    buttons: ['Yes', 'Cancel']
  });

  if (!confirmed) return;

  /*
   * Stop daemon mining before closing the wallet so the daemon
   * cannot continue mining to an address whose wallet session
   * is no longer active.
   */
  try {
    await window.crylo.minerStop();
  } catch (error) {
    console.error(
      'Failed to stop daemon mining before wallet switch:',
      error
    );
  }

  State.miningActive = false;
  State.miningStartHeight = null;

  try {
    await window.crylo.walletRpc(
      'close_wallet',
      { autosave_current: true }
    );
  } catch (error) {
    console.error(
      'Failed to close active wallet:',
      error
    );
  }

  // Stop wallet-specific refresh tasks.
  if (State.refreshTimer) {
    clearInterval(State.refreshTimer);
    State.refreshTimer = null;
  }

  if (State.blockPoller) {
    clearInterval(State.blockPoller);
    State.blockPoller = null;
  }

  if (State.miningStatusTimer) {
    clearInterval(State.miningStatusTimer);
    State.miningStatusTimer = null;
  }

  if (
    typeof nexusPostCreateRefreshTimer !==
      'undefined' &&
    nexusPostCreateRefreshTimer
  ) {
    clearInterval(
      nexusPostCreateRefreshTimer
    );

    nexusPostCreateRefreshTimer = null;
  }

  State.walletName = '';
  State.address = '';
  State.nexusAddress = '';
  State.currentHeight = 0;
  State.unlockedBalance = 0;
  State.lockedBalance = 0;
  State.miningActive = false;

  clearNexusUiForWalletSwitch();
  setOpenWalletLoading(false);
  clearPasswordInvalid('open-pass');

  const passwordInput =
    document.getElementById('open-pass');

  const select =
    document.getElementById('open-select');

  const mainScreen =
    document.getElementById('main-screen');

  const setupScreen =
    document.getElementById('setup-screen');

  const setupCards =
    document.getElementById('setup-cards') ||
    document.querySelector('.setup-cards');

  const openForm =
    document.getElementById('form-open');

  if (passwordInput) {
    passwordInput.value = '';
  }

  if (select) {
    select.value = '';
  }

  /*
   * Navigate before making any asynchronous calls.
   * This guarantees that a failed wallet-list refresh cannot
   * leave the emptied main wallet screen visible.
   */
  if (mainScreen) {
    mainScreen.classList.add('hidden');
    mainScreen.style.display = 'none';
  }

  if (setupScreen) {
    setupScreen.classList.remove('hidden');
    setupScreen.style.display = '';
  }

  document
    .querySelectorAll('.setup-form')
    .forEach(form => {
      form.classList.add('hidden');
      form.style.display = 'none';
    });

  if (setupCards) {
    setupCards.classList.add('hidden');
    setupCards.style.display = 'none';
  }

  if (openForm) {
    openForm.classList.remove('hidden');
    openForm.style.display = '';
  }

  setOpenWalletLoading(false);

  /*
   * Refreshing the chooser must not block navigation.
   */
  try {
    await refreshWalletList();
  } catch (error) {
    console.error(
      'Failed to refresh wallet list:',
      error
    );
  }

  if (passwordInput) {
    passwordInput.focus();
  }
}

// ─── Expose to HTML ───────────────────────────────────────────────────────────
function sendMax() {
  if (!State.unlockedBalance) return;
  const fee = Math.round(0.02 * COIN);
  const maxAmount = Math.max(0, State.unlockedBalance - fee);
  el('send-amount').value = (maxAmount / COIN).toFixed(9);
}

function toggleAdvanced() {
  const fields = el('advanced-fields');
  const btn = el('advanced-toggle');
  if (fields.classList.contains('hidden')) {
    fields.classList.remove('hidden');
    btn.textContent = '⚙ Hide advanced options';
  } else {
    fields.classList.add('hidden');
    btn.textContent = '⚙ Advanced options';
  }
}


// ─── Mining ───────────────────────────────────────────────────────────────────
async function initMiningTab() {

  if (!State.address) {
    await loadAddress();
  }

  const addrField =
    document.getElementById('mining-address');

  if (addrField && State.address) {
    addrField.value = State.address;
  }

  /*
   * The daemon is the source of truth. A previous wallet
   * session may have left stale mining text and statistics
   * visible even though mining was stopped during switching.
   */
  try {
    const daemonMining =
      await window.crylo.minerGetStatus();

    if (daemonMining.ok && daemonMining.running) {
      State.miningActive = true;

      const miningButton =
        document.getElementById('mining-btn');

      const miningStatus =
        document.getElementById('mining-status');

      const miningHashrate =
        document.getElementById('mining-hashrate');

      const miningStats =
        document.getElementById('mining-stats');

      const miningMode =
        document.getElementById('mining-mode');

      if (miningButton) {
        miningButton.textContent =
          '⏹ Stop Mining';

        miningButton.className =
          'btn btn-secondary';
      }

      if (miningStatus) {
        miningStatus.textContent =
          'Mining active';

        miningStatus.style.color =
          'var(--success)';
      }

      if (miningHashrate) {
        miningHashrate.textContent =
          `${daemonMining.hashrate || 0} H/s`;

        miningHashrate.style.display =
          'block';
      }

      if (miningStats) {
        miningStats.style.display =
          'block';
      }

      if (miningMode) {
        miningMode.style.display =
          'block';
      }

      const threadStat =
        document.getElementById(
          'mining-stat-threads'
        );

      if (threadStat) {
        threadStat.textContent =
          daemonMining.threads || 0;
      }
    } else {
      State.miningActive = false;
      State.miningStartHeight = null;

      if (State.miningStatusTimer) {
        clearInterval(
          State.miningStatusTimer
        );

        State.miningStatusTimer = null;
      }

      const miningButton =
        document.getElementById('mining-btn');

      const miningStatus =
        document.getElementById('mining-status');

      const miningHashrate =
        document.getElementById('mining-hashrate');

      const miningStats =
        document.getElementById('mining-stats');

      const miningMode =
        document.getElementById('mining-mode');

      if (miningButton) {
        miningButton.textContent =
          '⛏ Start Mining';

        miningButton.className =
          'btn btn-primary';
      }

      if (miningStatus) {
        miningStatus.textContent =
          'Miner stopped';

        miningStatus.style.color =
          'var(--text-dim)';
      }

      if (miningHashrate) {
        miningHashrate.textContent =
          '0 H/s';

        miningHashrate.style.display =
          'none';
      }

      if (miningStats) {
        miningStats.style.display =
          'none';
      }

      if (miningMode) {
        miningMode.style.display =
          'none';
      }

      const blocksFound =
        document.getElementById(
          'mining-stat-blocks-found'
        );

      if (blocksFound) {
        blocksFound.textContent = '0';
      }
    }
  } catch (error) {
    console.error(
      'Unable to synchronize mining UI:',
      error
    );

    State.miningActive = false;
  }

  try {
    const s = await window.crylo.minerGetInfo();
    const totalMB   = s.totalMemMB || 0;
    const cpus      = s.cpuCount   || 4;
    const maxByMem  = Math.max(1, Math.floor(totalMB / 300));
    const maxThreads = Math.min(cpus, maxByMem);
    const recommended = Math.max(1, Math.floor(maxThreads / 2));

    const slider = document.getElementById('mining-threads');
    if (slider) {
      slider.max   = maxThreads;
      slider.value = recommended;
      document.getElementById('mining-threads-val').textContent = recommended;
    }

    const memInfo = document.getElementById('mining-mem-info');
    if (memInfo) {
      memInfo.textContent =
        totalMB + ' MB RAM — max ' + maxThreads + ' threads';
    }

  } catch (_) {
    const memInfo = document.getElementById('mining-mem-info');
    if (memInfo) {
      memInfo.textContent = 'click to detect';
    }
  }
}

async function toggleMining() {
  if (State.miningActive) {
    await stopMining();
  } else {
    await startMining();
  }
}

async function startMining() {
  const address =
    document.getElementById('mining-address').value.trim();

  const threads =
    parseInt(
      document.getElementById('mining-threads').value
    ) || 2;
  if (!address || address.length < 20) {
    toast('Enter a valid CryLo wallet address', 'error');
    return;
  }
  try {
    const r = await window.crylo.minerStart({
      walletAddress: address,
      threads
    });
    if (!r.ok) throw new Error(r.error);
    State.miningActive = true;
    document.getElementById('mining-btn').textContent = '⏹ Stop Mining';
    document.getElementById('mining-btn').className = 'btn btn-secondary';
    document.getElementById('mining-status').textContent = 'Miner starting...';
    document.getElementById('mining-status').style.color = 'var(--warning)';
    document.getElementById('mining-hashrate').style.display = 'block';
    document.getElementById('mining-stats').style.display = 'block';
    document.getElementById('mining-stat-threads').textContent = threads;
    State.miningStatusTimer = setInterval(async () => {
      try {
        const s = await window.crylo.minerGetStatus();
        if (s.running) {
          document.getElementById('mining-status').textContent = 'Mining active';
          document.getElementById('mining-status').style.color = 'var(--success)';
          document.getElementById('mining-hashrate').textContent = s.hashrate + ' H/s';
	  const info = await window.crylo.daemonRpc('get_info');

	  if (info.ok) {
 	    const height = info.result.height || 0;

  	    document.getElementById('mining-stat-height').textContent =
    	      height.toLocaleString();

  	    document.getElementById('mining-stat-difficulty').textContent =
    	      (info.result.difficulty || 0).toLocaleString();

	    const difficulty = info.result.difficulty || 0;
	    const targetSeconds = 210; // CryLo current block target
	    const networkHashrate = difficulty / targetSeconds;

	    document.getElementById('mining-stat-network-hashrate').textContent =
  	      fmtHashrate(networkHashrate);

	    const minerHashrate = Number(s.hashrate) || 0;

	    if (minerHashrate > 0) {
  	      const expectedSecondsPerBlock =
    		(networkHashrate / minerHashrate) * targetSeconds;

  	      document.getElementById('mining-stat-est-block-time').textContent =
    		fmtDuration(expectedSecondsPerBlock);

	    const blocksPerDay = 86400 / expectedSecondsPerBlock;

	    document.getElementById('mining-stat-blocks-day').textContent =
  	      blocksPerDay.toFixed(4);

	    {
	      const rewardAtomic = Number(s.blockReward || info.result.block_reward || 0);
	      const displayBlockReward = rewardAtomic / COIN;
  	      const dailyRewards = blocksPerDay * displayBlockReward;

  	      document.getElementById('mining-stat-daily-rewards').textContent =
    		dailyRewards.toFixed(4) + ' CryLo';
	    }

	    } else {
  	      document.getElementById('mining-stat-est-block-time').textContent = '—';
  	      document.getElementById('mining-stat-blocks-day').textContent = '—';
  	      document.getElementById('mining-stat-daily-rewards').textContent = '—';
	    }

	    if (State.miningStartHeight === null) {
  	      State.miningStartHeight = height;
	    }

	    const blocksFound = Math.max(0, height - State.miningStartHeight);
	    const blocksFoundEl = document.getElementById('mining-stat-blocks-found');
	    if (blocksFoundEl) {
  	      blocksFoundEl.textContent = blocksFound.toLocaleString();
	    }
	  }

	  {
	    const rewardAtomic = Number(s.blockReward || info.result.block_reward || 0);
	    document.getElementById('mining-stat-reward').textContent =
              fmt(rewardAtomic) + ' CryLo';
	  }

          document.getElementById('mining-mode').style.display = 'block';
        } else {
          stopMining();
        }
      } catch(_) {}
    }, 5000);
  } catch(err) {
    toast('Failed to start miner: ' + err.message, 'error');
  }
}

async function stopMining() {
  if (State.miningStatusTimer) { clearInterval(State.miningStatusTimer); State.miningStatusTimer = null; }
  try { await window.crylo.minerStop(); } catch(_) {}
  State.miningActive = false;
  State.miningStartHeight = null;

  const blocksFoundEl = document.getElementById('mining-stat-blocks-found');
  if (blocksFoundEl) {
    blocksFoundEl.textContent = '0';
  }
  document.getElementById('mining-btn').textContent = '⛏ Start Mining';
  document.getElementById('mining-btn').className = 'btn btn-primary';
  document.getElementById('mining-status').textContent = 'Miner stopped';
  document.getElementById('mining-status').style.color = 'var(--text-dim)';
  document.getElementById('mining-hashrate').style.display = 'none';
  const stats = document.getElementById('mining-stats');
  if (stats) stats.style.display = 'none';
  const mode = document.getElementById('mining-mode');
  if (mode) mode.style.display = 'none';
}
async function loadNexusBuyback() {
  if (State.activeTab !== 'nexusNfts' || nexusNodeAuthorizationInProgress) return;
  const statusEl = document.getElementById('nexus-status');
  const listEl = document.getElementById('nexus-nft-list');

  const linkedAddress =
    document.getElementById('nexus-linked-address').value.trim();

  if (!linkedAddress) {
    statusEl.textContent = 'No Nexus wallet linked.';
    return;
  }

  statusEl.textContent = 'Scanning CryLo Nexus NFTs...';

  try {
    const result = await window.crylo.nexusScanNfts(linkedAddress);

    if (State.activeTab !== 'nexusNfts' || nexusNodeAuthorizationInProgress ||
        getLinkedNexusAddress().toLowerCase() !== linkedAddress.toLowerCase()) return;
    if (!result.ok) {
      statusEl.textContent = result.error || 'Scan failed.';
      return;
    }

    statusEl.textContent =
      `Found ${result.nfts.length} NFT(s) | Vault: ${result.vaultBalance} wCryLo`;

    let html = '';

    for (const nft of result.nfts) {
      html += `
        <div class="card" style="margin-bottom:12px">
          <div><strong>NFT #${nft.tokenId}</strong></div>
          <div>Mint Code: ${nft.code}</div>
          <div>Eligible: ${nft.eligible ? 'YES' : 'NO'}</div>
          <div>Pool Balance: ${nft.codePool} wCryLo</div>
          <div>Redeemed: ${nft.redeemed}</div>
	  ${nft.eligible
  	    ? `<button class="btn btn-primary nexus-buyback-btn" style="margin-top:10px" data-token-id="${nft.tokenId}">Buy Back NFT</button>`
  	    : `<button class="btn btn-secondary nexus-burn-btn" style="margin-top:10px" data-token-id="${nft.tokenId}">Burn NFT</button>`
	  }
        </div>
      `;
    }

    listEl.innerHTML = html || '<div class="card">No NFTs found.</div>';
    
    document.querySelectorAll('.nexus-buyback-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        buyBackNexusNFT(btn.dataset.tokenId);
      });
    });

    document.querySelectorAll('.nexus-burn-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        burnNexusNFT(btn.dataset.tokenId);
      });
    });

  } catch (err) {
    console.error(err);
    if (State.activeTab === 'nexusNfts' && !nexusNodeAuthorizationInProgress &&
        getLinkedNexusAddress().toLowerCase() === linkedAddress.toLowerCase()) {
      statusEl.textContent = 'Failed to load Nexus NFTs.';
    }
  }
}

async function ensureCryLoAddressLoaded() {
  if (State.address) return true;

  const addrRes = await window.crylo.walletRpc('get_address', { account_index: 0 });
  if (addrRes.ok && addrRes.result && addrRes.result.address) {
    State.address = addrRes.result.address;
    const receiveEl = document.getElementById('receive-address');
    if (receiveEl) receiveEl.textContent = State.address;
    return true;
  }

  return false;
}

function setNexusUiAddress(addr) {
  if (String(State.nexusAddress || '').toLowerCase() !== String(addr || '').toLowerCase()) {
    resetNexusTransactionHistory();
  }
  State.nexusAddress = addr || '';

  const label =
    document.getElementById('nexus-wallet-label');

  const input =
    document.getElementById('nexus-linked-address');

  const status =
    document.getElementById('nexus-linked-status');

  const createButton =
    document.getElementById('nexus-create-wallet-btn');

  if (label) {
    label.textContent = State.nexusAddress
      ? 'Bound Nexus Wallet'
      : 'Create / Bind Nexus Wallet';
  }

  if (input) {
    input.value = State.nexusAddress;
    input.setAttribute(
      'value',
      State.nexusAddress
    );
  }

  if (createButton) {
    createButton.style.display =
      State.nexusAddress ? 'none' : '';
  }

  if (status) {
    if (State.nexusAddress) {
      status.textContent = '';
      status.style.display = 'none';
    } else {
      status.textContent =
        'No Nexus wallet created for this CryLo wallet yet.';
      status.style.display = '';
    }
  }
}


/*
 * The main process saves a newly bound Nexus wallet immediately and
 * completes Foundation registration/starter-gas onboarding in the
 * background. Refresh the currently open Nexus UI when that work
 * actually finishes instead of relying on timer-based guesses.
 */
if (
  window.crylo &&
  typeof window.crylo.onNexusWalletOnboardingResult === 'function'
) {
  window.crylo.onNexusWalletOnboardingResult(async result => {
    if (
      result?.nexusAddress &&
      State.nexusAddress &&
      String(result.nexusAddress).toLowerCase() !==
        String(State.nexusAddress).toLowerCase()
    ) {
      return;
    }

    if (!result?.ok) {
      console.error(
        'Nexus wallet onboarding result:',
        result?.error || 'Onboarding failed'
      );

      /*
       * A duplicate registration attempt may revert after onboarding
       * has already succeeded. Refresh anyway so on-chain truth is
       * displayed instead of leaving the interface stale.
       */
    }

    try {
      await loadSavedNexusLinkedAddress();

      /*
       * Paint the funded balance through the direct RPC path first.
       * The full dashboard can finish its slower contract queries later.
       */
      await refreshNexusNativeGasBalance();

      if (typeof refreshBridgeAddressFields === 'function') {
        await refreshBridgeAddressFields();
      }

      await refreshNexusDashboard();

      if (typeof loadNexusTransactions === 'function') {
        await loadNexusTransactions();
      }

      /*
       * The onboarding response may arrive before the starter-gas
       * transaction is visible through the Nexus RPC. Keep the
       * lightweight direct-balance watcher running until it observes
       * nativeGas > 0, at which point it stops itself.
       */
      startNexusPostCreateRefresh();
    } catch (error) {
      console.error(
        'Failed to refresh Nexus UI after onboarding:',
        error
      );
    }
  });
}

let nexusPostCreateRefreshTimer = null;
let nexusPostCreateRefreshRunning = false;

function stopNexusPostCreateRefresh() {
  if (nexusPostCreateRefreshTimer) {
    clearInterval(nexusPostCreateRefreshTimer);
    nexusPostCreateRefreshTimer = null;
  }

  nexusPostCreateRefreshRunning = false;
}

function startNexusPostCreateRefresh() {
  stopNexusPostCreateRefresh();

  let attempts = 0;
  const maximumAttempts = 60;

  const refresh = async () => {
    // Prevent overlapping RPC calls when one request takes longer
    // than the two-second polling interval.
    if (nexusPostCreateRefreshRunning) {
      return;
    }

    nexusPostCreateRefreshRunning = true;
    attempts += 1;

    try {
      /*
       * Use the unified Nexus dashboard refresh.
       *
       * Its first task is refreshNexusGasStatus(), which paints the
       * bottom Native Gas scorecard and the header Gas balance from
       * the exact same status response.
       */
      /*
       * Check the native balance directly. Do not wait for the full gas
       * dashboard, which also performs registry, treasury, policy, and
       * epoch queries.
       */
      const balanceResult =
        await refreshNexusNativeGasBalance();

      const nativeGas =
        Number(balanceResult?.nativeGas || 0);

      if (
        Number.isFinite(nativeGas) &&
        nativeGas > 0
      ) {
        stopNexusPostCreateRefresh();

        /*
         * The visible balance is now correct. Refresh the complete
         * dashboard once in the background so registration, starter-gas,
         * activity, vault, and claim information can catch up.
         */
        refreshNexusDashboard().catch(error => {
          console.error(
            'Final Nexus dashboard refresh failed:',
            error
          );
        });

        return;
      }
    } catch (error) {
      console.error(
        'Post-create Nexus gas refresh failed:',
        error
      );
    } finally {
      nexusPostCreateRefreshRunning = false;
    }

    if (attempts >= maximumAttempts) {
      stopNexusPostCreateRefresh();
    }
  };

  // Check immediately, then every two seconds for up to two minutes.
  refresh();

  nexusPostCreateRefreshTimer =
    setInterval(refresh, 2000);
}


async function createBoundNexusWallet() {
  const status = document.getElementById('nexus-linked-status');

  if (!(await ensureCryLoAddressLoaded())) {
    if (status) status.textContent = 'Open a CryLo wallet before creating a Nexus wallet.';
    return;
  }

  const result = await window.crylo.nexusWalletCreate(State.walletName, State.address);

  if (!result.ok) {
    if (status) status.textContent = `Failed to create Nexus wallet: ${result.error}`;
    return;
  }

  // The IPC now returns as soon as the binding file is saved.
  // Paint the address before any Nexus network requests run.
  setNexusUiAddress(result.nexusAddress);

  await new Promise(resolve => {
    requestAnimationFrame(() => {
      requestAnimationFrame(resolve);
    });
  });

  // Reload the persisted binding before making Nexus status calls.
  await loadSavedNexusLinkedAddress();

  /*
   * Perform one unified refresh immediately. This paints the Native
   * Gas scorecard and header Gas balance together from one response.
   */
  const initialDashboardResult =
    await refreshNexusDashboard();

  const initialGasTask =
    initialDashboardResult?.results?.[0];

  const initialGasStatus =
    initialGasTask?.status === 'fulfilled'
      ? initialGasTask.value
      : null;

  const initialNativeGas =
    Number(initialGasStatus?.nativeGas || 0);

  /*
   * Starter gas may still be confirming. Continue unified dashboard
   * refreshes only while the bound wallet has no native gas.
   */
  if (
    !Number.isFinite(initialNativeGas) ||
    initialNativeGas <= 0
  ) {
    startNexusPostCreateRefresh();
  }

  if (typeof loadNexusTransactions === 'function') {
    await loadNexusTransactions();
  }
}

async function loadSavedNexusLinkedAddress() {
  if (!(await ensureCryLoAddressLoaded())) {
    setNexusUiAddress('');
    return;
  }

  const result = await window.crylo.nexusWalletLoad(State.walletName, State.address);

  if (result.ok && result.nexusAddress) {
    setNexusUiAddress(result.nexusAddress);
  } else {
    setNexusUiAddress('');
  }
}

function clearNexusUiForWalletSwitch() {
  resetNexusTransactionHistory();
  State.nexusAddress = '';

  const input = document.getElementById('nexus-linked-address');
  if (input) {
    input.value = '';
    input.setAttribute('value', '');
  }

  const linkedStatus = document.getElementById('nexus-linked-status');
  if (linkedStatus) linkedStatus.textContent = 'No Nexus wallet loaded for this CryLo wallet yet.';

  const nftList = document.getElementById('nexus-nft-list');
  if (nftList) nftList.innerHTML = '';

  const nexusStatus = document.getElementById('nexus-status');
  if (nexusStatus) nexusStatus.textContent = 'Create a Nexus wallet to access staking, NFTs, buybacks, and node features.';

  const w = document.getElementById('nexus-wcrylo-balance');
  if (w) w.textContent = '0.0000 wCryLo';

  const staked = document.getElementById('nexus-staked-balance');
  if (staked) staked.textContent = '0.0000 wCryLo';

  const pending = document.getElementById('nexus-pending-rewards');
  if (pending) pending.textContent = '0.0000 wCryLo';
}

function getLinkedNexusAddress() {
  return State.nexusAddress || '';
}


const BRIDGE_PROGRESS_TRACKS = [
  '○ ─ ○ ─ ○ ─ ○',
  '● ─ ○ ─ ○ ─ ○',
  '● ─ ● ─ ○ ─ ○',
  '● ─ ● ─ ● ─ ○',
  '● ─ ● ─ ● ─ ●'
];

function setBridgeButtonBusy(direction, busy) {
  const buttonId = direction === 'out'
    ? 'bridge-out-submit-btn'
    : 'bridge-submit-btn';

  const button = document.getElementById(buttonId);
  if (!button) return;

  button.disabled = !!busy;

  if (direction === 'out') {
    button.textContent = busy
      ? 'Release in Progress...'
      : 'Burn & Release CryLo';
  } else {
    button.textContent = busy
      ? 'Bridge in Progress...'
      : 'Generate & Send Bridge Deposit';
  }
}

function setBridgeProgress(
  direction,
  step,
  title,
  detail = ''
) {
  const prefix = direction === 'out'
    ? 'bridge-out-progress'
    : 'bridge-progress';

  const container =
    document.getElementById(prefix);

  const track =
    document.getElementById(`${prefix}-track`);

  const titleEl =
    document.getElementById(`${prefix}-title`);

  const detailEl =
    document.getElementById(`${prefix}-detail`);

  if (container) {
    container.style.display = '';
  }

  const safeStep = Math.max(
    0,
    Math.min(4, Number(step) || 0)
  );

  if (track) {
    track.textContent =
      BRIDGE_PROGRESS_TRACKS[safeStep];
  }

  if (titleEl) {
    titleEl.textContent = title || '';
  }

  if (detailEl) {
    detailEl.textContent = detail || '';
  }
}

function setBridgeFailure(direction, error) {
  const message =
    error?.message ||
    String(error || 'Bridge operation failed.');

  setBridgeProgress(
    direction,
    0,
    '❌ Bridge Failed',
    message
  );

  setBridgeButtonBusy(direction, false);
}

function setBridgeComplete(
  direction,
  sourceAmount,
  sourceAsset,
  destinationAsset,
  transactionText = ''
) {
  setBridgeProgress(
    direction,
    4,
    direction === 'out'
      ? '✅ Release Complete'
      : '✅ Bridge Complete',
    `${sourceAmount} ${sourceAsset} → ${sourceAmount} ${destinationAsset}` +
      (transactionText ? ` · ${transactionText}` : '')
  );

  setBridgeButtonBusy(direction, false);
}

function resetBridgeFormAfterMint() {
  const amount =
    document.getElementById('bridge-amount');

  if (amount) {
    amount.value = '';
  }

  setBridgeButtonBusy('in', false);
}




async function refreshBridgeRelatedViews() {
  await refreshAll();
  scheduleNexusDashboardRefresh(5000);
}

function setBridgeOutStatus(msg) {
  const el = document.getElementById('bridge-out-status');
  if (el) el.textContent = `Release status: ${msg}`;
}


let bridgeReleasePollTimer = null;

function pollBridgeReleaseStatus(nexusTxHash) {
  if (!nexusTxHash || nexusTxHash === 'sent') return;

  if (bridgeReleasePollTimer) {
    clearInterval(bridgeReleasePollTimer);
  }

  bridgeReleasePollTimer = setInterval(async () => {
    try {
      const res =
        await window.crylo.bridgeReleaseStatus(
          nexusTxHash
        );

      if (!res.ok) {
        setBridgeOutStatus(
          res.error ||
          'Release status check failed.'
        );

        setBridgeProgress(
          'out',
          3,
          '⏳ Waiting for bridge relayer',
          res.error ||
          'The release remains pending.'
        );

        return;
      }

      const status =
        String(res.status || 'pending')
          .toLowerCase();

      if (status === 'completed') {
        clearInterval(bridgeReleasePollTimer);
        bridgeReleasePollTimer = null;

        // Private V3 intentionally never reveals L1 payout transaction IDs.
        const l1Tx = 'private payout confirmed';

        const pendingRaw =
          localStorage.getItem(
            'cryloBridgeReleasePending'
          );

        let pendingAmount = '';

        try {
          pendingAmount =
            JSON.parse(
              pendingRaw || '{}'
            ).amount || '';
        } catch (_) {}

        setBridgeOutStatus(
          `✅ Release completed. ${l1Tx}`
        );

        setBridgeComplete(
          'out',
          pendingAmount || 'Requested amount',
          'wCryLo',
          'CryLo',
          `${l1Tx}`
        );

        localStorage.removeItem(
          'cryloBridgeReleasePending'
        );

        const outInput =
          document.getElementById(
            'bridge-out-amount'
          );

        if (outInput) {
          outInput.value = '';
        }

        setBridgeButtonBusy('out', false);

        await refreshBridgeRelatedViews();

        return;
      }

      if (status === 'failed') {
        clearInterval(bridgeReleasePollTimer);
        bridgeReleasePollTimer = null;

        const message =
          res.error ||
          res.message ||
          'CryLo release failed.';

        setBridgeOutStatus(
          `❌ ${message}`
        );

        setBridgeProgress(
          'out',
          0,
          'Release Failed',
          message
        );

        localStorage.removeItem(
          'cryloBridgeReleasePending'
        );

        setBridgeButtonBusy('out', false);
        return;
      }

      setBridgeButtonBusy('out', true);

      setBridgeOutStatus(
        res.message ||
        (
          status === 'processing'
            ? 'Processing CryLo release...'
            : 'Waiting for bridge relayer...'
        )
      );

      setBridgeProgress(
        'out',
        3,
        status === 'processing'
          ? 'Processing CryLo release'
          : 'Waiting for bridge relayer',
        res.message ||
        'The release remains pending.'
      );
    } catch (e) {
      console.error(
        'Release-status polling failed:',
        e
      );
    }
  }, 5000);
}

async function startCryLoBridgeOut() {
  try {
    setBridgeButtonBusy('out', true);

    setBridgeProgress(
      'out',
      1,
      'Preparing release',
      'Checking the CryLo and Nexus wallets.'
    );

    if (!(await ensureCryLoAddressLoaded())) {
      throw new Error('Open a CryLo wallet first.');
    }

    const nexusAddress = getLinkedNexusAddress();
    if (!nexusAddress) {
      throw new Error('Create/load the bound Nexus wallet first.');
    }

    const amountText = document.getElementById('bridge-out-amount')?.value || '';
    const amount = Number(amountText);

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Invalid wCryLo amount.');
    }

    setBridgeOutStatus('Checking Nexus gas...');

    setBridgeProgress(
      'out',
      1,
      'Preparing release',
      'Checking available CRYLO gas.'
    );

    const gasCheck = await ensureNexusGasForAction('wCryLo to CRYLO bridge release', NEXUS_GAS_ESTIMATES.bridgeRelease);
    if (!gasCheck.ok) {
      const message = gasCheck.cancelled
        ? 'Release cancelled.'
        : `Release failed: ${gasCheck.error}`;

      setBridgeOutStatus(message);

      if (gasCheck.cancelled) {
        setBridgeProgress(
          'out',
          0,
          'Release Cancelled',
          'No wCryLo was burned.'
        );
        setBridgeButtonBusy('out', false);
      } else {
        setBridgeFailure('out', message);
      }

      return;
    }

    const yes = confirm(
      `Burn ${amountText} wCryLo and release CryLo back to your CryLo wallet?\n\n` +
      `Destination CryLo wallet:\n${State.address}`
    );

    if (!yes) {
      setBridgeOutStatus('Release cancelled.');

      setBridgeProgress(
        'out',
        0,
        'Release Cancelled',
        'No wCryLo was burned.'
      );

      setBridgeButtonBusy('out', false);
      return;
    }

    setBridgeOutStatus('Burning wCryLo on Nexus...');

    setBridgeProgress(
      'out',
      2,
      'Burning wCryLo',
      `${amountText} wCryLo is being burned on Nexus.`
    );

    const result = await window.crylo.nexusBurnForCryLo(amountText, State.walletName, State.address);

    if (!result.ok) {
      throw new Error(result.error || 'Burn failed.');
    }

    setBridgeOutStatus(
      `Burn confirmed. Reserve release is processing. Nexus TX: ${result.txHash}`
    );

    setBridgeProgress(
      'out',
      3,
      'Waiting for bridge relayer',
      `Burn confirmed · Nexus TX: ${result.txHash}`
    );

    localStorage.setItem(
      'cryloBridgeReleasePending',
      JSON.stringify({
        nexusTxHash: result.txHash,
        amount: amountText,
        createdAt: Date.now()
      })
    );

    pollBridgeReleaseStatus(result.txHash);

    await refreshAll();
    scheduleNexusDashboardRefresh(5000);
  } catch (err) {
    console.error(err);

    setBridgeOutStatus(
      err.message || 'Release failed.'
    );

    setBridgeFailure(
      'out',
      err.message || 'Release failed.'
    );
  }
}


function setBridgeStatus(msg) {
  const el = document.getElementById('bridge-status');
  if (el) el.textContent = `Bridge status: ${msg}`;
}

function setBridgeField(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value || '—';
}

function refreshBridgeAddressFields() {
  setBridgeField('bridge-crylo-address', State.address || '—');
  setBridgeField('bridge-nexus-address', getLinkedNexusAddress() || '—');
}

function cryloToAtomic(amountText) {
  return decimalToAtomic(amountText, CRYLO_DECIMALS, 'CRYLO');
}


function loadCryLoBridgePending() {
  try {
    const raw = localStorage.getItem('cryloBridgePending');
    if (!raw) return null;

    const pending = JSON.parse(raw);
    const legacyPaymentIds = Array.isArray(pending.paymentIds)
      ? pending.paymentIds
      : (pending.paymentId ? [pending.paymentId] : []);

    if (!Array.isArray(pending.deposits) || pending.deposits.length === 0) {
      pending.deposits = legacyPaymentIds.map(paymentId => ({
        paymentId,
        amount: '',
        cryloTx: '',
        processed: false,
        nexusTx: ''
      }));
    }

    pending.deposits = pending.deposits
      .filter(deposit => deposit && deposit.paymentId)
      .map(deposit => ({
        ...deposit,
        processed: !!deposit.processed,
        nexusTx: deposit.nexusTx || ''
      }));

    return pending;
  } catch (error) {
    console.error('Failed to load pending CryLo bridge state:', error);
    return null;
  }
}

function saveCryLoBridgePending(pending) {
  if (!pending || !Array.isArray(pending.deposits) || pending.deposits.length === 0) {
    localStorage.removeItem('cryloBridgePending');
    return;
  }

  pending.paymentId = pending.deposits[0]?.paymentId || '';
  pending.paymentIds = pending.deposits.map(deposit => deposit.paymentId);
  pending.updatedAt = Date.now();

  localStorage.setItem(
    'cryloBridgePending',
    JSON.stringify(pending)
  );
}

// All bridge reconciliation arithmetic is in atomic units, including legacy
// decimal-string deposits. An absent legacy amount is unknown, never invented.
function sumCryLoBridgeDeposits(deposits) {
  return (deposits || []).reduce((sum, deposit) => {
    if (deposit.amount == null || deposit.amount === '') return sum;
    return sum + BigInt(cryloToAtomic(String(deposit.amount)));
  }, 0n);
}

function formatCryLoBridgeAmount(amount) {
  const atomic = BigInt(amount);
  const scale = 10n ** BigInt(CRYLO_DECIMALS);
  const whole = atomic / scale;
  const fraction = (atomic % scale).toString().padStart(CRYLO_DECIMALS, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function describeCryLoBridgeSubmissionFailure(pending) {
  const submittedAmount = sumCryLoBridgeDeposits(pending?.deposits);
  const requestedAmount = pending?.requestedAmount
    ? BigInt(cryloToAtomic(String(pending.requestedAmount))) : submittedAmount;
  const remainingAmount = requestedAmount > submittedAmount ? requestedAmount - submittedAmount : 0n;

  return {
    submittedAmount,
    requestedAmount,
    remainingAmount,
    submittedText: formatCryLoBridgeAmount(submittedAmount),
    remainingText: formatCryLoBridgeAmount(remainingAmount)
  };
}

async function startCryLoBridgeIn() {
  let pending = null;

  try {
    setBridgeButtonBusy('in', true);

    setBridgeProgress(
      'in',
      1,
      'Preparing bridge',
      'Checking the CryLo and Nexus wallets.'
    );

    setBridgeStatus('checking wallet');

    if (!(await ensureCryLoAddressLoaded())) {
      throw new Error('Open a CryLo wallet first.');
    }

    const nexusAddress = getLinkedNexusAddress();
    if (!nexusAddress) {
      throw new Error('Create/load the bound Nexus wallet first.');
    }

    refreshBridgeAddressFields();

    const amountText =
      document.getElementById('bridge-amount')?.value || '';

    const exactAmount = cryloToAtomic(amountText);
    if (BigInt(exactAmount) > 18446744073709551615n) {
      throw new Error('Amount exceeds the native unsigned 64-bit atomic amount range.');
    }

    const existingPending = loadCryLoBridgePending();

    if (existingPending?.deposits?.length) {
      throw new Error(
        'A CryLo → wCryLo bridge is already processing. ' +
        'Wait for it to finish before starting another bridge.'
      );
    }

    // One private bridge intent for the entire requested amount. The native
    // wallet may split its transaction internally, but all outputs share the
    // same bridge payment identity and exact atomic amount.
    const chunks = [amountText.trim()];

    pending = {
      version: 2,
      requestedAmount: amountText,
      requestedDepositCount: chunks.length,
      nexusAddress,
      cryloAddress: State.address,
      deposits: [],
      submissionComplete: false,
      submissionError: '',
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    setBridgeStatus(
      `preparing ${chunks.length} bridge deposit${chunks.length === 1 ? '' : 's'}`
    );

    setBridgeProgress(
      'in',
      1,
      'Preparing bridge',
      `${chunks.length} CryLo deposit${chunks.length === 1 ? '' : 's'} will be created.`
    );

    for (let i = 0; i < chunks.length; i++) {
      const chunkAmount = chunks[i];
      const chunkText = String(chunkAmount);
      const amountAtomic = cryloToAtomic(chunkText);

      setBridgeStatus(
        `creating deposit ${i + 1}/${chunks.length} for ${chunkText} CryLo`
      );

      setBridgeProgress(
        'in',
        1,
        'Generating bridge deposit',
        `Deposit ${i + 1} of ${chunks.length} · ${chunkText} CryLo`
      );

      const req = await window.crylo.bridgeRequest({
        nexusAddress,
        cryloAddress: State.address,
        amountAtomic
      });

      if (!req.ok) {
        const message =
          req.error ||
          `Bridge request ${i + 1} failed.`;

        if (pending.deposits.length > 0) {
          pending.submissionError = message;
          pending.submissionComplete = false;
          saveCryLoBridgePending(pending);

          const partial =
            describeCryLoBridgeSubmissionFailure(pending);

          setBridgeStatus(
            `partial bridge submitted — ${partial.submittedText} CryLo is processing`
          );

          setBridgeProgress(
            'in',
            3,
            'Bridge partially submitted',
            `${partial.submittedText} CryLo was sent and is still processing. ` +
            `${partial.remainingText} CryLo was not submitted.`
          );

          pollCryLoBridgeStatus();
          return;
        }

        throw new Error(message);
      }

      const bridgePaymentId =
        req.paymentId ||
        req.payment_id;

      const bridgeSendAddress =
        req.integratedAddress ||
        req.integrated_address;

      if (!bridgePaymentId || !bridgeSendAddress) {
        const message =
          'Bridge API did not return payment ID and integrated address.';

        if (pending.deposits.length > 0) {
          pending.submissionError = message;
          pending.submissionComplete = false;
          saveCryLoBridgePending(pending);
          pollCryLoBridgeStatus();
          return;
        }

        throw new Error(message);
      }

      if (i === 0) {
        setBridgeField(
          'bridge-payment-id',
          bridgePaymentId
        );

        setBridgeField(
          'bridge-integrated-address',
          bridgeSendAddress
        );

        setBridgeField(
          'bridge-nexus-tx',
          '—'
        );
      }

      const transferParams = {
        destinations: [{
          address: bridgeSendAddress,
          amount: amountAtomic
        }],
        account_index: 0,
        priority: 0,
        unlock_time: 0,
        get_tx_key: true
      };

      setBridgeStatus(
        `sending deposit ${i + 1}/${chunks.length} for ${chunkText} CryLo`
      );

      setBridgeProgress(
        'in',
        2,
        'Sending CryLo',
        `Deposit ${i + 1} of ${chunks.length} is being submitted.`
      );

      const tx = await window.crylo.walletRpc(
        'transfer_split',
        transferParams,
        120000
      );

      if (!tx.ok) {
        const txError =
          tx.error ||
          `CryLo transfer ${i + 1} failed.`;

        const isTimeout =
          /timeout|timed out/i.test(txError);

        if (isTimeout) {
          /*
           * A wallet-RPC timeout is ambiguous: the RPC response can be lost
           * after the wallet has accepted the transfer. Preserve this payment
           * ID and reconcile it with the authoritative bridge API instead of
           * declaring the bridge failed.
           */
          pending.deposits.push({
            paymentId: bridgePaymentId,
            integratedAddress: bridgeSendAddress,
            cryloTx: '',
            amount: chunkText,
            processed: false,
            nexusTx: '',
            submissionState: 'unknown',
            lastStatusError: ''
          });

          pending.submissionError =
            `Deposit ${i + 1} wallet response timed out. ` +
            'Electron is checking the bridge before deciding whether it was sent.';

          pending.submissionComplete = false;
          saveCryLoBridgePending(pending);

          setBridgeStatus(
            `deposit ${i + 1} response timed out — reconciling bridge status`
          );

          setBridgeProgress(
            'in',
            3,
            'Checking submitted bridge',
            'The wallet response timed out. Electron will keep checking the bridge ' +
            'instead of reporting a false failure.'
          );

          pollCryLoBridgeStatus();
          return;
        }

        const message =
          txError.includes('not enough money')
            ? 'Not enough unlocked CryLo. Try a smaller amount.'
            : txError;

        if (pending.deposits.length > 0) {
          pending.submissionError = message;
          pending.submissionComplete = false;
          saveCryLoBridgePending(pending);

          const partial =
            describeCryLoBridgeSubmissionFailure(pending);

          setBridgeStatus(
            `partial bridge submitted — ${partial.submittedText} CryLo is processing`
          );

          setBridgeProgress(
            'in',
            3,
            'Bridge partially submitted',
            `${partial.submittedText} CryLo was sent and is still processing. ` +
            `${partial.remainingText} CryLo was not submitted.`
          );

          pollCryLoBridgeStatus();
          return;
        }

        throw new Error(message);
      }

      const nativeResult = tx.result?.result || tx.result || {};
      const txHashes = Array.isArray(nativeResult.tx_hash_list)
        ? nativeResult.tx_hash_list.filter(hash => typeof hash === 'string' && hash)
        : [nativeResult.tx_hash || nativeResult.txid].filter(Boolean);
      const txHash = txHashes[0] || '';

      pending.deposits.push({
        paymentId: bridgePaymentId,
        integratedAddress: bridgeSendAddress,
        cryloTx: txHash,
        cryloTxs: txHashes,
        amount: chunkText,
        processed: false,
        nexusTx: '',
        submissionState: 'submitted',
        lastStatusError: ''
      });

      /*
       * Persist after EVERY successful L1 transfer. If Electron closes or the
       * next bridge request fails, already-sent funds remain recoverable.
       */
      saveCryLoBridgePending(pending);

      setBridgeField(
        'bridge-crylo-tx',
        pending.deposits
          .flatMap(deposit => deposit.cryloTxs?.length ? deposit.cryloTxs : [deposit.cryloTx || 'sent'])
          .join(', ')
      );
    }

    pending.submissionComplete = true;
    pending.submissionError = '';
    saveCryLoBridgePending(pending);

    setBridgeStatus(
      `waiting for CryLo confirmations on ${pending.deposits.length} deposit${pending.deposits.length === 1 ? '' : 's'}`
    );

    setBridgeProgress(
      'in',
      3,
      'Waiting for confirmations',
      `${pending.deposits.length} deposit${pending.deposits.length === 1 ? '' : 's'} sent. ` +
      'Confirming and minting wCryLo.'
    );

    pollCryLoBridgeStatus();
  } catch (e) {
    console.error(e);

    /*
     * Only report a hard failure when no L1 deposit has been submitted.
     * Once a deposit exists, its result must be reconciled instead.
     */
    if (pending?.deposits?.length) {
      pending.submissionError =
        e.message ||
        'Bridge submission stopped after one or more deposits were sent.';

      pending.submissionComplete = false;
      saveCryLoBridgePending(pending);

      const partial =
        describeCryLoBridgeSubmissionFailure(pending);

      setBridgeStatus(
        `partial bridge submitted — ${partial.submittedText} CryLo is processing`
      );

      setBridgeProgress(
        'in',
        3,
        'Bridge partially submitted',
        `${partial.submittedText} CryLo was sent and is still processing. ` +
        `${partial.remainingText} CryLo was not submitted.`
      );

      pollCryLoBridgeStatus();
      return;
    }

    setBridgeStatus(
      e.message ||
      'Bridge failed.'
    );

    setBridgeFailure(
      'in',
      e.message ||
      'Bridge failed.'
    );
  }
}

let cryloBridgePollTimer = null;
let cryloBridgePollBusy = false;

function pollCryLoBridgeStatus() {
  if (cryloBridgePollTimer) {
    clearInterval(cryloBridgePollTimer);
    cryloBridgePollTimer = null;
  }

  const pollOnce = async () => {
    if (cryloBridgePollBusy) return;
    cryloBridgePollBusy = true;

    try {
      const pending = loadCryLoBridgePending();

      if (!pending?.deposits?.length) {
        if (cryloBridgePollTimer) {
          clearInterval(cryloBridgePollTimer);
          cryloBridgePollTimer = null;
        }

        setBridgeButtonBusy('in', false);
        return;
      }

      let changed = false;

      for (const deposit of pending.deposits) {
        if (deposit.processed || !deposit.paymentId) continue;

        try {
          const res =
            await window.crylo.bridgeStatus(
              deposit.paymentId
            );

          if (!res.ok) {
            deposit.lastStatusError =
              res.error ||
              'status check failed';
            changed = true;
            continue;
          }

          deposit.lastStatusError = '';

          // Private V3 status reveals a state only; neither native L1
          // identifiers nor an unprotected Nexus mint hash are returned.
          if (res.status === 'minted') {
            deposit.processed = true;
            deposit.nexusTx = 'private mint confirmed';
            deposit.submissionState = 'minted';
            changed = true;
          }
        } catch (error) {
          deposit.lastStatusError =
            error?.message ||
            String(error);
          changed = true;
        }
      }

      if (changed) {
        saveCryLoBridgePending(pending);
      }

      const total =
        pending.deposits.length;

      const processed =
        pending.deposits.filter(
          deposit => deposit.processed
        );

      const processedCount =
        processed.length;

      const allProcessed =
        total > 0 &&
        processedCount === total;

      const mintTxs =
        processed
          .map(deposit => deposit.nexusTx)
          .filter(Boolean);

      if (mintTxs.length) {
        setBridgeField(
          'bridge-nexus-tx',
          mintTxs.join(', ')
        );
      }

      if (allProcessed) {
        if (cryloBridgePollTimer) {
          clearInterval(cryloBridgePollTimer);
          cryloBridgePollTimer = null;
        }

        const submittedAmount =
          sumCryLoBridgeDeposits(
            pending.deposits
          );

        const submittedText =
          formatCryLoBridgeAmount(
            submittedAmount
          );

        const requestedAmount = pending.requestedAmount
          ? BigInt(cryloToAtomic(String(pending.requestedAmount))) : submittedAmount;

        const requestedText =
          formatCryLoBridgeAmount(
            requestedAmount
          );

        // A private mint status proves the entire amount of that intent.
        // A lost wallet RPC response is not a partial deposit once it mints.
        const amountsKnown = pending.deposits.every(deposit =>
          deposit.amount != null && deposit.amount !== '');
        const wasPartial = amountsKnown && submittedAmount < requestedAmount;

        if (wasPartial) {
          const remainingAmount = requestedAmount - submittedAmount;

          const remainingText =
            formatCryLoBridgeAmount(
              remainingAmount
            );

          setBridgeStatus(
            `✅ ${submittedText} CryLo minted to wCryLo; ${remainingText} CryLo was not submitted`
          );

          setBridgeProgress(
            'in',
            4,
            '✅ Partial Bridge Complete',
            `${submittedText} CryLo → ${submittedText} wCryLo completed. ` +
            `${remainingText} CryLo from the ${requestedText} CryLo request was not submitted.`
          );

          setBridgeButtonBusy('in', false);
        } else {
          setBridgeStatus(
            '✅ Mint completed — wCryLo received.'
          );

          setBridgeComplete(
            'in',
            amountsKnown ? submittedText : 'Deposited amount',
            'CryLo',
            'wCryLo',
            mintTxs.length
              ? `Nexus TX: ${mintTxs.join(', ')}`
              : ''
          );

          resetBridgeFormAfterMint();
        }

        localStorage.removeItem(
          'cryloBridgePending'
        );

        await refreshBridgeRelatedViews();
        await refreshNexusWcryloBalance();
        await refreshNexusGasStatus();

        if (typeof updateBalance === 'function') {
          await updateBalance();
        }

        setTimeout(
          refreshBridgeRelatedViews,
          3000
        );

        setTimeout(
          refreshBridgeRelatedViews,
          10000
        );

        setTimeout(async () => {
          if (typeof updateBalance === 'function') {
            await updateBalance();
          }

          await refreshNexusWcryloBalance();
        }, 5000);

        setTimeout(async () => {
          if (typeof updateBalance === 'function') {
            await updateBalance();
          }

          await refreshNexusWcryloBalance();
        }, 15000);

        return;
      }

      const submittedAmount =
        formatCryLoBridgeAmount(
          sumCryLoBridgeDeposits(
            pending.deposits
          )
        );

      const statusErrors =
        pending.deposits
          .map(deposit => deposit.lastStatusError)
          .filter(Boolean);

      setBridgeButtonBusy('in', true);

      setBridgeStatus(
        `${processedCount}/${total} bridge deposit${total === 1 ? '' : 's'} minted` +
        (pending.submissionError ? ' · ' + pending.submissionError : '')
      );

      setBridgeProgress(
        'in',
        3,
        pending.submissionError ? 'Checking incomplete submission' : 'Waiting for confirmations',
        `${submittedAmount} CryLo submitted · ` +
        `${processedCount}/${total} deposit${total === 1 ? '' : 's'} minted.` +
        (pending.submissionError ? ' ' + pending.submissionError : '') +
        (
          statusErrors.length
            ? ' A status check is temporarily unavailable; Electron will retry automatically.'
            : ''
        )
      );
    } catch (e) {
      console.error(
        'CryLo bridge status reconciliation failed:',
        e
      );

      setBridgeStatus(
        'Bridge is still pending. Status check will retry automatically.'
      );

      setBridgeProgress(
        'in',
        3,
        'Waiting for confirmations',
        'Electron could not read the bridge status on this check. ' +
        'The pending bridge has been preserved and will be checked again.'
      );
    } finally {
      cryloBridgePollBusy = false;
    }
  };

  pollOnce();

  cryloBridgePollTimer =
    setInterval(
      pollOnce,
      10000
    );
}


async function buyBackNexusNFT(tokenId) {
  const statusEl = document.getElementById('nexus-status');

  statusEl.textContent = `Processing buyback for NFT #${tokenId}...`;

  const gasCheck = await ensureNexusGasForAction('NFT buyback', NEXUS_GAS_ESTIMATES.nftBuyback);
  if (!gasCheck.ok) {
    statusEl.textContent = gasCheck.cancelled ? 'Buyback cancelled.' : `Buyback failed: ${gasCheck.error}`;
    return;
  }

  try {
    const result = await window.crylo.nexusBuyBackNft(tokenId, State.walletName, State.address);

    if (!result.ok) {
      statusEl.textContent =
        `Buyback failed for NFT #${tokenId}: ${result.error || 'Unknown error'}`;
    }

    statusEl.textContent =
      `Buyback completed for NFT #${tokenId}. Refreshing NFT list...`;

    await loadNexusBuyback();

    statusEl.textContent =
      `Buyback completed for NFT #${tokenId}.`;
  } catch (err) {
    console.error(err);
    statusEl.textContent = 'Buyback failed.';
  }
}

async function burnNexusNFT(tokenId) {
  const statusEl = document.getElementById('nexus-status');

  statusEl.textContent = `Burning NFT #${tokenId}...`;

  const gasCheck = await ensureNexusGasForAction('NFT burn', NEXUS_GAS_ESTIMATES.nftBurn);
  if (!gasCheck.ok) {
    statusEl.textContent = gasCheck.cancelled ? 'Burn cancelled.' : `Burn failed: ${gasCheck.error}`;
    return;
  }

  try {
    const result = await window.crylo.nexusBurnNft(tokenId, State.walletName, State.address);

    if (!result.ok) {
      statusEl.textContent =
        `Burn failed for NFT #${tokenId}: ${result.error || 'Unknown error'}`;
      return;
    }

    statusEl.textContent =
      `NFT #${tokenId} burned successfully. Refreshing NFT list...`;

    await loadNexusBuyback();

    statusEl.textContent =
      `NFT #${tokenId} burned successfully. Burn refund will be processed if eligible.`;

  } catch (err) {
    console.error(err);

    statusEl.textContent =
      `Burn failed for NFT #${tokenId}`;
  }
}

async function refreshNexusWcryloBalance() {
  const el = document.getElementById('bal-wcrylo');
  if (!el) return;

  const linkedAddress = getLinkedNexusAddress();

  if (!linkedAddress) {
    el.innerHTML = `—<span class="balance-unit"> wCryLo</span>`;
    return;
  }

  try {
    const result = await window.crylo.nexusWcryloBalance(linkedAddress);

    if (!result.ok) {
      el.innerHTML = `—<span class="balance-unit"> wCryLo</span>`;
      return;
    }

    el.innerHTML = `${fmtDecimalAmount(result.balance, 4)}<span class="balance-unit"> wCryLo</span>`;
  } catch (err) {
    console.error(err);
    el.innerHTML = `—<span class="balance-unit"> wCryLo</span>`;
  }
}

async function refreshNexusStakedBalance() {
  const el = document.getElementById('bal-staked-wcrylo');
  if (!el) return;

  const linkedAddress =
    getLinkedNexusAddress();

  if (!linkedAddress) {
    el.innerHTML =
      `—<span class="balance-unit"> wCryLo</span>`;
    return;
  }

  try {
    const result =
      await window.crylo.nexusStakedBalance(linkedAddress);


    if (!result.ok) {
      el.innerHTML =
        `0.0000<span class="balance-unit"> wCryLo</span>`;
      return;
    }

    el.innerHTML =
      `${fmtDecimalAmount(result.balance, 4)}<span class="balance-unit"> wCryLo</span>`;
  } catch (err) {
    console.error(err);

    el.innerHTML =
      `0.0000<span class="balance-unit"> wCryLo</span>`;
  }
}

async function refreshNexusPendingRewards() {
  const el = document.getElementById('nexus-pending-rewards');
  if (!el) return;

  const linkedAddress =
    getLinkedNexusAddress();

  if (!linkedAddress) {
    el.textContent = '—';
    return;
  }

  try {
    const result =
      await window.crylo.nexusPendingRewards(linkedAddress);

    if (!result.ok) {
      el.textContent = '0.0000';
      return;
    }

    el.textContent = fmtDecimalAmount(result.rewards, 6);
  } catch (err) {
    console.error(err);
    el.textContent = '0.0000';
  }
}


async function ensureNexusGasForAction(
  actionLabel,
  requiredGasCryLo = NEXUS_GAS_ESTIMATES.defaultAction
) {
  const linkedAddress = getLinkedNexusAddress();

  if (!linkedAddress) {
    return {
      ok: false,
      error: 'Create or load the bound Nexus wallet first.'
    };
  }

  const status = await window.crylo.nexusGasStatus(linkedAddress);

  if (!status.ok) {
    return {
      ok: false,
      error: status.error || 'Unable to check Nexus gas.'
    };
  }

  const currentGas = Number(status.nativeGas || 0);
  const requiredGas = Number(requiredGasCryLo);

  if (
    !Number.isFinite(currentGas) ||
    currentGas < 0 ||
    !Number.isFinite(requiredGas) ||
    requiredGas <= 0
  ) {
    return {
      ok: false,
      error: 'Unable to calculate the required Nexus gas.'
    };
  }

  if (currentGas >= requiredGas) {
    return {
      ok: true,
      toppedUp: false,
      currentGas,
      requiredGas
    };
  }

  return {
    ok: false,
    insufficientGas: true,
    currentGas,
    requiredGas,
    error:
      `Not enough CRYLO gas for ${actionLabel}. ` +
      `Required balance: ${requiredGas.toFixed(6)} CRYLO. ` +
      `Current balance: ${currentGas.toFixed(6)} CRYLO. ` +
      `Open Buy Gas and purchase 0.5 wCryLo for 0.25 CRYLO.`
  };
}


async function stakeNexusWcrylo() {
  const statusEl = document.getElementById('nexus-staking-status');
  const input = document.getElementById('nexus-stake-amount');
  const amount = input.value.trim();

  if (!amount || Number(amount) <= 0) {
    statusEl.textContent = 'Enter a valid staking amount.';
    return;
  }

  const availableText = document.getElementById('bal-wcrylo')?.textContent || '0';
  const available = Number(availableText.replace(/[^0-9.]/g, '') || 0);

  if (Number(amount) > available) {
    statusEl.textContent = `Stake failed: only ${available.toFixed(4)} wCryLo available.`;
    return;
  }

  statusEl.textContent = `Checking Nexus gas for staking...`;

  const gasCheck = await ensureNexusGasForAction('staking', NEXUS_GAS_ESTIMATES.staking);

  if (!gasCheck.ok) {
    statusEl.textContent = gasCheck.cancelled
      ? 'Stake cancelled.'
      : `Stake failed: ${gasCheck.error}`;
    return;
  }

  statusEl.textContent = `Staking ${amount} wCryLo...`;

  try {
    const result = await window.crylo.nexusStakeWcrylo(amount, State.walletName, State.address);

    if (!result.ok) {
      statusEl.textContent = `Stake failed: ${(result.error || '').includes('insufficient funds') ? 'Bound Nexus wallet needs gas for staking transactions.' : (result.error || 'Unknown error')}`;
      return;
    }

    statusEl.textContent = `Staked ${amount} wCryLo successfully.`;
    input.value = '';

    await refreshNexusDashboard();
    scheduleNexusDashboardRefresh(5000);
  } catch (err) {
    console.error(err);
    statusEl.textContent = 'Stake failed.';
  }
}

async function unstakeNexusWcrylo() {
  const statusEl = document.getElementById('nexus-staking-status');
  const input = document.getElementById('nexus-stake-amount');
  const amount = input.value.trim();

  if (!amount || Number(amount) <= 0) {
    statusEl.textContent = 'Enter a valid unstaking amount.';
    return;
  }

  statusEl.textContent = 'Checking Nexus gas for unstaking...';

  const gasCheck = await ensureNexusGasForAction('unstaking', NEXUS_GAS_ESTIMATES.unstaking);
  if (!gasCheck.ok) {
    statusEl.textContent = gasCheck.cancelled ? 'Unstake cancelled.' : `Unstake failed: ${gasCheck.error}`;
    return;
  }

  statusEl.textContent = `Unstaking ${amount} wCryLo...`;

  try {
    const result = await window.crylo.nexusUnstakeWcrylo(amount, State.walletName, State.address);

    if (!result.ok) {
      statusEl.textContent = `Unstake failed: ${(result.error || '').includes('insufficient funds') ? 'Bound Nexus wallet needs gas for unstaking transactions.' : (result.error || 'Unknown error')}`;
      return;
    }

    statusEl.textContent = `Unstaked ${amount} wCryLo successfully.`;
    input.value = '';

    await refreshNexusDashboard();
    scheduleNexusDashboardRefresh(5000);
  } catch (err) {
    console.error(err);
    statusEl.textContent = 'Unstake failed.';
  }
}

async function claimNexusRewards() {
  const statusEl = document.getElementById('nexus-staking-status');

  statusEl.textContent = 'Checking Nexus gas for staking reward claim...';

  const gasCheck = await ensureNexusGasForAction('claiming staking rewards', NEXUS_GAS_ESTIMATES.claimStakingRewards);
  if (!gasCheck.ok) {
    statusEl.textContent = gasCheck.cancelled ? 'Claim cancelled.' : `Claim failed: ${gasCheck.error}`;
    return;
  }

  statusEl.textContent = 'Claiming staking rewards...';

  try {
    const result = await window.crylo.nexusClaimRewards(State.walletName, State.address);

    if (!result.ok) {
      const errorText = String(result.error || '').toLowerCase();

      if (errorText.includes('no rewards')) {
        statusEl.textContent = 'No rewards available to claim.';
        return;
      }

      statusEl.textContent =
        `Claim failed: ${result.error || 'Unknown error'}`;
      return;
    }

    statusEl.textContent =
      'Staking rewards claimed successfully.';

    await refreshNexusDashboard();
    scheduleNexusDashboardRefresh(5000);
  } catch (err) {
    console.error(err);
    statusEl.textContent = 'Claim failed.';
  }
}

function setNexusNodeDashboardText(id, value, fallback = '—') {
  const element = document.getElementById(id);

  if (!element) return;

  const usable =
    value !== undefined &&
    value !== null &&
    value !== '';

  element.textContent =
    usable ? String(value) : fallback;
}

function setNexusNodeDashboardVisible(id, visible) {
  const element = document.getElementById(id);

  if (!element) return;

  element.classList.toggle(
    'hidden',
    !visible
  );
}

function formatNexusOperatorStatusAge(seconds) {
  const value = Number(seconds);

  if (!Number.isFinite(value) || value < 0) {
    return 'Unknown';
  }

  if (value < 60) {
    return `${Math.floor(value)} sec`;
  }

  if (value < 3600) {
    return `${Math.floor(value / 60)} min`;
  }

  if (value < 86400) {
    return `${Math.floor(value / 3600)} hr`;
  }

  return `${Math.floor(value / 86400)} day`;
}

function formatNexusOperatorTimestamp(value) {
  if (!value) return 'Never';

  const timestamp = new Date(value);

  if (Number.isNaN(timestamp.getTime())) {
    return String(value);
  }

  return timestamp.toLocaleString();
}

function getConfiguredNexusOperatorAddress(configuration) {
  if (!configuration || typeof configuration !== 'object') {
    return null;
  }

  return (
    configuration.nexusAddress ||
    configuration.operatorAddress ||
    configuration.walletAddress ||
    configuration.linkedAddress ||
    configuration.address ||
    null
  );
}

function renderNexusOperatorWorkers(workers, summary) {
  const container =
    document.getElementById(
      'nexus-operator-workers'
    );

  const summaryElement =
    document.getElementById(
      'nexus-operator-worker-summary'
    );

  if (summaryElement) {
    if (!Array.isArray(workers) || workers.length === 0) {
      summaryElement.textContent =
        'No worker health records are available.';
    } else {
      summaryElement.textContent =
        `${summary?.healthy || 0} healthy · ` +
        `${summary?.unhealthy || 0} unhealthy · ` +
        `${summary?.disabled || 0} disabled`;
    }
  }

  if (!container) return;

  container.replaceChildren();

  if (!Array.isArray(workers) || workers.length === 0) {
    const empty =
      document.createElement('div');

    empty.className = 'muted';
    empty.textContent =
      'No worker status loaded.';

    container.appendChild(empty);
    return;
  }

  workers.forEach(worker => {
    const card =
      document.createElement('div');

    card.className = 'card';

    const title =
      document.createElement('strong');

    title.textContent =
      worker.name || 'Unnamed Worker';

    const state =
      document.createElement('div');

    state.className = 'muted';
    state.style.marginTop = '6px';

    if (worker.enabled === false) {
      state.textContent = 'Disabled';
    } else if (worker.healthy === true) {
      state.textContent = 'Healthy';
    } else {
      state.textContent = 'Unhealthy';
    }

    const details =
      document.createElement('div');

    details.className = 'muted';
    details.style.marginTop = '6px';
    details.style.fontSize = '12px';

    const lastSuccess =
      worker.lastSuccess ||
      worker.lastRun ||
      'Never';

    details.textContent =
      `Last activity: ${formatNexusOperatorTimestamp(lastSuccess)} · ` +
      `Errors: ${Number(worker.errors || 0)}`;

    card.appendChild(title);
    card.appendChild(state);
    card.appendChild(details);

    if (worker.message) {
      const message =
        document.createElement('div');

      message.className = 'muted';
      message.style.marginTop = '6px';
      message.style.fontSize = '12px';
      message.textContent =
        String(worker.message);

      card.appendChild(message);
    }

    container.appendChild(card);
  });
}

function renderNexusOperatorMetrics(metrics) {
  const container =
    document.getElementById(
      'nexus-operator-metrics'
    );

  if (!container) return;

  container.replaceChildren();

  const entries =
    metrics &&
    typeof metrics === 'object' &&
    !Array.isArray(metrics)
      ? Object.entries(metrics)
      : [];

  if (entries.length === 0) {
    const empty =
      document.createElement('div');

    empty.className = 'muted';
    empty.textContent =
      'No metrics loaded.';

    container.appendChild(empty);
    return;
  }

  entries.forEach(([name, rawValue]) => {
    const card =
      document.createElement('div');

    card.className = 'card';

    const label =
      document.createElement('div');

    label.className = 'muted';
    label.textContent = name;

    const value =
      document.createElement('strong');

    if (
      rawValue &&
      typeof rawValue === 'object'
    ) {
      try {
        value.textContent =
          JSON.stringify(rawValue);
      } catch {
        value.textContent =
          '[Complex value]';
      }
    } else {
      value.textContent =
        rawValue === undefined ||
        rawValue === null
          ? '—'
          : String(rawValue);
    }

    card.appendChild(label);
    card.appendChild(value);
    container.appendChild(card);
  });
}


function setNexusNodeSmartStatus({
  type = 'setup',
  eyebrow = '',
  title = '',
  message = '',
  currentStep = '—'
} = {}) {
  const statusCard =
    document.getElementById('nexus-node-status');

  if (statusCard) {
    statusCard.classList.remove(
      'setup',
      'success',
      'warning',
      'danger'
    );

    statusCard.classList.add(type);
  }

  setNexusNodeDashboardText(
    'nexus-node-status-eyebrow',
    eyebrow
  );

  setNexusNodeDashboardText(
    'nexus-node-status-title',
    title
  );

  setNexusNodeDashboardText(
    'nexus-node-status-message',
    message
  );

  setNexusNodeDashboardText(
    'nexus-node-status-current-step',
    currentStep
  );

  const icon =
    type === 'success'
      ? '✓'
      : type === 'danger'
        ? '!'
        : '●';

  setNexusNodeDashboardText(
    'nexus-node-status-icon',
    icon
  );
}

let currentNexusNodeCenterState = null;
let nexusNodeCenterRefreshPromise = null;

function requireNexusNodeCenterModules() {
  const factsApi =
    window.CryLoNodeCenterFacts;

  const stateApi =
    window.CryLoNodeCenterState;

  const rendererApi =
    window.CryLoNodeCenterRenderer;

  if (
    !factsApi ||
    !stateApi ||
    !rendererApi
  ) {
    throw new Error(
      'The Node Center production modules were not loaded.'
    );
  }

  return {
    factsApi,
    stateApi,
    rendererApi
  };
}

function renderNexusNodeCenterSnapshot({
  linkedAddress = null,
  dashboardResult = null,
  installationResult = null
} = {}) {
  const {
    factsApi,
    stateApi,
    rendererApi
  } = requireNexusNodeCenterModules();

  const facts =
    factsApi.buildNodeCenterFacts({
      linkedAddress,
      dashboardResult,
      installationResult
    });

  const nextState =
    stateApi.buildNodeCenterState(
      facts
    );

  rendererApi.renderNodeCenter(
    document,
    nextState,
    {
      actionRunning:
        nexusOperatorServiceActionRunning || nexusNodeAuthorizationInProgress
    }
  );

  currentNexusNodeCenterState =
    nextState;

  return nextState;
}

function rerenderCurrentNexusNodeCenter() {
  if (!currentNexusNodeCenterState) {
    return null;
  }

  const {
    rendererApi
  } = requireNexusNodeCenterModules();

  return rendererApi.renderNodeCenter(
    document,
    currentNexusNodeCenterState,
    {
      actionRunning:
        nexusOperatorServiceActionRunning || nexusNodeAuthorizationInProgress
    }
  );
}

function renderNexusInstallationDetails(
  installation,
  state
) {
  const result =
    installation || {};

  setNexusNodeDashboardText(
    'nexus-operator-installed-version',
    result.installedVersion || '—'
  );

  setNexusNodeDashboardText(
    'nexus-operator-bundled-version',
    result.bundledVersion || '—'
  );

  const messageElement =
    document.getElementById(
      'nexus-operator-install-action-message'
    );

  if (!messageElement) {
    return;
  }

  if (result.ok === false) {
    messageElement.textContent =
      result.error ||
      'Unable to inspect the operator installation.';
    return;
  }

  const action =
    state?.action;

  const tier =
    state?.facts?.registration?.tier === 'Validator'
      ? 'Validator'
      : 'Operator';

  if (action === 'REPAIR') {
    messageElement.textContent =
      `Required runtime files are missing or incomplete. Repair the ${tier} Node Service to continue.`;
  } else if (action === 'INSTALL') {
    messageElement.textContent =
      `Install the ${tier} Node Service once. The background service remains independent of Electron.`;
  } else if (action === 'UPDATE') {
    messageElement.textContent =
      `${tier} Node Service ${result.installedVersion || 'runtime'} is installed. Version ${result.bundledVersion || 'the latest release'} is ready.`;
  } else if (action === 'AUTHORIZE') {
    messageElement.textContent =
      `${tier} Node Service ${result.installedVersion || ''} is installed and current. Authorize the node to continue.`;
  } else if (action === 'START') {
    messageElement.textContent =
      `${tier} Node Service ${result.installedVersion || ''} is installed, current, and authorized. Start the background service.`;
  } else if (
    action === 'VERIFY' ||
    action === 'OPERATE'
  ) {
    messageElement.textContent =
      `${tier} Node Service ${result.installedVersion || ''} is installed, current, and running.`;
  } else if (action === 'ERROR') {
    messageElement.textContent =
      'Local Node Service files or processes do not prove on-chain ' +
      'Operator/Validator registration. Registration is unverified; ' +
      'node actions are unavailable until the Nexus connection works.';
  } else {
    messageElement.textContent =
      `${tier} Node Service installation status loaded.`;
  }
}


let nexusNodeRenewalRequired = false;

async function refreshNexusOperatorDashboard() {
  if (nexusNodeAuthorizationInProgress) return;
  // Serialize Node Center refreshes from tab navigation, timers and actions.
  // Never let a late request replace a newer registration verdict.
  if (nexusNodeCenterRefreshPromise) {
    return nexusNodeCenterRefreshPromise;
  }

  const refresh = refreshNexusOperatorDashboardOnce();
  nexusNodeCenterRefreshPromise = refresh;

  try {
    return await refresh;
  } finally {
    if (nexusNodeCenterRefreshPromise === refresh) {
      nexusNodeCenterRefreshPromise = null;
    }
  }
}

async function refreshNexusOperatorDashboardOnce() {
  const linkedAddress =
    getLinkedNexusAddress();

  if (!linkedAddress) {
    nexusNodeRenewalRequired = false;

    renderNexusNodeCenterSnapshot({
      linkedAddress: null,
      dashboardResult: {},
      installationResult: {}
    });

    setNexusNodeDashboardText(
      'nexus-node-registration-status',
      'No Wallet'
    );

    setNexusNodeDashboardText(
      'nexus-node-tier',
      '—'
    );

    setNexusNodeDashboardText(
      'nexus-node-stake',
      '—'
    );

    setNexusNodeDashboardText(
      'nexus-node-pending',
      '—'
    );

    setNexusNodeDashboardVisible(
      'nexus-register-operator-btn',
      false
    );

    setNexusNodeDashboardVisible(
      'nexus-register-validator-btn',
      false
    );

    setNexusNodeDashboardVisible(
      'nexus-claim-node-rewards-btn',
      false
    );

    setNexusNodeDashboardVisible(
      'nexus-unregister-node-btn',
      false
    );

    renderNexusNodeCenterSnapshot({
      linkedAddress: null,
      dashboardResult: {},
      installationResult: {}
    });

    return;
  }

  // Keep the last verified/unavailable verdict visible during refreshes.
  // Replacing it with a loading card on every poll causes a flashing banner.
  if (!currentNexusNodeCenterState) {
    setNexusNodeSmartStatus({
      type: 'setup',
      eyebrow: 'Refreshing status',
      title: 'Loading Node Center',
      message:
        'Checking registration, Node Service, connection, uptime, and reward eligibility.',
      currentStep: 'Checking Node'
    });
  }

  try {
    const [
      result,
      installation
    ] = await Promise.all([
      window.crylo
        .nexusOperatorDashboard(
          linkedAddress
        ),
      window.crylo
        .nexusOperatorInstallationStatus()
    ]);

    if (nexusNodeAuthorizationInProgress) return;
    if (!result || result.ok === false) {
      nexusNodeRenewalRequired = false;
      console.error(
        'Nexus operator dashboard request failed:',
        result?.error || 'Unknown dashboard error'
      );

      const errorState =
        renderNexusNodeCenterSnapshot({
          linkedAddress,
          dashboardResult: {
            registration: {
              available: false,
              error:
                result?.error ||
                'The current node status could not be loaded.'
            }
          },
          installationResult: {}
        });

      renderNexusInstallationDetails(
        {},
        errorState
      );

      return;
    }

    const registration =
      result.registration || {};

    const registered =
      registration.registered === true;

    const tierValue =
      String(registration.tier || '0');

    const registrationStatus =
      registration.available === false
        ? 'Unavailable'
        : registered
          ? 'Registered'
          : 'Not Registered';

    setNexusNodeDashboardText(
      'nexus-node-registration-status',
      registrationStatus
    );

    const currentTierLabel =
      registration.available === false
        ? 'Unavailable'
        : !registered
          ? 'Not Registered'
          : tierValue === '2'
            ? 'Validator'
            : 'Operator';

    setNexusNodeDashboardText(
      'nexus-node-tier',
      currentTierLabel
    );

    setNexusNodeDashboardText(
      'nexus-node-stake',
      `${registration.stake || '0'} wCryLo`
    );

    setNexusNodeDashboardText(
      'nexus-node-pending',
      `${registration.pending || '0'} wCryLo`
    );

    setNexusNodeDashboardText(
      'nexus-node-operator-required',
      `${registration.operatorStake || '300'} wCryLo`
    );

    setNexusNodeDashboardText(
      'nexus-node-validator-required',
      `${registration.validatorStake || '750'} wCryLo`
    );

    setNexusNodeDashboardVisible(
      'nexus-claim-node-rewards-btn',
      registered
    );

    setNexusNodeDashboardVisible(
      'nexus-unregister-node-btn',
      registered
    );

    const authorization =
      result.authorization || {};

    const operatorServiceRunning =
      result.service?.installed === true &&
      (
        result.service?.active === true ||
        result.service?.running === true ||
        result.service?.status === 'active' ||
        result.service?.state === 'active' ||
        result.service?.activeState === 'active'
      );

    nexusNodeRenewalRequired =
      registered &&
      (
        operatorServiceRunning ||
        authorization.exists === true
      );

    setNexusNodeDashboardVisible(
      'nexus-operator-authorization-panel',
      registered && operatorServiceRunning
    );

    setNexusNodeDashboardText(
      'nexus-operator-authorization-status',
      authorization.status ||
        'Not Authorized'
    );

    setNexusNodeDashboardText(
      'nexus-operator-authorization-expires',
      authorization.expiresAt
        ? new Date(
            authorization.expiresAt
          ).toLocaleString()
        : '—'
    );

    const remainingSeconds =
      Number(
        authorization.remainingSeconds || 0
      );

    const remainingHours =
      Math.floor(
        remainingSeconds / 3600
      );

    const remainingMinutes =
      Math.floor(
        (remainingSeconds % 3600) / 60
      );

    setNexusNodeDashboardText(
      'nexus-operator-authorization-remaining',
      authorization.valid
        ? `${remainingHours}h ${remainingMinutes}m`
        : authorization.expired
          ? 'Expired'
          : '—'
    );

    const authorizationButton =
      document.getElementById(
        'nexus-authorize-operator-btn'
      );

    if (authorizationButton) {
      authorizationButton.textContent =
        nexusNodeRenewalRequired
          ? 'Renew 72-Hour Authorization'
          : 'Authorize Node for 72 Hours';
    }

    const configuration =
      result.configuration || {};

    const service =
      result.service || {};

    const runtime =
      result.runtime || {};

    setNexusNodeDashboardText(
      'nexus-operator-installed',
      service.installed ? 'Yes' : 'No'
    );

    // A systemd process can outlive a previous testnet registration.
    // Make it explicit that process state is not on-chain node status.
    setNexusNodeDashboardText(
      'nexus-operator-running',
      service.running
        ? registration.available === true && !registration.error
          ? 'Local Service Running'
          : 'Local Service Running (registration unverified)'
        : service.installed
          ? service.activeState || 'Stopped'
          : 'Not Installed'
    );

    setNexusNodeDashboardText(
      'nexus-operator-service-scope',
      service.serviceScope || '—'
    );

    setNexusNodeDashboardText(
      'nexus-operator-config-loaded',
      configuration.loaded
        ? 'Loaded'
        : configuration.exists
          ? 'Invalid'
          : 'Not Found'
    );

    const configuredAddress =
      getConfiguredNexusOperatorAddress(
        configuration.data
      );

    let walletMatch = 'Unknown';

    if (configuredAddress) {
      walletMatch =
        String(configuredAddress).toLowerCase() ===
        String(linkedAddress).toLowerCase()
          ? 'Matched'
          : 'Mismatch';
    } else if (configuration.loaded) {
      walletMatch = 'Address Missing';
    }

    setNexusNodeDashboardText(
      'nexus-operator-wallet-match',
      walletMatch
    );

    setNexusNodeDashboardText(
      'nexus-operator-node-id',
      runtime.nodeId || '—'
    );

    setNexusNodeDashboardText(
      'nexus-operator-updated-at',
      formatNexusOperatorTimestamp(
        runtime.updatedAt
      )
    );

    const ageText =
      formatNexusOperatorStatusAge(
        runtime.ageSeconds
      );

    setNexusNodeDashboardText(
      'nexus-operator-status-age',
      runtime.stale === true
        ? `${ageText} · Stale`
        : ageText
    );

    const serviceMessage =
      document.getElementById(
        'nexus-operator-service-message'
      );

    if (serviceMessage) {
      const messages = [];

      if (service.message) {
        messages.push(service.message);
      }

      if (configuration.error) {
        messages.push(
          `Configuration: ${configuration.error}`
        );
      }

      if (runtime.statusError) {
        messages.push(
          `Runtime status: ${runtime.statusError}`
        );
      }

      if (runtime.stale === true) {
        messages.push(
          `The saved ${currentTierLabel} Node Service status is stale.`
        );
      }

      if (messages.length === 0) {
        messages.push(
          service.running
            ? `The ${currentTierLabel} Node Service is running.`
            : `The ${currentTierLabel} Node Service is not running.`
        );
      }

      serviceMessage.textContent =
        messages.join(' ');
    }

    const verification =
      result.rewardVerification || {};

    setNexusNodeDashboardText(
      'nexus-reward-verification-status',
      verification.status ||
      'Not Connected'
    );

    setNexusNodeDashboardText(
      'nexus-reward-eligibility',
      verification.rewardEligible
        ? 'Eligible'
        : verification.connected
          ? registered
            ? verification.locallyQualified
              ? 'Consensus Pending'
              : verification.localThresholdMet
                ? 'Window Completing'
                : 'Verification Pending'
            : 'Not Registered'
          : 'Unavailable'
    );

    setNexusNodeDashboardText(
      'nexus-reward-verification-message',
      verification.message ||
      'Uptime verification status is unavailable.'
    );

    renderNexusOperatorWorkers(
      result.workers,
      result.workerSummary
    );

    renderNexusOperatorMetrics(
      result.metrics
    );

    const nodeCenterState =
      renderNexusNodeCenterSnapshot({
        linkedAddress,
        dashboardResult: result,
        installationResult:
          installation
      });

    renderNexusInstallationDetails(
      installation,
      nodeCenterState
    );

    if (registration.error) {
      // The Node Center state renderer already displays the specific error.
      // Do not overwrite it with a generic warning after rendering.
      nexusNodeRenewalRequired = false;
      console.error(
        'Nexus registration verification failed:',
        registration.error
      );
    }
  } catch (error) {
    nexusNodeRenewalRequired = false;
    console.error(
      'Unable to load Nexus operator dashboard:',
      error
    );

    const errorState =
      renderNexusNodeCenterSnapshot({
        linkedAddress,
        dashboardResult: {
          registration: {
            available: false,
            error:
              error?.message ||
              'The current node status could not be loaded.'
          }
        },
        installationResult: {}
      });

    renderNexusInstallationDetails(
      {},
      errorState
    );
  }
}

async function refreshNexusNodeStatus() {
  return refreshNexusOperatorDashboard();
}



let nexusOperatorServiceActionRunning = false;

async function refreshNexusOperatorInstallationControls() {
  rerenderCurrentNexusNodeCenter();
  return currentNexusNodeCenterState;
}

function getActiveNexusNodeTierLabel() {
  return currentNexusNodeCenterState
    ?.facts
    ?.registration
    ?.tier === 'Validator'
      ? 'Validator'
      : 'Operator';
}


async function installOrUpdateNexusOperator() {
  if (nexusOperatorServiceActionRunning) {
    return;
  }

  const messageElement =
    document.getElementById(
      'nexus-operator-install-action-message'
    );

  const tier =
    getActiveNexusNodeTierLabel();

  nexusOperatorServiceActionRunning = true;

  rerenderCurrentNexusNodeCenter();

  if (messageElement) {
    messageElement.textContent =
      `Installing the CryLoNexus ${tier} Node Service runtime...`;
  }

  try {
    const result =
      await window.crylo
        .nexusInstallOperatorService();

    if (!result?.ok) {
      throw new Error(
        result?.error ||
        `${tier} Node Service installation failed.`
      );
    }

    const warnings =
      Array.isArray(result.warnings)
        ? result.warnings.filter(Boolean)
        : [];

    if (messageElement) {
      messageElement.textContent =
        warnings.length
          ? `${tier} Node Service ${result.runtimeVersion || ''} installed. Authorize the node to start the service. ${warnings.join(' ')}`
          : `${tier} Node Service ${result.runtimeVersion || ''} installed. Authorize the node to start the service.`;
    }

    await refreshNexusOperatorDashboard();
  } catch (error) {
    console.error(
      `${tier} Node Service installation failed:`,
      error
    );

    if (messageElement) {
      messageElement.textContent =
        error?.message ||
        `${tier} Node Service installation failed.`;
    }
  } finally {
    nexusOperatorServiceActionRunning = false;

    rerenderCurrentNexusNodeCenter();
  }
}

async function controlNexusOperatorService(action) {
  if (nexusOperatorServiceActionRunning) {
    return;
  }

  const supported =
    new Set([
      'start',
      'stop',
      'restart'
    ]);

  if (!supported.has(action)) {
    return;
  }

  const messageElement =
    document.getElementById(
      'nexus-operator-install-action-message'
    );

  const tier =
    getActiveNexusNodeTierLabel();

  nexusOperatorServiceActionRunning = true;

  rerenderCurrentNexusNodeCenter();

  if (messageElement) {
    messageElement.textContent =
      `${action[0].toUpperCase()}${action.slice(1)}ing the ${tier} Node Service...`;
  }

  try {
    const result =
      await window.crylo
        .nexusControlOperatorService(
          action
        );

    if (!result?.ok) {
      throw new Error(
        result?.error ||
        `Unable to ${action} the ${tier} Node Service.`
      );
    }

    if (messageElement) {
      messageElement.textContent =
        `${tier} Node Service ${action} completed.`;
    }

    await refreshNexusOperatorDashboard();
  } catch (error) {
    console.error(
      `${tier} Node Service control failed:`,
      error
    );

    if (messageElement) {
      messageElement.textContent =
        error?.message ||
        `Unable to ${action} the ${tier} Node Service.`;
    }
  } finally {
    nexusOperatorServiceActionRunning = false;

    rerenderCurrentNexusNodeCenter();
  }
}


async function authorizeNexusOperator() {
  if (nexusNodeAuthorizationInProgress) return;
  nexusNodeAuthorizationInProgress = true;
  try {
    const button =
      document.getElementById(
        'nexus-authorize-operator-btn'
      );

    if (button) {
      button.disabled = true;
      button.textContent = 'Authorizing...';
    }

    const renewal = nexusNodeRenewalRequired;

    const result = renewal
      ? await window.crylo.nexusRenewNode(
          State.walletName,
          State.address
        )
      : await window.crylo.nexusAuthorizeOperator(
          State.walletName,
          State.address
        );

    if (!result?.ok) {
      if (!result?.cancelled) {
        alert(
          result?.error ||
          'Unable to authorize this node'
        );
      }

      return;
    }

    alert(
      (result.status === 'RECOVERED'
        ? (result.transactionSent === false
          ? (result.serviceRestarted ? 'Existing authorization completed and Node Service restarted.\n\n' : 'Existing authorization completed. Start the Node Service to resume.\n\n')
          : (result.serviceRestarted ? 'Node authorized for 72 hours and restarted.\n\n' : 'Node authorized for 72 hours. Start the Node Service to resume.\n\n'))
        : renewal
          ? 'Node renewal staged. The existing session remains active.\n\n'
          : 'Node authorized for 72 hours.\n\n') +
      `Expires: ${new Date(
        result.expiresAt
      ).toLocaleString()}`
    );

  } catch (error) {
    console.error(
      'Operator authorization failed:',
      error
    );

    alert(
      error?.message ||
      'Unable to authorize this node'
    );
  } finally {
    nexusNodeAuthorizationInProgress = false;
    const button =
      document.getElementById(
        'nexus-authorize-operator-btn'
      );

    if (button) {
      button.disabled = false;
      button.textContent =
        nexusNodeRenewalRequired
          ? 'Renew 72-Hour Authorization'
          : 'Authorize Node for 72 Hours';
    }
    await refreshNexusOperatorDashboard();
  }
}

let nexusRegistrationInProgress = false;

function setNexusRegistrationProgress(tier = '', phase = '') {
  const operatorButton =
    document.getElementById('nexus-register-operator-btn');
  const validatorButton =
    document.getElementById('nexus-register-validator-btn');

  const inProgress = !!phase;

  if (operatorButton) {
    operatorButton.disabled = inProgress;
    operatorButton.textContent =
      tier === 'Operator' && phase
        ? phase
        : 'Become Operator';
  }

  if (validatorButton) {
    validatorButton.disabled = inProgress;
    validatorButton.textContent =
      tier === 'Validator' && phase
        ? phase
        : 'Become Validator';
  }
}

async function registerNexusOperator() {
  if (nexusRegistrationInProgress) return;

  nexusRegistrationInProgress = true;

  const statusEl =
    document.getElementById('nexus-node-action-status');

  setNexusRegistrationProgress('Operator', 'Checking Gas...');
  statusEl.textContent =
    'Checking CRYLO gas for Operator registration...';

  try {
    const gasCheck = await ensureNexusGasForAction(
      'Operator registration',
      NEXUS_GAS_ESTIMATES.nodeRegistration
    );

    if (!gasCheck.ok) {
      statusEl.textContent =
        `Operator registration stopped: ${gasCheck.error}`;
      return;
    }

    setNexusRegistrationProgress(
      'Operator',
      'Registering Operator...'
    );

    statusEl.textContent =
      'Submitting Operator registration with 300 wCryLo. ' +
      'Please wait for Nexus confirmation...';

    const result =
      await window.crylo.nexusRegisterOperator(
        State.walletName,
        State.address
      );

    if (!result.ok) {
      const errorText =
        String(result.error || 'Unknown error');
      const lowerError = errorText.toLowerCase();

      statusEl.textContent =
        lowerError.includes('insufficient funds')
          ? 'Operator registration stopped: Not enough CRYLO gas. ' +
            'Use the Buy Gas button first.'
          : `Operator registration failed: ${errorText}`;
      return;
    }

    setNexusRegistrationProgress(
      'Operator',
      'Confirming Operator...'
    );

    statusEl.textContent =
      'Operator transaction confirmed. Updating Node Center...';

    await refreshNexusDashboard();
    scheduleNexusDashboardRefresh(5000);

    statusEl.textContent =
      'Operator node registered successfully.';
  } catch (err) {
    console.error(err);

    const errorText =
      String(err?.message || err || '').toLowerCase();

    statusEl.textContent =
      errorText.includes('insufficient funds')
        ? 'Operator registration stopped: Not enough CRYLO gas. ' +
          'Use the Buy Gas button first.'
        : 'Operator registration failed.';
  } finally {
    nexusRegistrationInProgress = false;
    setNexusRegistrationProgress();
  }
}

async function registerNexusValidator() {
  if (nexusRegistrationInProgress) return;

  nexusRegistrationInProgress = true;

  const statusEl =
    document.getElementById('nexus-node-action-status');

  setNexusRegistrationProgress('Validator', 'Checking Gas...');
  statusEl.textContent =
    'Checking CRYLO gas for Validator registration...';

  try {
    const gasCheck = await ensureNexusGasForAction(
      'Validator registration',
      NEXUS_GAS_ESTIMATES.nodeRegistration
    );

    if (!gasCheck.ok) {
      statusEl.textContent =
        `Validator registration stopped: ${gasCheck.error}`;
      return;
    }

    setNexusRegistrationProgress(
      'Validator',
      'Registering Validator...'
    );

    statusEl.textContent =
      'Submitting Validator registration with 750 wCryLo. ' +
      'Please wait for Nexus confirmation...';

    const result =
      await window.crylo.nexusRegisterValidator(
        State.walletName,
        State.address
      );

    if (!result.ok) {
      const errorText =
        String(result.error || 'Unknown error');
      const lowerError = errorText.toLowerCase();

      statusEl.textContent =
        lowerError.includes('insufficient funds')
          ? 'Validator registration stopped: Not enough CRYLO gas. ' +
            'Use the Buy Gas button first.'
          : `Validator registration failed: ${errorText}`;
      return;
    }

    setNexusRegistrationProgress(
      'Validator',
      'Confirming Validator...'
    );

    statusEl.textContent =
      'Validator transaction confirmed. Updating Node Center...';

    await refreshNexusDashboard();
    scheduleNexusDashboardRefresh(5000);

    statusEl.textContent =
      'Validator node registered successfully.';
  } catch (err) {
    console.error(err);

    const errorText =
      String(err?.message || err || '').toLowerCase();

    statusEl.textContent =
      errorText.includes('insufficient funds')
        ? 'Validator registration stopped: Not enough CRYLO gas. ' +
          'Use the Buy Gas button first.'
        : 'Validator registration failed.';
  } finally {
    nexusRegistrationInProgress = false;
    setNexusRegistrationProgress();
  }
}


async function unregisterNexusNode() {
  const statusEl = document.getElementById('nexus-node-action-status');

  const yes = confirm(
    'Deregister this Nexus node?\n\nYour staked wCryLo will be returned. Any pending node rewards remain separately claimable.'
  );

  if (!yes) return;

  statusEl.textContent = 'Checking Nexus gas for node deregistration...';

  const gasCheck = await ensureNexusGasForAction('node deregistration', NEXUS_GAS_ESTIMATES.nodeDeregistration);
  if (!gasCheck.ok) {
    statusEl.textContent = gasCheck.cancelled ? 'Node deregistration cancelled.' : `Node deregistration failed: ${gasCheck.error}`;
    return;
  }

  statusEl.textContent = 'Deregistering node...';

  try {
    const result = await window.crylo.nexusUnregisterNode(State.walletName, State.address);

    if (!result.ok) {
      statusEl.textContent = `Node deregistration failed: ${result.error || 'Unknown error'}`;
      return;
    }

    statusEl.textContent = 'Node deregistered successfully.';
    await refreshNexusDashboard();
    scheduleNexusDashboardRefresh(5000);
  } catch (err) {
    console.error(err);
    statusEl.textContent = 'Node deregistration failed.';
  }
}


async function claimNexusNodeRewards() {
  const statusEl = document.getElementById('nexus-node-action-status');
  statusEl.textContent = 'Checking Nexus gas for node reward claim...';

  const gasCheck = await ensureNexusGasForAction('claiming node rewards', NEXUS_GAS_ESTIMATES.claimNodeRewards);
  if (!gasCheck.ok) {
    statusEl.textContent = gasCheck.cancelled ? 'Node reward claim cancelled.' : `Node reward claim failed: ${gasCheck.error}`;
    return;
  }

  statusEl.textContent = 'Claiming node rewards...';

  try {
    const result = await window.crylo.nexusClaimNodeRewards(State.walletName, State.address);

    if (!result.ok) {
      const errorText = String(result.error || '').toLowerCase();

      if (
        errorText.includes('no rewards') ||
        errorText.includes('execution reverted')
      ) {
        statusEl.textContent = 'No node rewards available to claim.';
        return;
      }

      statusEl.textContent = `Node reward claim failed: ${result.error || 'Unknown error'}`;
      return;
    }

    statusEl.textContent = 'Node rewards claimed successfully.';
    await refreshNexusDashboard();
    scheduleNexusDashboardRefresh(5000);
  } catch (err) {
    console.error(err);
    statusEl.textContent = 'Node reward claim failed.';
  }
}



function fmtUnix(ts) {
  if (!ts) return 'Never';
  return new Date(Number(ts) * 1000).toLocaleString();
}

async function refreshNexusNativeGasBalance() {
  const linkedAddress = getLinkedNexusAddress();

  if (
    !linkedAddress ||
    !window.crylo ||
    typeof window.crylo.nexusNativeGasBalance !== 'function'
  ) {
    return null;
  }

  try {
    const result =
      await window.crylo.nexusNativeGasBalance(linkedAddress);

    if (!result?.ok) {
      return null;
    }

    const nativeGas = Number(result.nativeGas || 0);

    if (!Number.isFinite(nativeGas)) {
      return null;
    }

    const formattedNativeGas =
      fmtDecimalAmount(nativeGas, 6);

    const nativeEl =
      document.getElementById('nexus-gas-native');

    if (nativeEl) {
      nativeEl.textContent =
        `Native Gas: ${formattedNativeGas} CRYLO`;
    }

    const headerGasEl =
      document.getElementById('bal-crylo-gas');

    if (headerGasEl) {
      headerGasEl.innerHTML =
        `${formattedNativeGas}` +
        `<span class="balance-unit"> CRYLO</span>`;
    }

    return {
      ok: true,
      nativeGas
    };
  } catch (error) {
    console.error(
      'Fast Nexus native-gas refresh failed:',
      error
    );

    return null;
  }
}


async function refreshNexusGasStatus() {
  const statusEl = document.getElementById('nexus-gas-status');
  const nativeEl = document.getElementById('nexus-gas-native');
  const starterEl = document.getElementById('nexus-gas-starter');
  const dailyEl = document.getElementById('nexus-gas-daily');
  const activityEl = document.getElementById('nexus-gas-activity');
  const purchaseValueEl =
    document.getElementById('nexus-gas-purchase-value');

  const linkedAddress = getLinkedNexusAddress();

  if (!linkedAddress) {
    if (statusEl) {
      statusEl.textContent =
        'Gas status: Create/bind a Nexus wallet first.';
    }

    const headerGasEl =
      document.getElementById('bal-crylo-gas');

    if (headerGasEl) {
      headerGasEl.innerHTML =
        '—<span class="balance-unit"> CRYLO</span>';
    }

    const starterRow =
      document.getElementById('nexus-starter-gas-row');

    if (starterRow) {
      starterRow.style.display = '';
    }

    return;
  }

  try {
    const result = await window.crylo.nexusGasStatus(linkedAddress);

    if (!result.ok) {
      if (statusEl) {
        statusEl.textContent =
          `Gas status: ${result.error || 'Unavailable'}`;
      }

      return null;
    }

    State.gasPolicy = {
      starterGasAmount:
        Number(result.starterGasAmount),
      lowGasThreshold:
        Number(result.lowGasThreshold),
      purchaseRateNativePerWcrylo:
        Number(result.purchaseRateNativePerWcrylo),
      minimumTreasuryReserve:
        Number(result.minimumTreasuryReserve)
    };

    if (purchaseValueEl) {
      const minimumPurchaseValue =
        NEXUS_GAS_PURCHASE_MIN_WCRYLO *
        State.gasPolicy.purchaseRateNativePerWcrylo;

      purchaseValueEl.textContent =
        `0.5 wCryLo purchases ` +
        `${fmtDecimalAmount(minimumPurchaseValue, 6)} CRYLO`;
    }

    const now = Date.now() / 1000;
    const active = result.lastActivityAt && (now - result.lastActivityAt) <= (3 * 24 * 60 * 60);

    if (statusEl) {
      statusEl.textContent = result.canClaim
        ? 'Gas status: Daily gas available'
        : `Gas status: ${active ? 'Active / cooldown' : 'Inactive until Nexus activity'}`;
    }

    const formattedNativeGas =
      fmtDecimalAmount(result.nativeGas, 6);

    if (nativeEl) {
      nativeEl.textContent =
        `Native Gas: ${formattedNativeGas} CRYLO`;
    }

    const headerGasEl =
      document.getElementById('bal-crylo-gas');

    if (headerGasEl) {
      headerGasEl.innerHTML =
        `${formattedNativeGas}` +
        `<span class="balance-unit"> CRYLO</span>`;
    }

    const starterRow =
      document.getElementById('nexus-starter-gas-row');

    if (starterRow) {
      starterRow.style.display =
        result.starterGasClaimed ? 'none' : '';
    }

    if (starterEl && !result.starterGasClaimed) {
      const registryState = result.registered
        ? 'Registered'
        : 'Not registered';

      starterEl.textContent =
        `Starter Gas: ${fmtDecimalAmount(result.starterGasAmount, 6)} CRYLO` +
        ` · Not sent` +
        ` · Wallet: ${registryState}`;
    }

    if (dailyEl) {
      dailyEl.textContent =
        `Daily Gas: ${fmtDecimalAmount(result.dailyGasAmount, 6)} CRYLO` +
        ` · Vault: ${fmtDecimalAmount(result.vaultBalance, 4)} CRYLO`;
    }
    if (activityEl) {
      activityEl.textContent =
        `Last Activity: ${fmtUnix(result.lastActivityAt)} · Last Claim: ${fmtUnix(result.lastGasClaimAt)}`;
    }

    const refreshedEl =
      document.getElementById('nexus-gas-last-refreshed');

    if (refreshedEl) {
      refreshedEl.textContent =
        `Last refreshed: ${new Date().toLocaleString()}`;
    }

    // Return the same status used to paint the UI so callers can
    // determine whether starter gas has actually reached the wallet.
    return result;
  } catch (err) {
    console.error(err);

    if (statusEl) {
      statusEl.textContent = 'Gas status: error';
    }

    return null;
  }
}

async function claimNexusDailyGas() {
  const statusEl = document.getElementById('nexus-gas-action-status');
  if (statusEl) statusEl.textContent = 'Claiming daily gas...';

  try {
    const result = await window.crylo.nexusClaimDailyGas(State.walletName, State.address);

    if (!result.ok) {
      const err = String(result.error || '').toLowerCase();
      if (statusEl) {
        statusEl.textContent = err.includes('daily gas unavailable') || err.includes('execution reverted')
          ? 'Daily gas is not available yet. Wait for the 24-hour cooldown or perform a Nexus activity if inactive.'
          : `Claim failed: ${result.error || 'Unknown error'}`;
      }
      return;
    }

    if (statusEl) statusEl.textContent = `Daily gas claimed: ${result.txHash}`;
    await refreshNexusDashboard();
    scheduleNexusDashboardRefresh(5000);
  } catch (err) {
    console.error(err);
    if (statusEl) statusEl.textContent = 'Claim failed.';
  }
}

function openNexusGasPurchase() {
  switchTab('nexus');

  setTimeout(() => {
    const input =
      document.getElementById('nexus-buy-gas-amount');

    const statusEl =
      document.getElementById('nexus-gas-action-status');

    if (input) {
      const currentAmount = Number(input.value || 0);

      if (
        !Number.isFinite(currentAmount) ||
        currentAmount < NEXUS_GAS_PURCHASE_MIN_WCRYLO
      ) {
        input.value =
          String(NEXUS_GAS_PURCHASE_MIN_WCRYLO);
      }

      input.scrollIntoView({
        behavior: 'smooth',
        block: 'center'
      });

      input.focus();
      input.select();
    }

    if (statusEl) {
      statusEl.textContent =
        `Enter at least ` +
        `${NEXUS_GAS_PURCHASE_MIN_WCRYLO} wCryLo, ` +
        `then select Buy Gas.`;
    }
  }, 100);
}


async function buyNexusGasWithWcrylo() {
  const statusEl = document.getElementById('nexus-gas-action-status');
  const input = document.getElementById('nexus-buy-gas-amount');
  const amount = input ? input.value.trim() : '';

  const numericAmount = Number(amount);

  if (!amount || !Number.isFinite(numericAmount) || numericAmount <= 0) {
    if (statusEl) {
      statusEl.textContent = 'Enter a valid wCryLo amount.';
    }
    return;
  }

  if (numericAmount < NEXUS_GAS_PURCHASE_MIN_WCRYLO) {
    if (statusEl) {
      statusEl.textContent =
        `The minimum gas purchase is ` +
        `${NEXUS_GAS_PURCHASE_MIN_WCRYLO} wCryLo.`;
    }
    return;
  }

  if (statusEl) {
    statusEl.textContent =
      `Buying gas with ${amount} wCryLo...`;
  }

  try {
    const result = await window.crylo.nexusBuyGasWithWcrylo(amount, State.walletName, State.address);

    if (!result.ok) {
      if (statusEl) statusEl.textContent = `Buy gas failed: ${result.error || 'Unknown error'}`;
      return;
    }

    if (input) input.value = '';
    if (statusEl) statusEl.textContent = `Gas purchased: ${result.txHash}`;

    await refreshNexusDashboard();
    scheduleNexusDashboardRefresh(5000);
  } catch (err) {
    console.error(err);
    if (statusEl) statusEl.textContent = 'Buy gas failed.';
  }
}



// One history request at a time, scoped to the active bound wallet.
let nexusHistoryState = { inFlight: null, nextAttempt: 0, failures: 0, loaded: false };
const NEXUS_HISTORY_REFRESH_MS = 30000;
const NEXUS_HISTORY_BACKOFF_MAX_MS = 300000;

function resetNexusTransactionHistory() {
  nexusHistoryState = { inFlight: null, nextAttempt: 0, failures: 0, loaded: false };
  const status = document.getElementById('nexus-tx-status');
  const list = document.getElementById('nexus-tx-list');
  if (status) status.textContent = 'Open Nexus Transactions to load history.';
  if (list) list.innerHTML = '';
}

async function loadNexusTransactions() {
  if (State.activeTab !== 'nexusTx') return;
  const statusEl = document.getElementById('nexus-tx-status');
  const listEl = document.getElementById('nexus-tx-list');
  const linkedAddress = getLinkedNexusAddress();

  if (!linkedAddress) {
    if (statusEl) statusEl.textContent = 'No bound Nexus wallet loaded.';
    if (listEl) listEl.innerHTML = '';
    return;
  }

  const state = nexusHistoryState;
  if (state.inFlight) return state.inFlight;
  if (Date.now() < state.nextAttempt) return;
  const current = () => state === nexusHistoryState &&
    getLinkedNexusAddress().toLowerCase() === linkedAddress.toLowerCase();

  // Keep the last successful list and the last retry status visible. Only
  // the initial attempt needs a loading message.
  if (!state.loaded && state.failures === 0 && statusEl) {
    statusEl.textContent = 'Loading Nexus transactions...';
  }

  state.inFlight = (async () => {
    try {
      const result = await window.crylo.nexusTransactions(linkedAddress);
      if (!current()) return;
      if (!result.ok) throw new Error(result.error || 'History unavailable');
      const txs = result.transactions || [];
      state.loaded = true;
      state.failures = 0;
      state.nextAttempt = Date.now() + NEXUS_HISTORY_REFRESH_MS;
      if (statusEl) {
        statusEl.textContent = `Showing ${txs.length} Nexus transactions from blocks ${result.fromBlock}–${result.latest}.`;
      }

      if (!listEl) return;
  
      if (txs.length === 0) {
        listEl.innerHTML = `
          <div class="empty-state">
            <div class="empty-icon">🔗</div>
            No Nexus transactions found yet.
          </div>
        `;
        return;
      }
  
      listEl.innerHTML = txs.map((tx) => {
        const date = tx.timestamp
          ? new Date(tx.timestamp * 1000).toLocaleString()
          : 'Unknown date';
  
        const shortHash = tx.hash
          ? `${tx.hash.slice(0, 10)}...${tx.hash.slice(-8)}`
          : '—';
  
        return `
          <div class="tx-item">
            <div class="tx-main">
              <div class="tx-title">${tx.type}</div>
              <div class="tx-sub">${date} · Block ${tx.blockNumber}</div>
              <div class="tx-sub">TX: ${tx.hash || '—'}</div>
              <div class="tx-sub">Contract: ${tx.address || '—'}</div>
            </div>
            <div class="tx-amount">${tx.amount || ''}</div>
          </div>
        `;
      }).join('');
    } catch (err) {
      if (!current()) return;
      state.failures += 1;
      const delay = Math.min(NEXUS_HISTORY_BACKOFF_MAX_MS,
        60000 * 2 ** Math.min(state.failures - 1, 3));
      state.nextAttempt = Date.now() + delay;
      const limited = /429|too many requests|rate.?limit/i.test(String(err?.message || err));
      if (statusEl) statusEl.textContent =
        (limited ? 'Nexus is temporarily rate limited.' : 'Nexus transaction history is temporarily unavailable.') +
        (state.loaded ? ' Showing last loaded transactions.' : '') +
        ' Retrying automatically while this tab is open.';
    }
  })();

  try {
    await state.inFlight;
  } finally {
    state.inFlight = null;
  }
}


function resumePendingBridgeOperations() {
  try {
    const inboundRaw =
      localStorage.getItem('cryloBridgePending');

    if (inboundRaw) {
      const inbound = JSON.parse(inboundRaw);

      const paymentIds =
        Array.isArray(inbound.deposits)
          ? inbound.deposits
              .map(deposit => deposit?.paymentId)
              .filter(Boolean)
          : (
              Array.isArray(inbound.paymentIds)
                ? inbound.paymentIds.filter(Boolean)
                : (inbound.paymentId ? [inbound.paymentId] : [])
            );

      if (paymentIds.length > 0) {
        setBridgeButtonBusy('in', true);

        setBridgeProgress(
          'in',
          3,
          'Waiting for confirmations',
          `Resuming ${paymentIds.length} pending CryLo → wCryLo bridge deposit${paymentIds.length === 1 ? '' : 's'}.`
        );

        pollCryLoBridgeStatus();
      }
    }
  } catch (error) {
    console.error(
      'Failed to resume inbound bridge:',
      error
    );
  }

  try {
    const outboundRaw =
      localStorage.getItem(
        'cryloBridgeReleasePending'
      );

    if (outboundRaw) {
      const outbound =
        JSON.parse(outboundRaw);

      if (outbound.nexusTxHash) {
        setBridgeButtonBusy('out', true);

        setBridgeProgress(
          'out',
          3,
          'Waiting for bridge relayer',
          'Resuming the pending wCryLo → CryLo release.'
        );

        pollBridgeReleaseStatus(
          outbound.nexusTxHash
        );
      }
    }
  } catch (error) {
    console.error(
      'Failed to resume outbound bridge:',
      error
    );
  }
}

if (document.readyState === 'loading') {
  window.addEventListener(
    'DOMContentLoaded',
    () => setTimeout(
      resumePendingBridgeOperations,
      500
    )
  );
} else {
  setTimeout(
    resumePendingBridgeOperations,
    500
  );
}


window.App = {
  installOrUpdateNexusOperator,
  controlNexusOperatorService,
  authorizeNexusOperator,
  sendMax,
  toggleAdvanced,
  showSetupForm,
  backToSetupCards,
  createWallet,
  openWallet,
  restoreWallet,
  openMainScreen,
  refreshAll,
  refreshNexusDashboard,
  switchTab,
  switchWallet,
  sendTx,
  consolidateUtxos,
  copyAddress,
  copyPaymentRequest,
  toggleMining,
  refreshNexusWcryloBalance,
  refreshNexusStakedBalance,
  openNexusGasPurchase,
  buyNexusGasWithWcrylo,
  claimNexusDailyGas,
  refreshNexusGasStatus,
  refreshNexusPendingRewards,
  claimNexusRewards,
  stakeNexusWcrylo,
  unstakeNexusWcrylo,
  refreshNexusNodeStatus,
  refreshNexusOperatorDashboard,
  registerNexusOperator,
  registerNexusValidator,
  claimNexusNodeRewards,
  unregisterNexusNode,
  startCryLoBridgeIn,
  startCryLoBridgeOut,
  createBoundNexusWallet,
  loadNexusBuyback,
  loadNexusTransactions,
  buyBackNexusNFT,
  burnNexusNFT,
  initMiningTab
};

