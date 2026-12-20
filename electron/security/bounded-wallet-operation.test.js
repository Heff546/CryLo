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
test('journal persists hashes, refuses overwrite, exact formatting', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crylo-journal-test-'));
  try {
    const j = journal(dir, 'wallet');
    assert.equal(j.read(), null);
    j.record([hash(1)]);
    assert.deepEqual(journal(dir, 'wallet').read(), { version: 1, hashes: [hash(1)] });
    assert.throws(() => j.record([hash(2)]));
    assert.throws(() => j.clear([hash(2)]));
    j.clear([hash(1)]);
    assert.equal(j.read(), null);
    assert.equal(formatAtomic('9047000'), '0.00009047000');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('310 CryLo with 112 fragmented inputs uses one exact bounded plan and all native hashes', async () => {
  const amount = '31000000000000';
  const groups = [32,32,32,16];
  const amounts = ['10000000000000','10000000000000','8000000000000','3000000000000'];
  let next = 100;
  const txs = groups.map((n, i) => ({hash: hash(i+1), metadata: (i+1).toString(16).padStart(2,'0'),
    key_images: Array.from({length:n}, () => hash(next++))}));
  const result = {tx_hash_list: txs.map(t=>t.hash), amount_list: amounts,
    fee_list: txs.map(()=> '1000000'), amounts_by_dest_list: amounts.map(a=>({amounts:[a]})),
    spent_key_images_list: txs.map(t=>({key_images:t.key_images})), tx_metadata_list:txs.map(t=>t.metadata)};
  const f = fixture();
  f.opts.request.amountAtomic = amount;
  const call = f.opts.rpc;
  let reviewed = false;
  f.opts.confirm = async opts => {
    assert.match(opts.message, /310\.00000000000 CryLo/);
    assert.match(opts.message, /112 across 4 transaction/);
    reviewed = true;
    return true;
  };
  f.opts.rpc = async (m,p,t) => {
    if (m === 'get_balance') return {unlocked_balance:'32000000000000'};
    if (m === 'transfer_split') {
      assert.equal(p.destinations[0].amount, amount);
      assert.equal(p.do_not_relay,true);
      assert.equal(p.max_inputs_per_tx,32);
      assert.equal(p.ring_size,22);
      assert.equal(p.get_tx_metadata,true);
      return result;
    }
    if (m === 'relay_tx') {
      assert.equal(reviewed,true);
      assert.deepEqual(f.saved().hashes,txs.map(t=>t.hash));
      return {tx_hash:txs.find(x=>x.metadata===p.hex).hash};
    }
    return call(m,p,t);
  };
  const r = await executeBounded(f.opts);
  assert.equal(r.ok,true);
  assert.equal(r.summary.amountAtomic,amount);
  assert.equal(r.summary.inputCount,112);
  assert.equal(r.summary.transactionCount,4);
  assert.deepEqual(r.summary.hashes,txs.map(t=>t.hash));
  assert.equal(r.summary.feeAtomic,'4000000');
  assert.equal(f.saved(),null);
});

test('consolidation uses bounded non-relayed sweep and reconciles retained balance', async () => {
  const f = fixture({request:{operation:'consolidation',sourceAddress:'source'}});
  const call = f.opts.rpc;
  f.opts.rpc = async (m,p,t) => {
    if (m === 'sweep_all') {
      assert.equal(p.address,'source');
      assert.equal(p.outputs,1);
      assert.equal(p.subaddr_indices_all,true);
    }
    return call(m,p,t);
  };
  const r=await executeBounded(f.opts);
  assert.equal(r.ok,true);
  assert.equal(r.summary.unselectedUnlockedAtomic,'93');
  assert.equal(f.calls.filter(x=>x[0]==='sweep_all').length,1);
  assert.equal(f.calls.filter(x=>x[0]==='transfer_split').length,0);
});

test('sanity failure never submits or creates a payment journal', async () => {
  const f=fixture();
  const call=f.opts.rpc;
  f.opts.rpc=async (m,p,t)=> {
    if (m==='transfer_split') throw Error('Transaction sanity check failed');
    return call(m,p,t);
  };
  assert.equal((await executeBounded(f.opts)).ok,false);
  assert.equal(f.saved(),null);
  assert.equal(f.calls.some(x=>x[0]==='relay_tx'),false);
});

test('exact amount beyond JavaScript safe integer is submitted as an atomic string', async () => {
  const f=fixture();
  f.opts.request.amountAtomic='10000000000000001';
  const call=f.opts.rpc;
  f.opts.rpc=async(m,p,t)=>{
    if (m==='get_balance') return {unlocked_balance:'10000000000000010'};
    if (m==='transfer_split') {
      assert.equal(p.destinations[0].amount,'10000000000000001');
      return {tx_hash_list:[hash(1)],amount_list:['10000000000000001'],fee_list:[5],
        amounts_by_dest_list:[{amounts:['10000000000000001']}],
        spent_key_images_list:[{key_images:[hash(90)]}],tx_metadata_list:['abcd']};
    }
    return call(m,p,t);
  };
  const r=await executeBounded(f.opts);
  assert.equal(r.ok,true);
  assert.equal(r.summary.totalAtomic,'10000000000000006');
});

test('renderer Send routes exact 310 CryLo to the approved main-process operation', async () => {
  const vm=require('node:vm');
  const app=fs.readFileSync(path.join(__dirname,'../src/app.js'),'utf8');
  const start=app.indexOf('let boundedWalletBusy = false;');
  const end=app.indexOf('// ─── Consolidate UTXOs',start);
  assert.ok(start>=0&&end>start);
  const items=new Map();
  for (const [id,value] of [['send-addr','recipient'],['send-amount','310'],['send-pid',''],['send-note','']])
    items.set(id,{value});
  const calls=[];
  const context=vm.createContext({
    State:{walletName:'main',address:'source'},
    el:id=>{if(!items.has(id))items.set(id,{});return items.get(id);},
    cryloToAtomic:amount=>String(BigInt(amount)*100000000000n),
    toast:()=>{}, setTimeout:()=>{}, updateBalance:()=>{},
    window:{crylo:{boundedWalletOperation:async request=>{
      calls.push(JSON.parse(JSON.stringify(request)));
      return {ok:true,summary:{transactionCount:4}};
    },walletRpc:()=>{throw Error('unapproved direct wallet RPC');}}}
  });
  vm.runInContext(app.slice(start,end),context);
  await vm.runInContext('sendTx()',context);
  assert.deepEqual(calls,[{operation:'payment',sourceAddress:'source',destination:'recipient',
    amountAtomic:'31000000000000',paymentId:''}]);
  const main=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
  const preload=fs.readFileSync(path.join(__dirname,'../preload.js'),'utf8');
  assert.match(main,/secureIpcHandle\('bounded-wallet-operation'/);
  assert.match(main,/return walletRpc\(method, params, timeout, true\)/);
  assert.match(preload,/ipcRenderer\.invoke\('bounded-wallet-operation', request\)/);
});
