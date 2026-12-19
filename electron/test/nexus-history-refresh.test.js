'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const renderer = fs.readFileSync(path.join(__dirname,'../src/app.js'),'utf8');
const main = fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
const code = renderer.slice(renderer.indexOf('let nexusHistoryState ='),renderer.indexOf('function resumePendingBridgeOperations()'));

function fixture() {
  let now = 1000;
  let address = 'wallet-a';
  const state = {activeTab:'nexusTx'};
  const status = {textContent:''};
  const list = {innerHTML:''};
  const requests = [];
  const context = vm.createContext({
    Date: class extends Date { static now(){return now;} },
    State:state,
    document:{getElementById:id=>id==='nexus-tx-status'?status:list},
    getLinkedNexusAddress:()=>address,
    window:{crylo:{nexusTransactions:a=>new Promise(resolve=>requests.push({a,resolve}))}}
  });
  vm.runInContext(code,context);
  return {state,status,list,requests,advance:ms=>now+=ms,
    switchTo:a=>{address=a;vm.runInContext('resetNexusTransactionHistory()',context);},
    load:()=>vm.runInContext('loadNexusTransactions()',context)};
}
const success = {ok:true,fromBlock:0,latest:624,transactions:[
  {type:'wCryLo Received',hash:'0xabc',address:'0xdef',amount:'1.12345678901 wCryLo',blockNumber:624}
]};
test('history coalesces refreshes, preserves rows and backs off without status flicker',async()=>{
  const f=fixture();
  const first=f.load(), concurrent=f.load();
  assert.equal(f.requests.length,1);
  assert.equal(f.status.textContent,'Loading Nexus transactions...');
  f.requests[0].resolve(success);
  await Promise.all([first,concurrent]);
  const rows=f.list.innerHTML;
  assert.match(rows,/1\.12345678901 wCryLo/);
  await f.load();
  assert.equal(f.requests.length,1);
  f.advance(30000);
  const second=f.load();
  assert.match(f.status.textContent,/Showing 1/);
  f.requests[1].resolve({ok:false,error:'HTTP 429 Too Many Requests'});
  await second;
  assert.match(f.status.textContent,/rate limited.*last loaded/);
  assert.equal(f.list.innerHTML,rows);
  const stable=f.status.textContent;
  f.advance(59999);
  await f.load();
  assert.equal(f.requests.length,2);
  assert.equal(f.status.textContent,stable);
  f.advance(1);
  const retry=f.load();
  assert.equal(f.status.textContent,stable);
  f.requests[2].resolve(success);
  await retry;
  assert.match(f.status.textContent,/Showing 1/);
});
test('closed tab never requests history and old wallet response cannot repaint a switched wallet',async()=>{
  const f=fixture();
  f.state.activeTab='transactions';
  await f.load();
  assert.equal(f.requests.length,0);
  f.state.activeTab='nexusTx';
  const a=f.load();
  f.switchTo('wallet-b');
  const b=f.load();
  f.requests[0].resolve(success);
  await a;
  assert.equal(f.list.innerHTML,'');
  f.requests[1].resolve({ok:true,transactions:[],fromBlock:0,latest:625});
  await b;
  assert.match(f.status.textContent,/Showing 0/);
});
test('failed log scans cannot replace the last complete list with partial history',()=>{
  assert.match(main,/Nexus history query unavailable for[^\n]*\n\s*throw error;/);
  assert.match(main,/historyBlocks\.has\(item\.log\.blockNumber\)/);
  assert.match(renderer,/State\.activeTab === 'nexusTx' && document\.getElementById\('nexus-tx-list'\)/);
});

