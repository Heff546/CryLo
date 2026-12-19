'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { exactNativeTransferParams } = require('../security/exact-native-transfer');
const renderer = fs.readFileSync(path.join(__dirname,'../src/app.js'),'utf8');
const html = fs.readFileSync(path.join(__dirname,'../src/index.html'),'utf8');
const main = fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');

test('native RPC serialization preserves atomic integers without rounding', () => {
  for (const amount of ['10000000000000','15000000000001','9007199254740993','500000000000000000']) {
    const body = JSON.stringify(exactNativeTransferParams({destinations:[{address:'test',amount}]}));
    assert.ok(body.includes('"amount":'+amount+'}'));
  }
  for (const amount of ['0','-1','1e5','1.5','18446744073709551616','1,"evil":1',9007199254740992]) {
    assert.throws(()=>exactNativeTransferParams({destinations:[{address:'test',amount}]}));
  }
  assert.match(main,/method === 'transfer_split'\s*\? exactNativeTransferParams\(params\)/);
});

test('100, 150.00000000001 and 100000 CryLo each use one exact private bridge request and one bounded deposit call', async () => {
  const decimal = renderer.slice(renderer.indexOf('function decimalToAtomic('),renderer.indexOf('function fmt('));
  const start = renderer.slice(renderer.indexOf('let bridgeSubmitInProgress'),renderer.indexOf('let cryloBridgePollTimer'));
  for(const [amount,atomic] of [['50','5000000000000'],['100','10000000000000'],['200','20000000000000'],['150.00000000001','15000000000001'],['100000','10000000000000000']]) {
    const requests=[],transfers=[],saved=[],errors=[];
    const context = vm.createContext({
      CRYLO_DECIMALS:11, State:{address:'test-native'},console,
      document:{getElementById:()=>({value:amount})},
      ensureCryLoAddressLoaded:async()=>true,getLinkedNexusAddress:()=> 'test-nexus',
      setBridgeButtonBusy(){},setBridgeProgress(){},setBridgeStatus(){},setBridgeField(){},
      refreshBridgeAddressFields(){},loadCryLoBridgePending:()=>null,
      saveCryLoBridgePending:p=>saved.push(JSON.parse(JSON.stringify(p))),
      pollCryLoBridgeStatus(){},setBridgeFailure:(d,e)=>errors.push(e),
      window:{crylo:{bridgeRequest:async p=>{requests.push(p);return {ok:true,paymentId:'id',integratedAddress:'test-deposit'};},
        bridgeDeposit:async (paymentId)=>{transfers.push(paymentId);assert.equal(saved.at(-1).deposits[0].submissionState,'unknown');return {ok:true,tx_hash_list:['a'.repeat(64),'b'.repeat(64)]};}}}
    });
    vm.runInContext(decimal+'\nfunction cryloToAtomic(a){return decimalToAtomic(a,11,"CRYLO")}\n'+start,context);
    await vm.runInContext('startCryLoBridgeIn()',context);
    assert.equal(errors.length,0);
    assert.equal(requests.length,1);
    assert.equal(transfers.length,1);
    assert.equal(requests[0].amountAtomic,atomic);
    assert.equal(transfers[0],'id');
    assert.equal(saved.at(-1).deposits[0].cryloTxs.length,2);
    assert.equal(saved.at(-1).submissionComplete,true);
    assert.equal(saved.at(-1).deposits[0].amount,amount);
  }
  assert.doesNotMatch(html,/Maximum single bridge session|Amounts over 50 CryLo/);
});

test('reconciliation compares exact atomic amounts including a one-atomic-unit remainder',()=>{
  const decimal=renderer.slice(renderer.indexOf('function decimalToAtomic('),renderer.indexOf('function fmt('));
  const helpers=renderer.slice(renderer.indexOf('function sumCryLoBridgeDeposits('),renderer.indexOf('async function startCryLoBridgeIn()'));
  const context=vm.createContext({CRYLO_DECIMALS:11});
  vm.runInContext(decimal+'\nfunction cryloToAtomic(a){return decimalToAtomic(a,11,"CRYLO")}\n'+helpers,context);
  const result=vm.runInContext('describeCryLoBridgeSubmissionFailure({requestedAmount:"100000.00000000001",deposits:[{amount:"100000"}]})',context);
  assert.equal(result.submittedAmount,10000000000000000n);
  assert.equal(result.remainingAmount,1n);
  assert.equal(result.remainingText,'0.00000000001');
  assert.equal(vm.runInContext('formatCryLoBridgeAmount(10000000000000001n)',context),'100000.00000000001');
  assert.match(renderer,/const wasPartial = amountsKnown && submittedAmount < requestedAmount/);
  assert.doesNotMatch(renderer,/submittedAmount \+ 0\.00000000001/);
});
