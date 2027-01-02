import test from "node:test";
import assert from "node:assert/strict";
import {sanitizeMiningJob,readLocalProxyConfig,nonceInJob} from "./mining-gate.mjs";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const job={blob:"00".repeat(39)+"feffffff"+"00".repeat(37),job_id:"abc",target:"ffffffff",algo:"rx/wow",height:3949,seed_hash:"11".repeat(32),nonce_start:0xfffffffe,nonce_count:4};
test("mobile receives only public RandomWOW job data",()=>{
  assert.deepEqual(sanitizeMiningJob(job),job);
  for(const field of ["sig_key","wallet_address","spendkey","viewkey","password","commitment"])
    assert.throws(()=>sanitizeMiningJob({...job,[field]:"secret-fixture"}));
  assert.throws(()=>sanitizeMiningJob({...job,algo:"rx/0"}));
  assert.throws(()=>sanitizeMiningJob({...job,target:"00000000"}));
  assert.throws(()=>sanitizeMiningJob({...job,seed_hash:"bad"}));
});
test("nonce range is mandatory, matches the blob, and handles uint32 wrap",()=>{
  const {nonce_start,nonce_count,...legacy}=job;
  assert.throws(()=>sanitizeMiningJob(legacy));
  for(const invalid of [{nonce_start:-1},{nonce_start:5},{nonce_count:0},{nonce_count:1200001},{nonce_count:1.5}])
    assert.throws(()=>sanitizeMiningJob({...job,...invalid}));
  for(const nonce of ["feffffff","ffffffff","00000000","01000000"])assert.equal(nonceInJob(job,nonce),true);
  for(const nonce of ["fdffffff","02000000","12345600","bad"])assert.equal(nonceInJob(job,nonce),false);
});
test("single host-local daemon payout is the only supported configuration",()=>{
  const dir=mkdtempSync(join(tmpdir(),"crylo-proxy-test-"));
  try{
    const path=join(dir,"proxy.json"),wallet="9"+"A".repeat(94);
    const p={enabled:true,daemon:true,url:"127.0.0.1:22641",user:wallet};
    writeFileSync(path,JSON.stringify({pools:[p],"access-password":"local-only"}));
    assert.deepEqual(readLocalProxyConfig(path),{wallet,password:"local-only"});
    for(const pools of [[{...p,url:"example.org:22641"}],[p,p],[{...p,daemon:false}]]){
      writeFileSync(path,JSON.stringify({pools}));assert.throws(()=>readLocalProxyConfig(path));
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
});

import tls from "node:tls";
import net from "node:net";
import {once} from "node:events";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {generateKeyPairSync,createHash,sign} from "node:crypto";
import {MiningDeviceSessions} from "./device-pairing.mjs";
import {openMobileMiningGate} from "./mining-gate.mjs";
import {DeviceRegistry} from "./miner-host.mjs";

test("protected host registry persists enrollment and removes revoked device", {skip:process.getuid?.()===0||process.platform==="win32"},()=>{
  const dir=mkdtempSync(join(tmpdir(),"crylo-registry-"));
  try{
    const r=new DeviceRegistry(dir),record={v:1,deviceId:"a".repeat(64),proof:"test",walletSignature:"test"};
    r.add(record);assert.deepEqual(new DeviceRegistry(dir).entries(),[record]);
    assert.throws(()=>r.add(record));r.revoke(record.deviceId);assert.deepEqual(r.entries(),[]);
  }finally{rmSync(dir,{recursive:true,force:true})}
});
const listen=async server=>{server.listen(0,"127.0.0.1");await once(server,"listening");return server.address().port};
function messages(socket){
  let buffer="",queue=[],waiters=[];
  socket.on("data",c=>{buffer+=c.toString();let i;while((i=buffer.indexOf("\n"))>=0){const m=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1);if(waiters.length)waiters.shift()(m);else queue.push(m)}});
  return ()=>queue.length?Promise.resolve(queue.shift()):new Promise(resolve=>waiters.push(resolve));
}
test("TLS gate authenticates device, forwards shares, keeps payout host-only and disconnects revoked device",{timeout:15000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),"crylo-gate-"));
  let upstream,gate,client;
  const sockets=new Set();
  try{
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",join(dir,"key"),"-out",join(dir,"cert"),"-days","1","-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1"],{stdio:"ignore"});
    const cert=readFileSync(join(dir,"cert")),key=readFileSync(join(dir,"key"));
    const payout="9"+"A".repeat(94),proxyId="a".repeat(64);
    const device=generateKeyPairSync("ec",{namedCurve:"prime256v1"}),der=device.publicKey.export({format:"der",type:"spki"});
    const deviceId=createHash("sha256").update(der).digest("hex");
    const sessions=new MiningDeviceSessions({proxyId,payoutAddress:payout});
    sessions.admit({proxyId,payoutAddress:payout,deviceId,devicePublicKey:der.toString("base64")});
    let login,submission;
    upstream=net.createServer(s=>{
      sockets.add(s);s.on("close",()=>sockets.delete(s));s.on("error",()=>{});
      const next=messages(s);
      (async()=>{
        login=await next();
        s.write(JSON.stringify({id:1,result:{id:"session",status:"OK",extensions:["nicehash"],job}})+"\n");
        submission=await next();
        s.write(JSON.stringify({id:submission.id,result:{status:"OK"}})+"\n");
      })().catch(()=>s.destroy());
    });
    const proxyPort=await listen(upstream);
    const temporary=net.createServer(),bindPort=await listen(temporary);
    await new Promise(resolve=>temporary.close(resolve));
    gate=await openMobileMiningGate({bindIp:"127.0.0.1",bindPort,proxyPort,tlsOptions:{cert,key},payoutAddress:payout,proxyPassword:"host-only",sessions,healthy:async()=>true,healthPollMs:50});
    client=tls.connect({host:"127.0.0.1",port:bindPort,ca:cert});client.on("error",()=>{});
    const next=messages(client);
    await once(client,"secureConnect");
    client.write(JSON.stringify({type:"hello",deviceId})+"\n");
    const challenge=await next();assert.equal(challenge.type,"challenge");
    client.write(JSON.stringify({type:"auth",signature:sign("sha256",Buffer.from(challenge.challenge),device.privateKey).toString("base64")})+"\n");
    const actual=await next();assert.deepEqual(actual,{type:"job",job});
    assert.equal(login.params.login,payout);assert.equal(login.params.pass,"host-only");assert.equal(login.params.agent,"CryLo-Proxy-Mobile/0.3");
    client.write(JSON.stringify({type:"submit",jobId:job.job_id,nonce:"02000000",result:"11".repeat(32)})+"\n");
    assert.deepEqual(await next(),{type:"result",accepted:false});
    assert.equal(submission,undefined);
    client.write(JSON.stringify({type:"submit",jobId:job.job_id,nonce:"00000000",result:"11".repeat(32)})+"\n");
    assert.deepEqual(await next(),{type:"result",accepted:true});
    assert.equal(submission.params.nonce,"00000000");
    assert.equal(submission.params.id,"session");assert.equal(submission.params.job_id,job.job_id);
    const closed=once(client,"close");sessions.revoke(deviceId);await closed;
  }finally{
    client?.destroy();await gate?.close();for(const s of sockets)s.destroy();
    if(upstream)await new Promise(resolve=>upstream.close(resolve));
    rmSync(dir,{recursive:true,force:true});
  }
});
