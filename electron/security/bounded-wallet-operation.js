'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { INPUT_BUDGET, checkedPlan } = require('./bounded-payment-plan');
const { assertWindowsPrivatePath, protectNewDirectory, writeNewPrivateFile } = require('./renewal-private-storage');

const HASH = /^[0-9a-f]{64}$/i;
const MAX = 18446744073709551615n;
const TIMEOUT = 300000;

function formatAtomic(value) {
  const n = BigInt(value);
  return String(n / 100000000000n) + '.' +
    String(n % 100000000000n).padStart(11, '0');
}

function validHashes(hashes) {
  return Array.isArray(hashes) && hashes.length > 0 && hashes.length <= 4096 &&
    hashes.every(h => typeof h === 'string' && HASH.test(h)) &&
    new Set(hashes.map(h => h.toLowerCase())).size === hashes.length;
}

// Use the same private storage controls as the existing inbound bridge journal.
function journal(directory, address) {
  const name = crypto.createHash('sha256').update('testnet:' + address).digest('hex');
  const file = path.join(directory, name + '.json');
  function syncDirectory(dir = directory) {
    if (process.platform !== 'win32') {
      const fd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
  }
  function verifyPath(filePath, isDirectory) {
    const st = fs.lstatSync(filePath);
    if ((isDirectory ? !st.isDirectory() : !st.isFile()) || st.isSymbolicLink() ||
        (process.platform !== 'win32' && (st.mode & 0o077) !== 0) ||
        (typeof process.getuid === 'function' && st.uid !== process.getuid()))
      throw new Error('Insecure pending payment storage');
    assertWindowsPrivatePath(filePath, isDirectory);
  }
  function read() {
    try {
      verifyPath(directory, true);
      verifyPath(file, false);
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value.version !== 1 || !validHashes(value.hashes))
        throw new Error('Invalid pending payment record');
      return value;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new Error('Pending payment record unavailable; do not retry');
    }
  }
  return {
    read,
    record(hashes) {
      if (!validHashes(hashes)) throw new Error('Invalid payment hashes');
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
        protectNewDirectory(directory);
        syncDirectory(path.dirname(directory));
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
      verifyPath(directory, true);
      writeNewPrivateFile(file, Buffer.from(JSON.stringify({ version: 1, hashes }) + '\n'));
      const fd = fs.openSync(file, 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      syncDirectory();
    },
    clear(hashes) {
      const current = read();
      if (!current || !validHashes(hashes) ||
          JSON.stringify(current.hashes) !== JSON.stringify(hashes))
        throw new Error('Pending payment record changed; do not retry');
      fs.unlinkSync(file);
      syncDirectory();
    }
  };
}

async function executeBounded({ rpc, network, confirm, getJournal, request }) {
  const { operation, sourceAddress, destination, amountAtomic, paymentId = '' } = request || {};
  let plan;
  let recordAttempted = false;
  let submitted = 0;
  try {
    if (!['payment', 'consolidation'].includes(operation) ||
        typeof sourceAddress !== 'string' || !sourceAddress || sourceAddress.length > 256)
      throw new Error('Invalid wallet operation');
    if (operation === 'payment' && (typeof destination !== 'string' || !destination ||
        destination.length > 256 || typeof amountAtomic !== 'string' ||
        !/^[1-9][0-9]{0,19}$/.test(amountAtomic) || BigInt(amountAtomic) > MAX ||
        typeof paymentId !== 'string' || !/^(?:[0-9a-f]{16}|[0-9a-f]{64})?$/i.test(paymentId)))
      throw new Error('Invalid or inexact payment request');

    async function verifyWallet() {
      const info = await network();
      if (info?.nettype !== 'testnet' || info.testnet !== true)
        throw new Error('Bounded wallet candidate requires CryLo testnet');
      const current = await rpc('get_address', { account_index: 0 });
      if (current?.address !== sourceAddress)
        throw new Error('Active wallet changed');
    }

    await verifyWallet();
    const pending = getJournal(sourceAddress);
    const previous = pending.read();
    if (previous) {
      // No automatic resend. Only a complete confirmed record may be cleared.
      let allConfirmed = true;
      for (const txid of previous.hashes) {
        try {
          const res = await rpc('get_transfer_by_txid', { txid, account_index: 0 });
          const tx = res && res.transfer;
          if (!tx || tx.txid !== txid || tx.type !== 'out' || !(Number(tx.confirmations) >= 1))
            allConfirmed = false;
        } catch (_) { allConfirmed = false; }
      }
      if (allConfirmed) {
        await rpc('store', {});
        pending.clear(previous.hashes);
        return { ok: false, recovered: true, hashes: previous.hashes,
          error: 'Prior submission confirmed. Review transaction history before starting a new payment.' };
      }
      return { ok: false, uncertain: true, hashes: previous.hashes,
        error: 'Previous submission remains unresolved. Review transaction history; no new payment was submitted.' };
    }

    const balance = await rpc('get_balance', { account_index: 0 });
    const params = { account_index: 0, priority: 0, unlock_time: 0, ring_size: 22, do_not_relay: true,
      get_tx_keys: false, get_tx_hex: false, get_tx_metadata: true, max_inputs_per_tx: INPUT_BUDGET };
    let result;
    if (operation === 'payment') {
      params.destinations = [{ address: destination, amount: amountAtomic }];
      if (paymentId) params.payment_id = paymentId;
      result = await rpc('transfer_split', params, TIMEOUT);
    } else {
      Object.assign(params, { address: sourceAddress, outputs: 1, below_amount: 0,
        subaddr_indices_all: true });
      result = await rpc('sweep_all', params, TIMEOUT);
    }
    plan = checkedPlan(result, { operation, amountAtomic,
      unlockedAtomic: balance.unlocked_balance });
    const summary = plan.summary;
    const target = operation === 'payment' ? destination : sourceAddress;
    const approved = await confirm({
      title: operation === 'payment' ? 'Confirm CryLo payment' : 'Confirm consolidation',
      message: [
        'Recipient: ' + target,
        'Amount: ' + formatAtomic(summary.amountAtomic) + ' CryLo',
        'Total network fees: ' + formatAtomic(summary.feeAtomic) + ' CryLo',
        'Inputs: ' + summary.inputCount + ' across ' + summary.transactionCount + ' transaction(s)',
        operation === 'payment' ? 'Total debit: ' + formatAtomic(summary.totalAtomic) + ' CryLo' :
          'Unselected unlocked balance: ' + formatAtomic(summary.unselectedUnlockedAtomic) + ' CryLo',
        'Multiple transactions may be linkable and may confirm separately. Submission cannot be undone.'
      ].join('\n\n')
    });
    if (!approved) return { ok: true, cancelled: true };

    await verifyWallet();
    const fresh = await rpc('get_balance', { account_index: 0 });
    checkedPlan(result, { operation, amountAtomic, unlockedAtomic: fresh.unlocked_balance });
    // Record hashes only, before any irreversible submission. Never persist metadata.
    recordAttempted = true;
    pending.record(summary.hashes);
    for (const batch of plan.batches) {
      await verifyWallet();
      const ack = await rpc('relay_tx', { hex: batch.metadata }, TIMEOUT);
      if (!ack || ack.tx_hash !== batch.hash) throw new Error('Submission acknowledgment mismatch');
      submitted++;
    }
    await rpc('store', {});
    pending.clear(summary.hashes);
    return { ok: true, summary };
  } catch (_) {
    // Avoid exposing RPC bodies, metadata or unknown secret-bearing errors.
    return recordAttempted ? { ok: false, uncertain: true, hashes: plan.summary.hashes, submitted,
      acknowledgedAmountAtomic: plan.batches.slice(0, submitted).reduce((sum, batch) => sum + BigInt(batch.amountAtomic), 0n).toString(),
      error: 'Submission incomplete or uncertain. Review transaction history before any further payment.' } :
      { ok: false, error: 'Payment plan could not be prepared or authorized. No submission was attempted.' };
  }
}

module.exports = { executeBounded, journal, formatAtomic };
