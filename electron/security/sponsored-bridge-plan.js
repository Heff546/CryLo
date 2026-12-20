'use strict';

const { INPUT_BUDGET, checkedPlan } = require('./bounded-payment-plan');
const { createHash } = require('node:crypto');

const MAX = 18446744073709551615n;
function atomic(value, name) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > MAX)
    throw new Error('Invalid ' + name);
  return BigInt(value);
}

// Construct only; never submit. The fee comes out of the requested gross debit,
// and a separately authorized treasury contribution makes the deposit whole.
// The native builder and all existing privacy and input-budget validation stay
// in place. Inexact/oscillating fee estimates fail closed.
async function prepareSponsoredBridge({ intent, quote, unlockedAtomic, rpc, attempts = 6 }) {
  const gross = atomic(intent.amountAtomic, 'gross bridge amount');
  const balance = atomic(unlockedAtomic, 'unlocked balance');
  const cap = atomic(quote.maxFeeAtomic, 'sponsor allowance');
  if (quote.version !== 1 || quote.paymentId !== intent.paymentId ||
      quote.amountAtomic !== intent.amountAtomic || quote.destination !== intent.destination ||
      !gross || !cap || gross > balance || !Number.isInteger(attempts) || attempts < 1 || attempts > 8)
    throw new Error('Invalid sponsored bridge quote or balance');
  let feeGuess = cap < gross / 2n ? cap : gross / 2n;
  if (!feeGuess) throw new Error('Bridge amount cannot cover native construction');
  const tried = new Set();
  for (let attempt = 0; attempt < attempts; attempt++) {
    const requested = gross - feeGuess;
    if (requested <= 0n || tried.has(requested.toString())) break;
    tried.add(requested.toString());
    const result = await rpc('transfer_split', {
      destinations: [{ address: intent.destination, amount: requested.toString() }],
      account_index: 0, priority: 0, unlock_time: 0, ring_size: 22,
      do_not_relay: true, get_tx_keys: false, get_tx_hex: false,
      get_tx_metadata: true, max_inputs_per_tx: INPUT_BUDGET
    }, 300000);
    const plan = checkedPlan(result, { operation: 'payment', amountAtomic: requested.toString(),
      unlockedAtomic: unlockedAtomic });
    const fee = atomic(plan.summary.feeAtomic, 'native fee');
    if (!fee || fee > cap || fee >= gross) throw new Error('Treasury fee allowance cannot cover native plan');
    if (atomic(plan.summary.totalAtomic, 'total debit') === gross) {
      const authorization = Object.freeze({ paymentId: intent.paymentId,
        amountAtomic: gross.toString(), userDepositAtomic: requested.toString(),
        treasuryContributionAtomic: fee.toString(),
        batches: Object.freeze(plan.batches.map(b => Object.freeze({ hash: b.hash,
          amountAtomic: b.amountAtomic, feeAtomic: b.feeAtomic }))) });
      return Object.freeze({ plan, authorization });
    }
    feeGuess = fee;
  }
  throw new Error('Native plan cannot settle exact gross debit; no transactions relayed');
}

function sponsorshipDigest(destination, authorization) {
  const a = authorization;
  return createHash('sha256').update(JSON.stringify([1, a.paymentId, destination,
    a.amountAtomic, a.userDepositAtomic, a.treasuryContributionAtomic,
    a.batches.map(b => [b.hash, b.amountAtomic, b.feeAtomic])])).digest('hex');
}

module.exports = { prepareSponsoredBridge, sponsorshipDigest };
