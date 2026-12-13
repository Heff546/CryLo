'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
const start = app.indexOf('let consolidationTracking = null;');
const end = app.indexOf('\nasync function consolidateUtxos()', start);
assert.ok(start >= 0 && end > start, 'consolidation tracker source must exist');

function fixture() {
  const info = { textContent: '', style: {} };
  const State = { walletName: 'wallet', address: 'address' };
  let statuses = {};
  let timer;
  let refreshed = 0;
  const context = vm.createContext({
    State,
    el: () => info,
    window: { crylo: { walletRpc: async (_, {txid}) => {
      const value = statuses[txid];
      if (value === undefined) throw new Error('status unavailable');
      return {ok: true, result: {transfer: {txid, ...value}}};
    }}},
    setTimeout: (fn, delay) => { assert.equal(delay, 30000); timer = fn; },
    updateBalance: () => { refreshed++; }
  });
  vm.runInContext(app.slice(start, end), context);
  return {
    info, State,
    set: values => { statuses = values; },
    start: () => vm.runInContext("trackConsolidation(['a','b'], 'wallet', 'address')", context),
    reset: () => vm.runInContext('resetConsolidationStatus()', context),
    tick: async () => { const fn = timer; timer = undefined; await fn(); },
    refreshed: () => refreshed,
    scheduled: () => Boolean(timer)
  };
}

test('consolidation reports each block until every transaction reaches four', async () => {
  const f = fixture();
  f.set({a: {type: 'pending'}, b: {type: 'pending', confirmations: 0}});
  await f.start();
  assert.match(f.info.textContent, /Confirmations: 0\/4/);
  for (let n = 1; n < 4; n++) {
    f.set({a: {type: 'out', confirmations: n}, b: {type: 'out', confirmations: n + 1}});
    await f.tick();
    assert.ok(f.info.textContent.includes('Confirmations: ' + n + '/4'));
    assert.equal(f.refreshed(), 0);
  }
  assert.match(f.info.textContent, /Fully confirmed: 1\/2/);
  f.set({a: {type: 'out', confirmations: 4}, b: {type: 'out', confirmations: 5}});
  await f.tick();
  assert.match(f.info.textContent, /all 2 transactions have at least 4 confirmations/);
  assert.equal(f.refreshed(), 1);
  assert.equal(f.scheduled(), false);
});

test('unavailable or invalid status never counts as confirmed', async () => {
  const f = fixture();
  f.set({a: {type: 'out', confirmations: 5}});
  await f.start();
  assert.match(f.info.textContent, /unavailable for 1 of 2/);
  assert.match(f.info.textContent, /Fully confirmed: 1\/2/);
  f.set({a: {type: 'out', confirmations: 5}, b: {type: 'failed', confirmations: 4}});
  await f.tick();
  assert.match(f.info.textContent, /unavailable for 1 of 2/);
  assert.equal(f.refreshed(), 0);
  f.State.walletName = 'different';
  await f.tick();
  assert.equal(f.scheduled(), false);
});

test('completed consolidation message is cleared on wallet session reset', async () => {
  const f = fixture();
  f.set({a: {type: 'out', confirmations: 4}, b: {type: 'out', confirmations: 5}});
  await f.start();
  assert.match(f.info.textContent, /Consolidation confirmed/);
  f.reset();
  assert.equal(f.info.textContent, '');
  assert.equal(f.info.style.color, '');
  assert.equal(f.info.style.display, 'none');
});

test('old polls cannot restore status after switching away and back', async () => {
  const f = fixture();
  f.set({a: {type: 'out', confirmations: 1}, b: {type: 'out', confirmations: 1}});
  await f.start();
  assert.match(f.info.textContent, /Confirmations: 1\/4/);
  f.reset();
  f.State.walletName = 'different';
  f.State.walletName = 'wallet';
  f.set({a: {type: 'out', confirmations: 4}, b: {type: 'out', confirmations: 4}});
  await f.tick();
  assert.equal(f.info.textContent, '');
  assert.equal(f.info.style.display, 'none');
  assert.equal(f.refreshed(), 0);
  assert.equal(f.scheduled(), false);
});

test('opening the main screen and successfully switching wallets reset consolidation UI', () => {
  const open = app.slice(app.indexOf('function openMainScreen() {'), app.indexOf('function openMainScreen() {') + 200);
  assert.ok(open.includes('resetConsolidationStatus();'));
  const switching = app.slice(app.indexOf('async function switchWallet() {'));
  const close = switching.indexOf('if (!closed.ok)');
  const reset = switching.indexOf('resetConsolidationStatus();');
  const clear = switching.indexOf("State.walletName = '';");
  assert.ok(close >= 0 && reset > close && clear > reset);
});
