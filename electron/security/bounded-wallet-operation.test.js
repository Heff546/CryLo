'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { executeBounded, journal, formatAtomic } = require('./bounded-wallet-operation');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const hash = n => n.toString(16).padStart(64, '0');

function fixture(overrides = {}) {
  let saved = null;
  const calls = [];
  const result = { tx_hash_list: [hash(1), hash(2)], amount_list: [120, 80],
    fee_list: [3, 4], amounts_by_dest_list: [{ amounts: [120] }, { amounts: [80] }],
    spent_key_images_list: [{ key_images: [hash(11)] }, { key_images: [hash(12)] }],
    tx_metadata_list: ['abcd', 'ef01'] };
  const opts = {
    network: async () => ({ nettype: 'testnet', testnet: true }),
    confirm: async () => true,
    request: { operation: 'payment', sourceAddress: 'source', destination: 'recipient', amountAtomic: '200' },
    getJournal: () => ({ read: () => saved, record: hashes => { saved = { hashes }; },
      clear: () => { saved = null; } }),
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === 'get_address') return { address: 'source' };
      if (method === 'get_balance') return { unlocked_balance: 300 };
      if (method === 'transfer_split' || method === 'sweep_all') {
        assert.equal(params.do_not_relay, true);
        assert.equal(params.max_inputs_per_tx, 32);
        return result;
      }
      if (method === 'relay_tx') {
        assert.ok(saved, 'journal must precede submission');
        return { tx_hash: params.hex === 'abcd' ? hash(1) : hash(2) };
      }
      if (method === 'store') return {};
      throw Error('unhandled test RPC');
    },
    ...overrides
  };
  return { opts, calls, saved: () => saved };
}
test('confirmation and durable record precede submission, only summary returned', async () => {
  const f = fixture();
  const r = await executeBounded(f.opts);
  assert.equal(r.ok, true);
  assert.equal(r.summary.amountAtomic, '200');
  assert.equal(r.summary.feeAtomic, '7');
  assert.equal(JSON.stringify(r).includes('abcd'), false);
  assert.equal(f.saved(), null);
  assert.equal(f.calls.filter(x => x[0] === 'relay_tx').length, 2);
});
test('cancel does not submit or record', async () => {
  const f = fixture({ confirm: async () => false });
  assert.deepEqual(await executeBounded(f.opts), { ok: true, cancelled: true });
  assert.equal(f.calls.some(x => x[0] === 'relay_tx'), false);
  assert.equal(f.saved(), null);
});
test('wrong network denies construction', async () => {
  const f = fixture({ network: async () => ({ nettype: 'mainnet', testnet: false }) });
  assert.equal((await executeBounded(f.opts)).ok, false);
  assert.equal(f.calls.length, 0);
});
test('uncertain second transaction leaves journal and blocks retry', async () => {
  const f = fixture();
  const rpc = f.opts.rpc;
  f.opts.rpc = async (m, p, t) => {
    if (m === 'relay_tx' && p.hex === 'ef01') throw Error('timeout');
    return rpc(m, p, t);
  };
  const r = await executeBounded(f.opts);
  assert.equal(r.uncertain, true);
  assert.equal(r.submitted, 1);
  assert.equal(r.acknowledgedAmountAtomic, '120');
  assert.deepEqual(f.saved().hashes, [hash(1), hash(2)]);
  const retry = await executeBounded(f.opts);
  assert.equal(retry.uncertain, true);
  assert.equal(f.calls.filter(x => x[0] === 'transfer_split').length, 1);
});
test('wallet switch after confirmation prevents submission', async () => {
  const f = fixture();
  let changed = false;
  f.opts.confirm = async () => { changed = true; return true; };
  const rpc = f.opts.rpc;
  f.opts.rpc = async (m, p, t) => m === 'get_address' && changed ?
    { address: 'different' } : rpc(m, p, t);
  assert.equal((await executeBounded(f.opts)).ok, false);
  assert.equal(f.saved(), null);
});
test('journal persists hashes, refuses overwrite, exact formatting', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crylo-journal-test-'));
  try {
    const j = journal(dir, 'wallet');
    assert.equal(j.read(), null);
    j.record([hash(1)]);
    assert.deepEqual(journal(dir, 'wallet').read(), { version: 1, hashes: [hash(1)] });
    assert.throws(() => j.record([hash(2)]));
    j.clear();
    assert.equal(j.read(), null);
    assert.equal(formatAtomic('9047000'), '0.00009047000');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
