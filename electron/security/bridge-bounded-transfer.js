'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { INPUT_BUDGET, checkedPlan } = require('./bounded-payment-plan');
const { prepareSponsoredBridge, sponsorshipDigest } = require('./sponsored-bridge-plan');
const { assertWindowsPrivatePath, protectNewDirectory, writeNewPrivateFile } = require('./renewal-private-storage');

const PAYMENT = /^[0-9a-f]{16}$/i;
const HASH = /^[0-9a-f]{64}$/i;
const UINT = /^[1-9][0-9]{0,19}$/;
const MAX = 18446744073709551615n;
const TIMEOUT = 300000;

function exactNativeResponse(data) {
  // Node's JSON.parse source supplies the original integer token. Unsafe
  // integers are never accepted after rounding, even on an older runtime.
  return JSON.parse(data, (_, value, context) => {
    if (typeof value !== 'number') return value;
    const raw = context?.source;
    if (typeof raw === 'string' && !/^-?(0|[1-9][0-9]*)$/.test(raw))
      throw new Error('Native response integer token required');
    if (Number.isSafeInteger(value)) return value;
    if (typeof raw === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(raw) &&
        BigInt(raw) <= MAX) return raw;
    throw new Error('Invalid or inexact native response');
  });
}

function validIntent(intent) {
  return intent && typeof intent.paymentId === 'string' && PAYMENT.test(intent.paymentId) &&
    typeof intent.sourceAddress === 'string' && intent.sourceAddress.length >= 50 && intent.sourceAddress.length <= 256 &&
    typeof intent.destination === 'string' && intent.destination.length >= 50 && intent.destination.length <= 256 &&
    typeof intent.amountAtomic === 'string' && UINT.test(intent.amountAtomic) && BigInt(intent.amountAtomic) <= MAX;
}

function formatAtomic(text) {
  const amount = BigInt(text);
  return String(amount / 100000000000n) + '.' + String(amount % 100000000000n).padStart(11, '0');
}

// The wallet's existing private user-data path is retained. Persist only
// identifiers/amounts before any relay, never signed metadata or status tokens.
function inboundJournal(root) {
  const directory = path.join(root, 'bridge-inbound-journal');
  const file = path.join(directory, 'pending.json');
  function syncDirectory(dir = directory) {
    if (process.platform !== 'win32') {
      const fd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
  }
  function verifyDirectory() {
    const st = fs.lstatSync(directory);
    if (!st.isDirectory() || st.isSymbolicLink() ||
        (process.platform !== 'win32' && (st.mode & 0o077) !== 0) ||
        (typeof process.getuid === 'function' && st.uid !== process.getuid()))
      throw new Error('Insecure pending bridge directory');
    assertWindowsPrivatePath(directory, true);
  }
  function read() {
    try {
      verifyDirectory();
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() ||
          (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid()))
        throw new Error('Insecure pending bridge record');
      assertWindowsPrivatePath(file);
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value.version !== 1 || !validIntent(value) ||
          !Array.isArray(value.hashes) || !value.hashes.length || value.hashes.length > 4096 ||
          value.hashes.some(h => typeof h !== 'string' || !HASH.test(h)) ||
          new Set(value.hashes.map(h => h.toLowerCase())).size !== value.hashes.length)
        throw new Error('Invalid pending bridge record');
      return value;
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new Error('Pending bridge record unavailable; no new deposit may be submitted');
    }
  }
  return {
    read,
    record(intent, hashes) {
      if (!validIntent(intent)) throw new Error('Invalid bridge intent');
      // Protect only this new subdirectory, never the user's existing wallet directory.
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
        protectNewDirectory(directory);
        syncDirectory(root);
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
      verifyDirectory();
      const entry = { version: 1, paymentId: intent.paymentId, sourceAddress: intent.sourceAddress,
        destination: intent.destination, amountAtomic: intent.amountAtomic, hashes };
      writeNewPrivateFile(file, Buffer.from(JSON.stringify(entry) + '\n'));
      const fd = fs.openSync(file, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      syncDirectory();
    },
    clearMinted(paymentId) {
      const entry = read();
      if (entry && entry.paymentId.toLowerCase() === paymentId.toLowerCase()) {
        fs.unlinkSync(file);
        syncDirectory();
      }
    }
  };
}

