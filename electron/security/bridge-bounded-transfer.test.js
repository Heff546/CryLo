'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { executeBoundedBridge, inboundJournal, exactNativeResponse } = require('./bridge-bounded-transfer');

const hash = n => n.toString(16).padStart(64, '0');
function fixture(amount = '20000000000000') {
  const intent = { paymentId: '12345678abcdef90', sourceAddress: 'A'.repeat(95),
    destination: 'B'.repeat(106), amountAtomic: amount };
  const a = BigInt(amount) / 2n, b = BigInt(amount) - a;
  const response = { amount_list: [a.toString(), b.toString()],
    amounts_by_dest_list: [{ amounts: [a.toString()] }, { amounts: [b.toString()] }],
    fee_list: [3,4], tx_hash_list: [hash(1), hash(2)],
    tx_metadata_list: ['facefeed', 'ef01'],
    spent_key_images_list: [{ key_images: [hash(11), hash(12)] }, { key_images: [hash(13)] }] };
  const calls = [];
  let recorded = null;
  let approved = true, failAt = 0, relayed = 0, failConstruct = false;
  const journal = { read: () => recorded,
    record(i, hashes) { assert.equal(relayed,0); recorded = { ...i, hashes }; } };
  const opts = { intent, journal,
    network: async () => ({ nettype: 'testnet', testnet: true }),
    confirm: async () => approved,
    rpc: async (method, params) => {
      calls.push({method,params});
      if (method === 'get_address') return { address: intent.sourceAddress };
      if (method === 'get_balance') return { unlocked_balance: (BigInt(amount) + 100n).toString() };
      if (method === 'transfer_split') {
        if (failConstruct) throw new Error('Transaction sanity check failed');
        return response;
      }
      if (method === 'relay_tx') {
        assert.ok(recorded);
        relayed++;
        if (relayed === failAt) throw new Error('lost response');
        return { tx_hash: response.tx_hash_list[relayed - 1] };
      }
      if (method === 'store') return {};
      throw new Error('Unexpected RPC');
    }
  };
  return { opts, calls, response, saved: () => recorded,
    cancel: () => {approved = false}, fail: n => {failAt = n}, sanityFail: () => {failConstruct = true} };
}
test('exact unsafe integer tokens survive the native response parser', () => {
  assert.equal(exactNativeResponse('{"amount":9007199254740993}').amount, '9007199254740993');
  assert.equal(exactNativeResponse('{"amount":18446744073709551615}').amount, '18446744073709551615');
  assert.throws(() => exactNativeResponse('{"amount":18446744073709551616}'));
  assert.throws(() => exactNativeResponse('{"amount":9007199254740991.1}'));
});
test('50, 100, 200 and > safe-integer atomics use one bounded plan and all hashes', async () => {
  for (const amount of ['5000000000000','10000000000000','20000000000000','10000000000000001']) {
    const f = fixture(amount);
    const res = await executeBoundedBridge(f.opts);
    assert.equal(res.ok,true);
    assert.deepEqual(res.tx_hash_list, [hash(1),hash(2)]);
    const calls = f.calls.filter(c => c.method === 'transfer_split');
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0].params.destinations, [{address:f.opts.intent.destination,amount}]);
    assert.equal(calls[0].params.max_inputs_per_tx,32);
    assert.equal(calls[0].params.do_not_relay,true);
    assert.equal(calls[0].params.get_tx_keys,false);
    assert.equal(f.calls.filter(c=>c.method==='relay_tx').length,2);
    assert.ok(!JSON.stringify(f.saved()).includes('facefeed'));
    assert.ok(!JSON.stringify(res).includes('facefeed'));
  }
});
test('privacy failure, cancellation and an unbalanced plan never relay', async () => {
  for (const setup of [f=>f.sanityFail(),f=>f.cancel(),f=>{f.response.amount_list[1]='1'}]) {
    const f=fixture();setup(f);
    assert.equal((await executeBoundedBridge(f.opts)).ok,false);
    assert.equal(f.calls.filter(c=>c.method==='relay_tx').length,0);
    assert.equal(f.saved(),null);
  }
});
test('second relay uncertainty retains entire intent, rejects repeated submission', async () => {
  const f=fixture();f.fail(2);
  const res=await executeBoundedBridge(f.opts);
  assert.equal(res.ok,false);assert.equal(res.uncertain,true);
  assert.equal(res.acknowledged,1);
  assert.deepEqual(f.saved().hashes,[hash(1),hash(2)]);
  assert.equal((await executeBoundedBridge(f.opts)).uncertain,true);
  assert.equal(f.calls.filter(c=>c.method==='relay_tx').length,2);
});
test('durable pending journal clears only matching authenticated mint identity', {skip: process.platform === 'win32'}, () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-journal-test-'));
  try {
    const f=fixture(),j=inboundJournal(root);
    assert.equal(j.read(),null);
    j.record(f.opts.intent,[hash(1),hash(2)]);
    const entry=j.read();
    assert.equal(entry.paymentId,f.opts.intent.paymentId);
    assert.equal(entry.amountAtomic,f.opts.intent.amountAtomic);
    assert.throws(()=>j.record(f.opts.intent,[hash(3)]));
    j.clearMinted('deadbeef12345678');
    assert.ok(j.read());
    j.clearMinted(f.opts.intent.paymentId);
    assert.equal(j.read(),null);
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
