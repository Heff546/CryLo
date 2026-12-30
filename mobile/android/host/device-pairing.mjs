// Mining-only enrollment. Integrating caller must supply the authenticated local
// CryLo wallet RPC, an explicitly approved proxy identity and its configured payout.
import {createHash,createPublicKey,randomBytes,verify as verifyDeviceSignature} from "node:crypto";
const requireOk=(ok,message)=>{if(!ok)throw new Error(message)};
const sha=b=>createHash("sha256").update(b).digest("hex");
const hex64=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
const addr=s=>typeof s==="string"&&/^[1-9A-HJ-NP-Za-km-z]{90,128}$/.test(s);
const exact=(o,keys)=>o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
function b64(s,max=256){
  requireOk(typeof s==="string"&&s.length<=max&&/^[A-Za-z0-9+/]+={0,2}$/.test(s),"invalid base64");
  const b=Buffer.from(s,"base64");requireOk(b.toString("base64")===s,"noncanonical base64");return b;
}
function deviceKey(r){
  requireOk(exact(r,["v","deviceId","devicePublicKey","nonce"])&&r.v===1&&hex64(r.deviceId)&&hex64(r.nonce),"invalid enrollment");
  const der=b64(r.devicePublicKey);
  const key=createPublicKey({key:der,type:"spki",format:"der"});
  requireOk(key.asymmetricKeyType==="ec"&&key.asymmetricKeyDetails?.namedCurve==="prime256v1"&&sha(der)===r.deviceId&&key.export({type:"spki",format:"der"}).equals(der),"invalid device key");
  return key;
}
export async function enrollMiningDevice({request,proxyId,payoutAddress,walletRpc,approved=false}){
  requireOk(approved===true&&hex64(proxyId)&&addr(payoutAddress)&&typeof walletRpc==="function","local approval required");
  deviceKey(request);
  const wallet=await walletRpc("get_address",{account_index:0});
  requireOk(wallet.address===payoutAddress,"active wallet does not match configured proxy payout");
  const proof=JSON.stringify(["crylo-mobile-mining-enroll-v1",proxyId,payoutAddress,request.deviceId,request.devicePublicKey,request.nonce,randomBytes(32).toString("hex")]);
  const signed=await walletRpc("sign",{data:proof,signature_type:"spend",account_index:0,address_index:0});
  requireOk(typeof signed.signature==="string"&&signed.signature.length<=512,"ownership signature missing");
  const verified=await walletRpc("verify",{data:proof,address:payoutAddress,signature:signed.signature});
  requireOk(verified.good===true&&verified.signature_type==="spend"&&verified.old===false,"wallet ownership not verified");
  // This record is host-only, never returned to the phone.
  return Object.freeze({v:1,proxyId,payoutAddress,deviceId:request.deviceId,devicePublicKey:request.devicePublicKey,proof,walletSignature:signed.signature});
}
export class MiningDeviceSessions{
  #devices=new Map();#pending=new Map();#proxyId;#payoutAddress;#now;#newNonce;
  constructor({proxyId,payoutAddress,now=Date.now,newNonce=()=>randomBytes(32).toString("hex")}){
    requireOk(hex64(proxyId)&&addr(payoutAddress),"invalid host configuration");
    this.#proxyId=proxyId;this.#payoutAddress=payoutAddress;this.#now=now;this.#newNonce=newNonce;
  }
  // Only invoke with a successfully enrolled, locally approved record; persisted
  // records must come from the protected host registry tied to this proxy and payout.
  admit(record){
    requireOk(record.proxyId===this.#proxyId&&record.payoutAddress===this.#payoutAddress,"wrong proxy payout");
    deviceKey({v:1,deviceId:record.deviceId,devicePublicKey:record.devicePublicKey,nonce:"0".repeat(64)});
    this.#devices.set(record.deviceId,structuredClone(record));
  }
  revoke(id){this.#devices.delete(id);this.#pending.delete(id);}
  enrolled(id){return this.#devices.has(id);}
  challenge(id){
    requireOk(this.#devices.has(id),"device not enrolled");
    const nonce=this.#newNonce(),expires=this.#now()+60_000;
    requireOk(hex64(nonce),"invalid challenge nonce");
    const challenge=JSON.stringify(["crylo-mobile-mining-login-v1",this.#proxyId,id,nonce,expires]);
    this.#pending.set(id,{challenge,expires});
    return challenge;
  }
  authenticate(id,signature){
    const entry=this.#devices.get(id),pending=this.#pending.get(id);
    this.#pending.delete(id); // consume even on invalid signature
    if(!entry||!pending||this.#now()>pending.expires)return false;
    try {
      const key=deviceKey({v:1,deviceId:id,devicePublicKey:entry.devicePublicKey,nonce:"0".repeat(64)});
      return verifyDeviceSignature("sha256",Buffer.from(pending.challenge,"utf8"),key,b64(signature,128));
    }catch{return false;}
  }
}
