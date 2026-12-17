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
