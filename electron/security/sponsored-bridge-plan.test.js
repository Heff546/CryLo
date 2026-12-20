'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { prepareSponsoredBridge, sponsorshipDigest } = require('./sponsored-bridge-plan');
const { executeBoundedBridge } = require('./bridge-bounded-transfer');
const A = 100000000000n;
const fee = 621089000n;
const hash = n => n.toString(16).padStart(64,'0');
function fixture(gross) {
  const intent = {paymentId:'0123456789abcdef',sourceAddress:'s'.repeat(95),
    destination:'d'.repeat(106),amountAtomic:gross.toString()};
  const quote={version:1,paymentId:intent.paymentId,destination:intent.destination,
    amountAtomic:intent.amountAtomic,maxFeeAtomic:'1000000000'};
  const calls=[];
  async function rpc(method,params) {
    calls.push(method);
    if(method==='get_address')return {address:intent.sourceAddress};
    if(method==='get_balance')return {unlocked_balance:intent.amountAtomic};
    if(method==='relay_tx')return {tx_hash:params.hex==='aa'?hash(1):hash(2)};
    if(method==='store')return {};
    assert.equal(method,'transfer_split');
    assert.equal(params.do_not_relay,true);
    assert.equal(params.ring_size,22);
    assert.equal(params.max_inputs_per_tx,32);
    const amount=BigInt(params.destinations[0].amount);
    const amounts=[amount/2n,amount-amount/2n].map(String);
    return {tx_hash_list:[hash(1),hash(2)],amount_list:amounts,
      fee_list:['300000000',String(fee-300000000n)],
      amounts_by_dest_list:amounts.map(x=>({amounts:[x]})),
      spent_key_images_list:[{key_images:[hash(3)]},{key_images:[hash(4)]}],
      tx_metadata_list:['aa','bb']};
  }
  return {intent,quote,calls,rpc};
}
for(const gross of [50n*A,100n*A,200n*A,150n*A+1n,100000n*A]){
  test('exact zero user fee gross debit '+gross,async()=>{
    const f=fixture(gross);
    const prepared=await prepareSponsoredBridge({...f,unlockedAtomic:String(gross)});
    assert.equal(prepared.plan.summary.totalAtomic,String(gross));
    assert.equal(prepared.authorization.userDepositAtomic,String(gross-fee));
    assert.equal(prepared.authorization.treasuryContributionAtomic,String(fee));
    assert.deepEqual(f.calls,['transfer_split','transfer_split']);
    assert.doesNotMatch(JSON.stringify(prepared.authorization),/metadata/);
  });
}
test('reject incompatible quote, insufficient balance and unresolvable native privacy plan',async()=>{
  const f=fixture(100n*A);
  await assert.rejects(prepareSponsoredBridge({...f,unlockedAtomic:'1'}));
  await assert.rejects(prepareSponsoredBridge({...f,quote:{...f.quote,paymentId:'ffffffffffffffff'},unlockedAtomic:f.intent.amountAtomic}));
  assert.equal(f.calls.length,0);
  await assert.rejects(prepareSponsoredBridge({...f,unlockedAtomic:f.intent.amountAtomic,
    rpc:async()=>{throw Error('Transaction sanity check failed')}}));
});
for(const mode of ['success','cancel','unavailable','wrongDigest']){
  test('sponsored relay authorization: '+mode,async()=>{
    const f=fixture(100n*A);
    const events=[];let record=null;
    const reply=await executeBoundedBridge({intent:f.intent,rpc:async(m,p)=>{
      if(m==='relay_tx')events.push('relay');
      return f.rpc(m,p);
    },network:async()=>({nettype:'testnet',testnet:true}),
      journal:{read:()=>record,record:(i,h)=>{events.push('journal');record={...i,hashes:h}}},
      confirm:async({message})=>{
        events.push('confirm');
        assert.match(message,/Your fees: 0 CryLo/);
        assert.match(message,/Your total debit: 100\.00000000000 CryLo/);
        return mode!=='cancel';
      },
      sponsorship:{quote:f.quote,authorize:async a=>{
        events.push('authorize');
        assert.doesNotMatch(JSON.stringify(a),/metadata/);
        return {ok:mode!=='unavailable',paymentId:a.paymentId,
          authorizationDigest:mode==='wrongDigest'?'0'.repeat(64):sponsorshipDigest(f.intent.destination,a)};
      }}});
    assert.equal(reply.ok,mode==='success');
    if(mode==='success')assert.deepEqual(events,['confirm','authorize','journal','relay','relay']);
    else {assert.equal(record,null);assert.ok(!events.includes('relay'))}
  });
}
test('production IPC requests and requires a matching sponsor quote; no paid fallback',()=>{
  const main=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
  const request=main.slice(main.indexOf("secureIpcHandle('bridge-request'"),main.indexOf("secureIpcHandle('bridge-deposit'"));
  const deposit=main.slice(main.indexOf("secureIpcHandle('bridge-deposit'"),main.indexOf("secureIpcHandle('bridge-deposit'")+5000);
  assert.match(request,/sponsorNativeFees: true/);
  assert.match(request,/if \(!quote \|\| quote\.version !== 1/);
  assert.match(request,/throw new Error\('Native bridge fee sponsorship unavailable; no CryLo submitted'\)/);
  assert.match(deposit,/sponsorship: \{/);
  assert.match(deposit,/authorize-native-fee-sponsor-v1/);
});
