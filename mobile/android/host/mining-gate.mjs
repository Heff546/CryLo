// LAN-only, authenticated adapter to an already authorized local CryLoProxy.
// No wallet RPCs, wallet keys, daemon mutations, or wallet data on the mobile wire.
import tls from "node:tls";
import net from "node:net";
import {readFileSync} from "node:fs";
const need=(ok,msg="invalid mining protocol")=>{if(!ok)throw Error(msg)};
const exact=(o,keys)=>o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const hex=(s,n)=>typeof s==="string"&&s.length===n&&/^[0-9a-f]+$/i.test(s);
const ident=s=>typeof s==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(s);
const localIp=s=>net.isIPv4(s)&&(/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(s)||s==="127.0.0.1");
const port=n=>Number.isInteger(n)&&n>=1024&&n<=65535;
const fields=["blob","job_id","target","algo","height","seed_hash","nonce_start","nonce_count"];
const uint32=n=>Number.isInteger(n)&&n>=0&&n<=0xffffffff;
const readNonce=n=>Buffer.from(n,"hex").readUInt32LE();
export function nonceInJob(job,nonce){
  return hex(nonce,8)&&((readNonce(nonce)-job.nonce_start)>>>0)<job.nonce_count;
}
export function sanitizeMiningJob(job){
  need(exact(job,fields),"unsupported or missing job fields");
  need(job.algo==="rx/wow"&&hex(job.seed_hash,64)&&ident(job.job_id),"unsupported mining algorithm or seed");
  need(typeof job.blob==="string"&&job.blob.length>=86&&job.blob.length<=4096&&job.blob.length%2===0&&/^[a-f0-9]+$/i.test(job.blob),"invalid hashing blob");
  need((hex(job.target,8)||hex(job.target,16))&&!/^0+$/.test(job.target),"invalid target");
  need(Number.isSafeInteger(job.height)&&job.height>=0,"invalid height");
  need(uint32(job.nonce_start)&&Number.isInteger(job.nonce_count)&&job.nonce_count>0&&job.nonce_count<=1200000,"invalid assigned nonce range");
  need(readNonce(job.blob.slice(78,86))===job.nonce_start,"assigned nonce does not match hashing blob");
  return Object.fromEntries(fields.map(k=>[k,job[k]]));
}
export function readLocalProxyConfig(path){
  const c=JSON.parse(readFileSync(path,"utf8"));
  const pools=c.pools?.filter(p=>p.enabled!==false);
  need(pools?.length===1&&pools[0].daemon===true&&pools[0].url==="127.0.0.1:22641","one local testnet daemon upstream required");
  const wallet=pools[0].user;
  need(typeof wallet==="string"&&/^[1-9A-HJ-NP-Za-km-z]{90,128}$/.test(wallet),"invalid proxy payout");
  const pw=c["access-password"]??"x";
  need(typeof pw==="string"&&pw.length<=256,"invalid proxy password configuration");
  return {wallet,password:pw};
}
function onLines(socket,handler,onFailure){
  let pending=Buffer.alloc(0);
  socket.on("data",chunk=>{
    try{
      pending=Buffer.concat([pending,chunk]);
      let i;
      while((i=pending.indexOf(10))>=0){
        need(i>0&&i<=65536);
        const line=pending.subarray(0,i);pending=pending.subarray(i+1);
        handler(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(line)));
      }
      need(pending.length<=65536);
    }catch{onFailure();}
  });
}
function send(socket,value){if(!socket.destroyed&&!socket.write(JSON.stringify(value)+"\n")){socket.destroy();}}
export async function openMobileMiningGate({bindIp,bindPort,tlsOptions,proxyPort,payoutAddress,proxyPassword,sessions,healthy,healthPollMs=3000}){
  need(localIp(bindIp)&&port(bindPort)&&port(proxyPort)&&bindPort!==proxyPort&&typeof healthy==="function"&&sessions,"invalid gateway configuration");
  need(typeof payoutAddress==="string"&&/^[1-9A-HJ-NP-Za-km-z]{90,128}$/.test(payoutAddress)&&typeof proxyPassword==="string");
  let isHealthy=false,checking=false,closing=false;
  const connections=new Set(),active=new Map();
  async function check(){
    if(checking||closing)return;
    checking=true;
    try{isHealthy=(await healthy())===true;}catch{isHealthy=false;}finally{checking=false;}
    if(!isHealthy)for(const c of [...connections])c.close();
    for(const c of [...connections])if(c.deviceId&&!sessions.enrolled(c.deviceId))c.close();
  }
  await check();
  const server=tls.createServer({...tlsOptions,minVersion:"TLSv1.2",handshakeTimeout:5000},client=>{
    if(!isHealthy||connections.size>=32){client.destroy();return;}
    let stage="hello",deviceId=null,upstream=null,sessionId=null,currentJob=null,nextId=2,lastJobAt=0;
    const pending=new Set();
    let closed=false;
    const c={get deviceId(){return deviceId},close};
    connections.add(c);
    let timer=setTimeout(close,10000);
    const watchdog=setInterval(()=>{if(stage==="mining"&&Date.now()-lastJobAt>120000)close()},5000);
    function close(){
      if(closed)return;closed=true;
      clearTimeout(timer);clearInterval(watchdog);
      connections.delete(c);if(active.get(deviceId)===c)active.delete(deviceId);
      client.destroy();upstream?.destroy();
    }
    client.on("error",close);client.on("close",close);
    function alive(){need(isHealthy&&sessions.enrolled(deviceId)&&!closed,"mining unavailable");}
    function job(value){
      alive();currentJob=sanitizeMiningJob(value);lastJobAt=Date.now();
      send(client,{type:"job",job:currentJob});
    }
    function upstreamMessage(m){
      alive();
      if(m.id===1&&stage==="upstream"){
        need(m.error==null&&m.result?.status==="OK"&&ident(m.result.id)&&Array.isArray(m.result.extensions)&&m.result.extensions.includes("nicehash"),"proxy login rejected");
        sessionId=m.result.id;stage="mining";clearTimeout(timer);
        job(m.result.job);return;
      }
      need(stage==="mining");
      if(m.method==="job"){job(m.params);return;}
      need(Number.isSafeInteger(m.id)&&pending.delete(m.id),"unknown proxy response");
      send(client,{type:"result",accepted:m.error==null&&m.result?.status==="OK"});
    }
    onLines(client,m=>{
      if(stage==="hello"){
        need(exact(m,["type","deviceId"])&&m.type==="hello"&&hex(m.deviceId,64));
        deviceId=m.deviceId;alive();stage="challenge";
        send(client,{type:"challenge",challenge:sessions.challenge(deviceId)});return;
      }
      if(stage==="challenge"){
        need(exact(m,["type","signature"])&&m.type==="auth"&&sessions.authenticate(deviceId,m.signature));
        need(!active.has(deviceId),"device already connected");active.set(deviceId,c);
        alive();stage="upstream";
        // A new worker may have to wait for the next daemon-issued work range.
        clearTimeout(timer);timer=setTimeout(close,45000);
        upstream=net.createConnection({host:"127.0.0.1",port:proxyPort});
        upstream.on("error",close);upstream.on("close",close);
        upstream.on("connect",()=>{
          try{alive();send(upstream,{id:1,jsonrpc:"2.0",method:"login",params:{login:payoutAddress,pass:proxyPassword,agent:"CryLo-Proxy-Mobile/0.3",algo:["rx/wow"]}})}catch{close()}
        });
        onLines(upstream,upstreamMessage,close);return;
      }
      alive();need(stage==="mining"&&currentJob);
      need(exact(m,["type","jobId","nonce","result"])&&m.type==="submit"&&ident(m.jobId)&&hex(m.nonce,8)&&hex(m.result,64)&&pending.size<32);
      if(m.jobId!==currentJob.job_id){send(client,{type:"result",accepted:false});return;}
      if(!nonceInJob(currentJob,m.nonce)){send(client,{type:"result",accepted:false});return;}
      const id=nextId++;pending.add(id);
      send(upstream,{id,jsonrpc:"2.0",method:"submit",params:{id:sessionId,job_id:m.jobId,nonce:m.nonce,result:m.result,algo:"rx/wow"}});
    },close);
  });
  server.maxConnections=32;
  server.on("tlsClientError",()=>{});
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(bindPort,bindIp,resolve);});
  const tick=setInterval(check,healthPollMs);
  return Object.freeze({
    revoke(id){sessions.revoke(id);for(const c of [...connections])if(c.deviceId===id)c.close();},
    async close(){closing=true;clearInterval(tick);for(const c of [...connections])c.close();await new Promise(resolve=>server.close(resolve));}
  });
}