async function executeBoundedBridge({ intent, rpc, network, confirm, journal, sponsorship }) {
  let plan, recordAttempted = false, submitted = 0;
  try {
    if (!validIntent(intent)) throw new Error('Invalid bridge intent');
    const previous = journal.read();
    if (previous) return { ok: false, uncertain: true, existingPaymentId: previous.paymentId,
      error: 'A previous bridge remains unresolved. No new transfer was submitted.' };

    async function verifyWallet() {
      const info = await network();
      if (info?.nettype !== 'testnet' || info.testnet !== true)
        throw new Error('Bounded bridge candidate requires CryLo testnet');
      const current = await rpc('get_address', { account_index: 0 });
      if (current?.address !== intent.sourceAddress) throw new Error('Active wallet changed');
    }

    await verifyWallet();
    const balance = await rpc('get_balance', { account_index: 0 });
    let result, authorization;
    if (sponsorship) {
      const unlocked = balance.unlocked_balance;
      if (typeof unlocked === 'number' && !Number.isSafeInteger(unlocked)) throw Error('Inexact balance');
      ({ plan, authorization } = await prepareSponsoredBridge({ intent, quote: sponsorship.quote,
        unlockedAtomic: String(unlocked), rpc }));
    } else {
      result = await rpc('transfer_split', {
      destinations: [{ address: intent.destination, amount: intent.amountAtomic }],
      account_index: 0, priority: 0, unlock_time: 0, ring_size: 22,
      do_not_relay: true, get_tx_keys: false, get_tx_hex: false,
      get_tx_metadata: true, max_inputs_per_tx: INPUT_BUDGET
    }, TIMEOUT);
      plan = checkedPlan(result, { operation: 'payment', amountAtomic: intent.amountAtomic,
        unlockedAtomic: balance.unlocked_balance });
    }
    const summary = plan.summary;
    const approved = await confirm({
      title: 'Confirm CryLo bridge deposit',
      message: (authorization ? [
        'Deposit and Nexus receipt: ' + formatAtomic(intent.amountAtomic) + ' CryLo / wCryLo',
        'Your fees: 0 CryLo',
        'Your total debit: ' + formatAtomic(summary.totalAtomic) + ' CryLo',
        'Gas Treasury contribution: ' + formatAtomic(authorization.treasuryContributionAtomic) + ' CryLo',
        summary.inputCount + ' inputs across ' + summary.transactionCount + ' native transaction(s)',
        'One private bridge request. Minting waits for both your deposit and the treasury contribution to confirm. Submission cannot be undone.'
      ] : [
        'Deposit: ' + formatAtomic(summary.amountAtomic) + ' CryLo',
        'Total network fees: ' + formatAtomic(summary.feeAtomic) + ' CryLo',
        'Total debit: ' + formatAtomic(summary.totalAtomic) + ' CryLo',
        summary.inputCount + ' inputs across ' + summary.transactionCount + ' native transaction(s)',
        'One private bridge request. Transactions may confirm separately. Submission cannot be undone.'
      ]).join('\n\n')
    });
    if (!approved) return { ok: false, cancelled: true, error: 'Bridge cancelled; no CryLo submitted.' };

    await verifyWallet();
    const fresh = await rpc('get_balance', { account_index: 0 });
    // Reuse the exact plan checker for current balance and all token validation.
    if (authorization) {
      const unlocked = fresh.unlocked_balance;
      if ((typeof unlocked !== 'string' || !/^[0-9]+$/.test(unlocked)) &&
          (typeof unlocked !== 'number' || !Number.isSafeInteger(unlocked) || unlocked < 0)) throw Error('Invalid balance');
      if (BigInt(unlocked) < BigInt(summary.totalAtomic)) throw Error('Balance changed');
      // The server reserves real native treasury funds for exactly these hashes
      // and the original private request BEFORE the wallet journals or relays.
      // Never expose transaction metadata to the API or renderer.
      const ack = await sponsorship.authorize(authorization);
      if (!ack || ack.ok !== true || ack.paymentId !== intent.paymentId ||
          ack.authorizationDigest !== sponsorshipDigest(intent.destination, authorization))
        throw Error('Native treasury sponsorship unavailable');
      await verifyWallet();
    } else {
      checkedPlan(result, { operation: 'payment', amountAtomic: intent.amountAtomic,
        unlockedAtomic: fresh.unlocked_balance });
    }
    recordAttempted = true;
    journal.record(intent, summary.hashes);

    for (const batch of plan.batches) {
      await verifyWallet();
      const ack = await rpc('relay_tx', { hex: batch.metadata }, TIMEOUT);
      if (!ack || ack.tx_hash !== batch.hash) throw new Error('Native relay acknowledgment mismatch');
      submitted++;
    }
    await rpc('store', {});
    // The record is retained until the private status capability authenticates
    // minting of this whole intent, not merely until L1 submission succeeds.
    return { ok: true, tx_hash_list: [...summary.hashes] };
  } catch (_) {
    if (recordAttempted) return { ok: false, uncertain: true,
      tx_hash_list: plan ? [...plan.summary.hashes] : [], acknowledged: submitted,
      error: 'Bridge submission incomplete or uncertain. Checking the existing deposit; do not retry.' };
    return { ok: false, error: 'Native bridge plan could not be prepared or authorized. No CryLo submitted.' };
  }
}

module.exports = { executeBoundedBridge, inboundJournal, exactNativeResponse, validIntent };

