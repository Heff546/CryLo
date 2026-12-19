'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkedPlan } = require('./bounded-payment-plan');
const hash = n => n.toString(16).padStart(64, '0');
const fixture = () => ({
  tx_hash_list: [hash(1), hash(2)],
  amount_list: [120, 80], fee_list: [3, 4],
  amounts_by_dest_list: [{ amounts: [120] }, { amounts: [80] }],
  spent_key_images_list: [{ key_images: [hash(11), hash(12)] }, { key_images: [hash(13)] }],
  tx_metadata_list: ['abcd', 'ef01'], multisig_txset: '', unsigned_txset: ''
});
const context = { operation: 'payment', amountAtomic: 200, unlockedAtomic: 300 };
test('exact payment totals and no metadata in summary', () => {
  const plan = checkedPlan(fixture(), context);
  assert.deepEqual(plan.summary, { operation: 'payment', amountAtomic: '200', feeAtomic: '7',
    totalAtomic: '207', transactionCount: 2, inputCount: 3,
    hashes: [hash(1), hash(2)], unselectedUnlockedAtomic: null });
  assert.equal(JSON.stringify(plan.summary).includes('metadata'), false);
  assert.equal(plan.batches[0].metadata, 'abcd');
});
test('consolidation accounts for unselected balance', () => {
  const plan = checkedPlan(fixture(), { operation: 'consolidation', unlockedAtomic: 300 });
  assert.equal(plan.summary.unselectedUnlockedAtomic, '93');
});
test('reject inexact atomic units, incorrect amount and insufficient balance', () => {
  assert.throws(() => checkedPlan(fixture(), { ...context, amountAtomic: Number.MAX_SAFE_INTEGER + 1 }));
  assert.throws(() => checkedPlan(fixture(), { ...context, amountAtomic: 201 }));
  assert.throws(() => checkedPlan(fixture(), { ...context, unlockedAtomic: 206 }));
});
test('reject repeated inputs and hashes', () => {
  const a = fixture(); a.spent_key_images_list[1].key_images = [hash(11)];
  assert.throws(() => checkedPlan(a, context), /duplicate/);
  const b = fixture(); b.tx_hash_list[1] = b.tx_hash_list[0];
  assert.throws(() => checkedPlan(b, context), /hashes/);
});
test('reject incomplete and inconsistent native plans', () => {
  const a = fixture(); a.tx_metadata_list.pop();
  assert.throws(() => checkedPlan(a, context), /Incomplete/);
  const b = fixture(); b.amounts_by_dest_list[0].amounts = [119];
  assert.throws(() => checkedPlan(b, context), /mismatch/);
  const c = fixture(); c.spent_key_images_list[0].key_images = Array.from({ length: 33 }, (_, i) => hash(i + 100));
  assert.throws(() => checkedPlan(c, context), /budget/);
  const d = fixture(); d.unsigned_txset = 'abcd';
  assert.throws(() => checkedPlan(d, context), /ordinary/);
});
