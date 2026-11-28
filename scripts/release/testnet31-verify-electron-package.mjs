// Source-content verification of TESTNET.31 unsigned packaging.
// This helper runs outside the frozen 866fa95 release source checkout.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const [sourceRoot, platform, arch, asarModuleRoot] = process.argv.slice(2);
assert.ok(sourceRoot && platform && arch && asarModuleRoot);
const appBase = path.join(sourceRoot,'electron','dist');
let archive;
if(platform === 'linux')archive=path.join(appBase,arch === 'x64' ? 'linux-unpacked' : 'linux-arm64-unpacked','resources','app.asar');
else if(platform === 'win')archive=path.join(appBase,'win-unpacked','resources','app.asar');
else if(platform === 'mac')archive=path.join(appBase,arch === 'arm64' ? 'mac-arm64' : 'mac',
  'CryLo Wallet.app','Contents','Resources','app.asar');
else throw Error('Unknown platform');
assert.ok(fs.statSync(archive).isFile(),'Missing packaged app.asar');
const pkg = JSON.parse(fs.readFileSync(path.join(asarModuleRoot,'package.json'),'utf8'));
assert.equal(pkg.version,'4.3.1');
const { extractFile } = await import(pathToFileURL(path.join(asarModuleRoot,'lib','asar.js')).href);
assert.equal(typeof extractFile,'function');
const files=[
  'main.js','preload.js','src/app.js',
  'security/nexus-network-profile.json','security/private-bridge.js',
  'security/bridge-status-capabilities.js','src/abis/BridgeManager.json',
  'src/abis/BridgeManagerCanonical5546.json'
];
const { listPackage } = await import(pathToFileURL(path.join(asarModuleRoot,'lib','asar.js')).href);
const allEntries = listPackage(archive);
const listed = allEntries.filter(p => p.toLowerCase().includes('abis'));
console.log('PACKAGED_ABI_FILES:',JSON.stringify(listed));
console.log('ASAR_FILE_COUNT:',allEntries.length);
console.log('ASAR_SRC_SAMPLES:',JSON.stringify(allEntries.filter(p => p.toLowerCase().includes('src')).slice(0,40)));
console.log('ASAR_JSON_SAMPLES:',JSON.stringify(allEntries.filter(p => p.toLowerCase().endsWith('.json')).slice(0,35)));
const legacyPath = 'src/abis/BridgeManager.json';
const legacyRequired = platform !== 'win';
if(platform === 'win' && !listed.some(p=>(p.startsWith('/') ? p.slice(1) : p)===legacyPath)){
  const mainJs=fs.readFileSync(path.join(sourceRoot,'electron','main.js'),'utf8');
  assert.ok(!mainJs.includes("require('./src/abis/BridgeManager.json')"),'Legacy ABI required at runtime but missing');
  console.log('WINDOWS_UNUSED_LEGACY_ABI: EXCLUDED_FROM_ASAR');
}
for(const name of files){
  if(platform==='win' && name===legacyPath && !listed.some(p=>(p.startsWith('/') ? p.slice(1) : p)===legacyPath))continue;
  assert.deepEqual(Buffer.from(extractFile(archive,name)),
    fs.readFileSync(path.join(sourceRoot,'electron',name)),
    'Packaged Electron source mismatch: '+name);
  console.log('ASAR_SOURCE_PARITY: PASS '+name);
}
const profile=JSON.parse(extractFile(archive,'security/nexus-network-profile.json').toString());
assert.equal(profile.chainId,5546);
assert.equal(profile.bridgePrivacyVersion,'private-v3-canonical');
assert.equal(profile.genesisHash,'0x16c03e3e40a1c648e85df92d3ddc8ffae9b584d69d204a37933a46fc68f3f175');
assert.equal(profile.wCryLoAddress.toLowerCase(),'0x53e57880dd0865b484afd0f467bbe8844c9d9727');
assert.equal(profile.bridgeManagerAddress.toLowerCase(),'0x625b2dc4f7f43be42715dcdcf43dd595f9f932c7');
assert.equal(profile.bridgeApiUrl,'');
console.log('CANONICAL_5546_INTEGRATION: PASS');
console.log('PACKAGED_ELECTRON_SOURCE_IDENTITY: PASS');
