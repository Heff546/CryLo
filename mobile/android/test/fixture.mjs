// Isolated emulator fixture: actual gateway, actual Android Keystore and native hash.
// Wallet approval and proxy upstream are test doubles. No live wallet, network or funds.
import {readFileSync,writeFileSync} from "node:fs";
import {createHash,X509Certificate} from "node:crypto";
import {execFileSync} from "node:child_process";
import net from "node:net";
import {enrollMiningDevice,MiningDeviceSessions} from "../host/device-pairing.mjs";
import {openMobileMiningGate} from "../host/mining-gate.mjs";
const [requestFile,certFile,keyFile,reference,readyFile]=process.argv.slice(2);
const cert=readFileSync(certFile),key=readFileSync(keyFile);
const proxyId=createHash("sha256").update(new X509Certificate(cert).raw).digest("hex");
const payoutAddress="9"+"A".repeat(94);
const request=JSON.parse(readFileSync(requestFile,"utf8"));
const sessions=new MiningDeviceSessions({proxyId,payoutAddress});
const record=await enrollMiningDevice({request,proxyId,payoutAddress,approved:true,walletRpc:async method=>{
    if(method==="get_address")return {address:payoutAddress};
    if(method==="sign")return {signature:"fixture-signature"};
    if(method==="verify")return {good:true,old:false,signature_type:"spend"};
    throw Error("Unexpected wallet RPC");
}});
sessions.admit(record);
const job={blob:"00".repeat(39)+"feffffff"+"00".repeat(37),job_id:"fixture-job",target:"ffffffffffffffff",algo:"rx/wow",height:3949,seed_hash:"11".repeat(32),nonce_start:0xfffffffe,nonce_count:4};
let verified=false,gate;
const proxy=net.createServer(s=>{
    let buffer="";
    s.on("error",()=>{});
    s.on("data",chunk=>{
        buffer+=chunk.toString();
        let i;
        while((i=buffer.indexOf("\n"))>=0){
            const m=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1);
            if(m.method==="login"){
                console.log("FIXTURE: authenticated client reached upstream login");
                if(m.params.login!==payoutAddress||m.params.pass!=="fixture")throw Error("Wrong upstream login");
                s.write(JSON.stringify({id:1,result:{id:"fixture-session",status:"OK",extensions:["nicehash"],job}})+"\n");
            }else if(m.method==="submit"){
                console.log("FIXTURE: received native share");
                if(m.params.job_id!==job.job_id||m.params.id!=="fixture-session"||!["feffffff","ffffffff","00000000","01000000"].includes(m.params.nonce))throw Error("Invalid share routing or assigned nonce range");
                const blob=job.blob.slice(0,78)+m.params.nonce+job.blob.slice(86);
                const actual=execFileSync(reference,[job.seed_hash,blob],{encoding:"utf8",timeout:30000}).trim();
                if(actual!==m.params.result)throw Error("Android hash mismatch");
                if(!verified){
                    verified=true;console.log("PASS: Android share matched independently computed native reference");
                    s.write(JSON.stringify({id:m.id,result:{status:"OK"}})+"\n");
                    setTimeout(()=>{gate.revoke(request.deviceId);console.log("PASS: Revocation issued");},400);
                }
            }else throw Error("Unexpected upstream method");
        }
    });
});
await new Promise((res,rej)=>{proxy.once("error",rej);proxy.listen(0,"127.0.0.1",res)});
gate=await openMobileMiningGate({bindIp:"127.0.0.1",bindPort:22686,proxyPort:proxy.address().port,tlsOptions:{key,cert},payoutAddress,proxyPassword:"fixture",sessions,healthy:async()=>true});
writeFileSync(readyFile,JSON.stringify({pin:proxyId,port:22686}));
console.log("FIXTURE: TLS gateway ready");
process.on("SIGTERM",async()=>{await gate.close();proxy.close(()=>process.exit(verified?0:1))});
