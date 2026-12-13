'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { INPUT_BUDGET, checkedPlan } = require('./bounded-payment-plan');

const HASH = /^[0-9a-f]{64}$/;
const TIMEOUT = 300000;

function formatAtomic(value) {
  const n = BigInt(value);
  return String(n / 100000000000n) + '.' +
    String(n % 100000000000n).padStart(11, '0');
}

function journal(directory, address) {
  const name = crypto.createHash('sha256').update('testnet:' + address).digest('hex');
  const file = path.join(directory, name + '.json');
  return {
    read() {
      try {
        const value = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (value.version !== 1 || !Array.isArray(value.hashes) || !value.hashes.length ||
            value.hashes.some(h => typeof h !== 'string' || !HASH.test(h)) ||
            new Set(value.hashes).size !== value.hashes.length)
          throw new Error('Invalid pending payment record');
        return value;
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw new Error('Pending payment record unavailable; do not retry');
      }
    },
    record(hashes) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ version: 1, hashes }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      // On POSIX, also persist the directory entry before submission.
      if (process.platform !== 'win32') {
        const dirFd = fs.openSync(directory, 'r');
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      }
    },
    clear() {
      fs.unlinkSync(file);
    }
  };
}

async function executeBounded({ rpc, network, confirm, getJournal, request }) {
  const { operation, sourceAddress, destination, amountAtomic, paymentId = '' } = request || {};
  let plan;
  let recorded = false;
  let submitted = 0;
  try {
    if (!['payment', 'consolidation'].includes(operation) ||
        typeof sourceAddress !== 'string' || !sourceAddress || sourceAddress.length > 256)
      throw new Error('Invalid wallet operation');
    if (operation === 'payment' && (typeof destination !== 'string' || !destination ||
        destination.length > 256 || typeof amountAtomic !== 'string' ||
        !/^[1-9][0-9]{0,15}$/.test(amountAtomic) ||
        !Number.isSafeInteger(Number(amountAtomic)) ||
        typeof paymentId !== 'string' || paymentId.length > 64))
      throw new Error('Invalid or inexact payment request');

    async function verifyWallet() {
      const info = await network();
      if (info.nettype !== 'testnet' || info.testnet !== true)
        throw new Error('Bounded wallet candidate requires CryLo testnet');
      const current = await rpc('get_address', { account_index: 0 });
      if (current.address !== sourceAddress)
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
        pending.clear();
        return { ok: false, recovered: true, hashes: previous.hashes,
          error: 'Prior submission confirmed. Review transaction history before starting a new payment.' };
      }
      return { ok: false, uncertain: true, hashes: previous.hashes,
        error: 'Previous submission remains unresolved. Review transaction history; no new payment was submitted.' };
    }

    const balance = await rpc('get_balance', { account_index: 0 });
    const params = { account_index: 0, ring_size: 22, do_not_relay: true,
      get_tx_keys: false, get_tx_hex: false, get_tx_metadata: true, max_inputs_per_tx: INPUT_BUDGET };
    let result;
    if (operation === 'payment') {
      params.destinations = [{ address: destination, amount: Number(amountAtomic) }];
      if (paymentId) params.payment_id = paymentId;
      result = await rpc('transfer_split', params, TIMEOUT);
    } else {
      Object.assign(params, { address: sourceAddress, outputs: 1, below_amount: 0,
        subaddr_indices_all: true });
      result = await rpc('sweep_all', params, TIMEOUT);
    }
    plan = checkedPlan(result, { operation, amountAtomic: Number(amountAtomic),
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
    if (!Number.isSafeInteger(fresh.unlocked_balance) ||
        BigInt(fresh.unlocked_balance) < BigInt(summary.totalAtomic))
      throw new Error('Unlocked balance changed; create a new plan');
    // Record hashes only, before any irreversible submission. Never persist metadata.
    pending.record(summary.hashes);
    recorded = true;
    for (const batch of plan.batches) {
      await verifyWallet();
      const ack = await rpc('relay_tx', { hex: batch.metadata }, TIMEOUT);
      if (!ack || ack.tx_hash !== batch.hash) throw new Error('Submission acknowledgment mismatch');
      submitted++;
    }
    await rpc('store', {});
    pending.clear();
    return { ok: true, summary };
  } catch (_) {
    // Avoid exposing RPC bodies, metadata or unknown secret-bearing errors.
    return recorded ? { ok: false, uncertain: true, hashes: plan.summary.hashes, submitted,
      acknowledgedAmountAtomic: plan.batches.slice(0, submitted).reduce((sum, batch) => sum + BigInt(batch.amountAtomic), 0n).toString(),
      error: 'Submission incomplete or uncertain. Review transaction history before any further payment.' } :
      { ok: false, error: 'Payment plan could not be prepared or authorized. No submission was attempted.' };
  }
}

module.exports = { executeBounded, journal, formatAtomic };
