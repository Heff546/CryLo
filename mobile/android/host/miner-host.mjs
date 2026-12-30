// Host-only testnet integration. No wallet RPC is reachable through the gate.
import {createHash,X509Certificate} from "node:crypto";
import {readFileSync,writeFileSync,mkdirSync,lstatSync,readdirSync,unlinkSync} from "node:fs";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {enrollMiningDevice,MiningDeviceSessions} from "./device-pairing.mjs";
import {openMobileMiningGate,readLocalProxyConfig} from "./mining-gate.mjs";
const need=(ok,msg)=>{if(!ok)throw Error(msg)};
const id=s=>typeof s==="string"&&/^[0-9a-f]{64}$/.test(s);
const uid=()=>{need(typeof process.getuid==="function"&&process.getuid()!==0,"run under a dedicated non-root POSIX account");return process.getuid()};
function protectedPath(path,dir){
  const s=lstatSync(path);
  need((dir?s.isDirectory():s.isFile())&&s.uid===uid()&&(s.mode&0o077)===0,"registry ownership or permissions invalid");
}
export class DeviceRegistry{
  constructor(directory){
    this.directory=resolve(directory);
    try{mkdirSync(this.directory,{mode:0o700})}catch(e){if(e.code!=="EEXIST")throw e}
    protectedPath(this.directory,true);
  }
  path(deviceId){need(id(deviceId),"invalid device ID");protectedPath(this.directory,true);return join(this.directory,deviceId+".json")}
  add(record){
    const path=this.path(record.deviceId);
    writeFileSync(path,JSON.stringify(record)+"\n",{flag:"wx",mode:0o600});
  }
  revoke(deviceId){const path=this.path(deviceId);protectedPath(path,false);unlinkSync(path)}
  entries(){
    protectedPath(this.directory,true);
    return readdirSync(this.directory).map(name=>{
      need(/^[0-9a-f]{64}\.json$/.test(name),"unexpected registry entry");
      const path=join(this.directory,name);protectedPath(path,false);
      const r=JSON.parse(readFileSync(path,"utf8"));
      need(r.v===1&&r.deviceId===name.slice(0,-5)&&typeof r.proof==="string"&&typeof r.walletSignature==="string","invalid enrollment record");
      return r;
    });
  }
}
export async function localWalletRpc(method,params){
  need(["get_address","sign","verify"].includes(method),"wallet RPC not permitted");
  const response=await fetch("http://127.0.0.1:22643/json_rpc",{
    method:"POST",redirect:"error",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id:"mobile-enrollment",method,params}),signal:AbortSignal.timeout(10000)
  });
  need(response.ok,"local wallet unavailable");
  const data=await response.json();
  need(data.id==="mobile-enrollment"&&!data.error&&data.result,"local wallet rejected enrollment");
  return data.result;
}
export async function localDaemonHealthy(){
  try{
    const response=await fetch("http://127.0.0.1:22641/get_info",{redirect:"error",signal:AbortSignal.timeout(2000)});
    if(!response.ok)return false;
    const d=await response.json();
    return d.nettype==="testnet"&&d.synchronized===true&&d.offline===false&&Number.isSafeInteger(d.height)&&d.height>0&&
      Number(d.outgoing_connections_count)+Number(d.incoming_connections_count)>0;
  }catch{return false}
}
async function main(){
  uid();
  const [command,configFile,arg,approval]=process.argv.slice(2);
  need(["pair","revoke","serve"].includes(command)&&configFile,"usage: miner-host.mjs pair|revoke|serve CONFIG [request-file|device-id] [--approve]");
  const c=JSON.parse(readFileSync(configFile,"utf8"));
  const proxy=readLocalProxyConfig(c.proxyConfig);
  const cert=readFileSync(c.tlsCert),x509=new X509Certificate(cert);
  const proxyId=createHash("sha256").update(x509.raw).digest("hex");
  need(x509.checkIP(c.bindIp)===c.bindIp&&Date.now()>=Date.parse(x509.validFrom)&&Date.now()<Date.parse(x509.validTo),"host certificate invalid or wrong LAN IP");
  const registry=new DeviceRegistry(c.registryDir);
  const sessions=new MiningDeviceSessions({proxyId,payoutAddress:proxy.wallet});
  if(command==="pair"){
    need(arg&&approval==="--approve","explicit host approval required");
    const request=JSON.parse(readFileSync(arg,"utf8"));
    const record=await enrollMiningDevice({request,proxyId,payoutAddress:proxy.wallet,walletRpc:localWalletRpc,approved:true});
    sessions.admit(record);registry.add(record);
    console.log("MINING DEVICE ENROLLED:",record.deviceId);
    console.log("HOST CERTIFICATE SHA256:",proxyId);
    return;
  }
  if(command==="revoke"){registry.revoke(arg);console.log("MINING DEVICE REVOKED:",arg);return;}
  let previous=new Set();
  function refresh(){
    const records=registry.entries(),next=new Set();
    for(const r of records){sessions.admit(r);next.add(r.deviceId)}
    for(const deviceId of previous)if(!next.has(deviceId))sessions.revoke(deviceId);
    previous=next;
  }
  refresh();
  const gate=await openMobileMiningGate({
    bindIp:c.bindIp,bindPort:c.bindPort,proxyPort:c.proxyPort,
    tlsOptions:{cert,key:readFileSync(c.tlsKey)},payoutAddress:proxy.wallet,proxyPassword:proxy.password,sessions,
    healthy:async()=>{
      refresh();
      const current=readLocalProxyConfig(c.proxyConfig);
      return current.wallet===proxy.wallet&&current.password===proxy.password&&await localDaemonHealthy();
    }
  });
  console.log("CRYLO TESTNET MOBILE MINING GATE READY:",c.bindIp+":"+c.bindPort);
  console.log("HOST CERTIFICATE SHA256:",proxyId);
  let stopping=false;
  async function stop(){if(stopping)return;stopping=true;await gate.close()}
  process.on("SIGINT",stop);process.on("SIGTERM",stop);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  main().catch(()=>{console.error("Mobile mining host rejected configuration or operation.");process.exitCode=1});
