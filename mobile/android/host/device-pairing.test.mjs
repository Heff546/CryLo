import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,createHash,sign} from "node:crypto";
import {enrollMiningDevice,MiningDeviceSessions} from "./device-pairing.mjs";
const proxyId="a".repeat(64);
const payoutAddress="9"+"A".repeat(94);
const otherAddress="9"+"B".repeat(94);
const k=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
const wrong=generateKeyPairSync("ec",{namedCurve:"prime256v1"});
const der=k.publicKey.export({type:"spki",format:"der"});
const request={v:1,deviceId:createHash("sha256").update(der).digest("hex"),devicePublicKey:der.toString("base64"),nonce:"b".repeat(64)};
const rpc=(address=payoutAddress,good=true,type="spend")=>async(method,params)=>{
  if(method==="get_address")return {address};
  if(method==="sign"){assert.equal(params.signature_type,"spend");assert.match(params.data,/crylo-mobile-mining-enroll-v1/);return {signature:"test-fixture-wallet-signature"};}
  if(method==="verify"){assert.equal(params.address,payoutAddress);return {good,signature_type:type,old:false};}
  assert.fail("unexpected wallet operation");
};
const enroll=(walletRpc=rpc(),approved=true)=>enrollMiningDevice({request,proxyId,payoutAddress,walletRpc,approved});
test("enrollment uses only wallet ownership calls, not spending or recovery methods",async()=>{
  const record=await enroll();
  assert.equal(record.deviceId,request.deviceId);
  assert.equal(record.payoutAddress,payoutAddress);
  assert.equal(Object.hasOwn(request,"walletAddress"),false);
  assert.equal(Object.hasOwn(request,"seed"),false);
});
test("reject mismatched wallet, declined approval and invalid ownership proof",async()=>{
  await assert.rejects(enroll(rpc(otherAddress)));
  await assert.rejects(enroll(rpc(payoutAddress,false)));
  await assert.rejects(enroll(rpc(payoutAddress,true,"view")));
  await assert.rejects(enroll(rpc(),false));
});
test("auth is single-use, expiring, device-bound and revocable",async()=>{
  let now=1_700_000_000_000;
  const sessions=new MiningDeviceSessions({proxyId,payoutAddress,now:()=>now});
  sessions.admit(await enroll());
  const id=request.deviceId;
  const make=(key=k.privateKey)=>sign("sha256",Buffer.from(sessions.challenge(id)),key).toString("base64");
  const good=make();
  assert.equal(sessions.authenticate(id,good),true);
  assert.equal(sessions.authenticate(id,good),false);
  assert.equal(sessions.authenticate(id,make(wrong.privateKey)),false);
  const oldChallenge=sessions.challenge(id);
  assert.equal(JSON.parse(oldChallenge)[4]-now,60_000);
  const old=sign("sha256",Buffer.from(oldChallenge),k.privateKey).toString("base64");now+=60_001;
  assert.equal(sessions.authenticate(id,old),false);
  const revoked=make();sessions.revoke(id);
  assert.equal(sessions.authenticate(id,revoked),false);
  assert.throws(()=>sessions.challenge(id));
});
test("reject another proxy wallet binding",async()=>{
  const sessions=new MiningDeviceSessions({proxyId,payoutAddress:otherAddress});
  assert.throws(()=>sessions.admit({proxyId,payoutAddress,deviceId:request.deviceId}));
});
