'use strict';

// Validate an explicitly requested native batch plan in the main process.
// Never persist or expose signed transaction metadata through a renderer IPC.
const INPUT_BUDGET = 32;
const HASH = /^[0-9a-f]{64}$/i;
const HEX = /^(?:[0-9a-f]{2})+$/i;

function atomic(value, label) {
  // Strings are exact uint64 integer tokens recovered from the native RPC.
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    return BigInt(value);
  if (typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
      BigInt(value) <= 18446744073709551615n)
    return BigInt(value);
  throw new Error('Invalid or inexact ' + label);
}

function checkedPlan(result, { operation, amountAtomic, unlockedAtomic }) {
  if (!result || typeof result !== 'object' ||
      !['payment', 'consolidation'].includes(operation))
    throw new Error('Invalid native plan');
  if (result.multisig_txset || result.unsigned_txset)
    throw new Error('Bounded plan requires an ordinary spending wallet');
  const balance = atomic(unlockedAtomic, 'unlocked balance');
  const expected = operation === 'payment' ? atomic(amountAtomic, 'payment amount') : null;
  const hashes = result.tx_hash_list;
  const n = Array.isArray(hashes) ? hashes.length : 0;
  if (!n || n > 4096 || hashes.some(h => typeof h !== 'string' || !HASH.test(h)) ||
      new Set(hashes.map(h => h.toLowerCase())).size !== n)
    throw new Error('Invalid transaction hashes');
  const arrays = [result.amount_list, result.fee_list, result.amounts_by_dest_list,
    result.spent_key_images_list, result.tx_metadata_list];
  if (arrays.some(a => !Array.isArray(a) || a.length !== n))
    throw new Error('Incomplete native plan');
  let amount = 0n, fees = 0n;
  const inputs = new Set();
  const batches = [];
  for (let i = 0; i < n; i++) {
    const paid = atomic(result.amount_list[i], 'transaction amount');
    const fee = atomic(result.fee_list[i], 'transaction fee');
    const destinations = result.amounts_by_dest_list[i]?.amounts;
    if (!paid || !fee || !Array.isArray(destinations) || destinations.length !== 1 ||
        atomic(destinations[0], 'destination amount') !== paid)
      throw new Error('Native plan amount mismatch');
    const group = result.spent_key_images_list[i]?.key_images;
    if (!Array.isArray(group) || !group.length || group.length > INPUT_BUDGET)
      throw new Error('Invalid input budget');
    for (const ki of group) {
      if (typeof ki !== 'string' || !HASH.test(ki) || inputs.has(ki.toLowerCase()))
        throw new Error('Invalid or duplicate spending input');
      inputs.add(ki.toLowerCase());
    }
    const metadata = result.tx_metadata_list[i];
    if (typeof metadata !== 'string' || !metadata.length || !HEX.test(metadata))
      throw new Error('Missing transaction metadata');
    amount += paid;
    fees += fee;
    batches.push(Object.freeze({ hash: hashes[i].toLowerCase(), amountAtomic: paid.toString(),
      feeAtomic: fee.toString(), inputs: group.length, metadata }));
  }
  if ((expected !== null && amount !== expected) || amount + fees > balance)
    throw new Error('Native plan total does not reconcile');
  const summary = Object.freeze({
    operation, amountAtomic: amount.toString(), feeAtomic: fees.toString(),
    totalAtomic: (amount + fees).toString(), transactionCount: n,
    inputCount: inputs.size,
    hashes: Object.freeze(batches.map(b => b.hash)),
    // For consolidation, this is the eligible balance not selected by the plan.
    unselectedUnlockedAtomic: operation === 'consolidation' ? (balance - amount - fees).toString() : null
  });
  return Object.freeze({ summary, batches: Object.freeze(batches) });
}

module.exports = { INPUT_BUDGET, checkedPlan };