test('shared runtime validation coalesces concurrent requests, rejects stale validation and backs off on HTTP 429', async () => {
  let now = 1000;
  let loads = 0;
  let pending = [];
  const context = vm.createContext({
    Date: class extends Date { static now() { return now; } },
    assertPinnedTestnetNexusProfile() {},
    loadNexusRuntimeConfig() {
      loads++;
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    }
  });
  vm.runInContext(
    main.slice(main.indexOf('const NEXUS_RUNTIME_CACHE_MS ='), main.indexOf('async function loadNexusRuntimeConfig()')) +
    main.slice(main.indexOf('function clearNexusRuntimeConfig()'), main.indexOf("secureIpcHandle('nexus-runtime-status'")),
    context
  );
  const get = (force = false) => vm.runInContext(`getNexusRuntimeConfig(${force})`, context);
  const a = get(), b = get(), c = get(true);
  assert.equal(loads, 1);
  const runtime = { validated: true };
  pending.shift().resolve(runtime);
  assert.deepEqual(await Promise.all([a,b,c]), [runtime,runtime,runtime]);
  assert.equal(await get(), runtime);
  now += 60000;
  const failure = get();
  pending.shift().reject(new Error('HTTP 429 Too Many Requests'));
  await assert.rejects(failure, /429/);
  await assert.rejects(get(), /429/);
  vm.runInContext('clearNexusRuntimeConfig()', context);
  await assert.rejects(get(true), /429/);
  assert.equal(loads, 2);
  now += 30000;
  const retry = get();
  vm.runInContext('clearNexusRuntimeConfig()', context);
  pending.shift().resolve(runtime);
  await assert.rejects(retry, /invalidated/);
  const fresh = get();
  pending.shift().resolve(runtime);
  assert.equal(await fresh, runtime);
  assert.equal(loads, 4);
});

test('dashboard refreshes only visible heavy panels and defers all background RPCs during authorization', async () => {
  const state = { activeTab: 'transactions' };
  const calls = [];
  const context = vm.createContext({
    State: state, document: { getElementById: () => ({}) },
    getLinkedNexusAddress: () => 'linked',
    console,
    ...Object.fromEntries([
      'refreshNexusGasStatus', 'refreshNexusNativeGasBalance',
      'refreshNexusWcryloBalance', 'refreshNexusStakedBalance',
      'refreshNexusPendingRewards', 'refreshNexusNodeStatus',
      'loadNexusTransactions', 'loadNexusBuyback'
    ].map(name => [name, async () => calls.push(name)]))
  });
  vm.runInContext(renderer.slice(renderer.indexOf('let nexusRefreshPromise ='),
    renderer.indexOf('function scheduleNexusDashboardRefresh')), context);
  const refresh = () => vm.runInContext('refreshNexusDashboard()', context);
  await refresh();
  assert.deepEqual(calls, ['refreshNexusNativeGasBalance','refreshNexusWcryloBalance','refreshNexusStakedBalance']);
  calls.length = 0;
  state.activeTab = 'nexusNodes';
  await refresh();
  assert.ok(calls.includes('refreshNexusNodeStatus'));
  assert.ok(!calls.includes('loadNexusBuyback'));
  assert.ok(!calls.includes('refreshNexusGasStatus'));
  calls.length = 0;
  state.activeTab = 'nexusNfts';
  await refresh();
  assert.ok(calls.includes('loadNexusBuyback'));
  assert.ok(!calls.includes('refreshNexusNodeStatus'));
  calls.length = 0;
  vm.runInContext('nexusNodeAuthorizationInProgress = true', context);
  assert.equal((await refresh()).deferred, true);
  assert.equal(calls.length, 0);
});

test('authorization button permits one in-flight request and refreshes only after completion', async () => {
  const button = { disabled: false, textContent: '' };
  let calls = 0, refreshes = 0, complete;
  const context = vm.createContext({
    nexusNodeRenewalRequired: true, nexusNodeAuthorizationInProgress: false,
    State: { walletName: 'Main', address: 'bound' },
    document: { getElementById: () => button },
    window: { crylo: { nexusRenewNode: () => {
      calls++;
      return new Promise(resolve => { complete = resolve; });
    } } },
    alert() {}, console,
    refreshNexusOperatorDashboard: async () => { refreshes++; }
  });
  vm.runInContext(renderer.slice(renderer.indexOf('async function authorizeNexusOperator()'),
    renderer.indexOf('let nexusRegistrationInProgress =')), context);
  const start = () => vm.runInContext('authorizeNexusOperator()', context);
  const first = start();
  await start();
  assert.equal(calls, 1);
  assert.equal(button.disabled, true);
  assert.equal(refreshes, 0);
  complete({ ok: true, status: 'RECOVERED', transactionSent: false, serviceRestarted: true, expiresAt: new Date().toISOString() });
  await first;
  assert.equal(button.disabled, false);
  assert.equal(refreshes, 1);
});

