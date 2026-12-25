'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
// Source slices use LF markers; normalize checkout line endings in the test only.
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8').replace(/\r\n/g, '\n');
const renderer = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8').replace(/\r\n/g, '\n');

test('loading an existing bound Nexus wallet never initiates registration or writes', async () => {
  const start = main.indexOf("secureIpcHandle('nexus-wallet-load',");
  const end = main.indexOf('function loadBoundNexusWallet(', start);
  assert.ok(start >= 0 && end > start);
  let load;
  vm.runInNewContext(main.slice(start,end), {
    secureIpcHandle: (_,fn) => {load=fn;},
    path, getWalletDir: () => '/fixture', safeNexusFileName: x => x,
    fs: {existsSync:()=>true,readFileSync:()=>JSON.stringify({cryloAddress:'bound',nexusAddress:'nexus',privateKey:'fixture'})},
    ethers: {Wallet: class {constructor(){this.address='nexus';}},getAddress:x=>x},
    registerBoundNexusWallet:()=>{throw Error('unexpected registration');}
  });
  const result = await load(null,'main','bound');
  assert.equal(result.ok,true);
  assert.equal(result.nexusAddress,'nexus');
  assert.equal(result.onboardingPending,false);
  const other = await load(null,'main','other');
  assert.equal(other.nexusAddress,'');
});

test('onboarding HTTP denial never attempts JSON parsing or reveals response body', async () => {
  const start=main.indexOf('async function readOnboardingResponse(');
  const end=main.indexOf('async function performBoundNexusWalletRegistration(',start);
  const parse=vm.runInNewContext(main.slice(start,end)+'\nreadOnboardingResponse');
  let parsed=false;
  await assert.rejects(parse({ok:false,status:403,json:async()=>{parsed=true;throw Error('HTML');}},'Onboarding'),/HTTP 403/);
  assert.equal(parsed,false);
  await assert.rejects(parse({ok:true,json:async()=>{throw Error('HTML');}},'Onboarding'),/invalid JSON/);
  assert.equal((await parse({ok:true,json:async()=>({ok:true})},'Onboarding')).ok,true);
});

test('failed onboarding event stops refresh instead of loading the binding again', async () => {
  const start=renderer.indexOf("if (\n  window.crylo &&\n  typeof window.crylo.onNexusWalletOnboardingResult");
  const end=renderer.indexOf('let nexusPostCreateRefreshTimer',start);
  assert.ok(start>=0 && end>start);
  let callback, stopped=0, loaded=0;
  vm.runInNewContext(renderer.slice(start,end), {
    window:{crylo:{onNexusWalletOnboardingResult:fn=>{callback=fn;}}},
    State:{nexusAddress:'nexus'},
    console:{error:()=>{}},
    stopNexusPostCreateRefresh:()=>{stopped++;},
    loadSavedNexusLinkedAddress:async()=>{loaded++;}
  });
  await callback({ok:false,nexusAddress:'nexus',error:'HTTP 403'});
  assert.equal(stopped,1);
  assert.equal(loaded,0);
});
