'use strict';
// CI-ONLY replacement for the BUILD-TIME sync-native-binaries.js entrypoint.
// Frozen, shipped Electron source is unchanged. Native inputs are extracted
// only from Pi1-signed v1.1.1-testnet.28, checked against its runtime manifest.
// The original verify-native-binaries.js and afterPack remain authoritative.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {
  sha256,readWindowsBuildRuntimeManifest,detectPeArchitecture
}=require('./windows-runtime-dlls');

const root=path.resolve(__dirname,'../..');
const electron=path.join(root,'electron');
const platform=process.argv[2],arch=process.argv[3];
const input=process.env.CRYLO_RELEASE_BIN;
const output=path.join(root,'build','electron-runtime','win');
const ORIGINAL='e2b37014d7b31d100003b28e2e2b9df76cbe1ffe';
const FROZEN=process.env.FROZEN_SOURCE;
assert.match(FROZEN || '', /^[0-9a-f]{40}$/, 'Explicit frozen source commit required');
assert.equal(platform,'win');
assert.equal(arch,'x64');
assert.equal(process.env.CRYLO_NETWORK || 'testnet','testnet');
assert.ok(input && path.isAbsolute(input),'Explicit authenticated CRYLO_RELEASE_BIN required');
assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim(),FROZEN);
assert.ok(fs.readFileSync(path.join(electron,'main.js'),'utf8').includes("'--testnet'"));
const manifestFile='WINDOWS-BUILD-RUNTIME-MANIFEST.json';
const binaryFile='BINARY-MANIFEST.txt';
const from=path.join(input,manifestFile);
const m=readWindowsBuildRuntimeManifest(from,{architecture:'x64',network:'testnet'});
assert.equal(m.gitCommit,ORIGINAL,'Native runtime source commit mismatch');
assert.ok(m.runtime.length>=40,'Original 55-DLL closure missing');
const roots=['CryLo-daemon.exe','CryLo-wallet.exe','CryLo-wallet-rpc.exe'];
assert.deepEqual(m.roots.map(x=>x.file).sort(),roots.slice().sort());
const receipt=JSON.parse(fs.readFileSync(path.join(input,'..','NATIVE-PROVENANCE.json'),'utf8'));
assert.equal(receipt.nativeCommit,ORIGINAL);
assert.equal(receipt.classification,'UNSIGNED_TESTNET31_NATIVE_INPUT');
assert.equal(receipt.platform,'win');
assert.equal(receipt.arch,'x64');
function verify(name,expected) {
  assert.match(name,/^[A-Za-z0-9_.+-]+$/);
  const file=path.join(input,name);
  assert.ok(fs.statSync(file).isFile(),'Native file missing: '+name);
  assert.equal(detectPeArchitecture(file),'x64','Wrong PE architecture: '+name);
  const sum=sha256(file);
  assert.equal(sum,expected.sha256,'Signed runtime SHA mismatch: '+name);
  assert.equal(fs.statSync(file).size,expected.size,'Signed runtime length mismatch: '+name);
  assert.equal(sum,receipt.sha256[name],'Staged receipt mismatch: '+name);
}
for(const rootEntry of m.roots)verify(rootEntry.file,rootEntry);
for(const dll of m.runtime)verify(dll.file,dll);
const binaryText=fs.readFileSync(path.join(input,binaryFile),'utf8');
assert.ok(binaryText.includes('Platform: win'));
assert.ok(binaryText.includes('Architecture: x64'));
assert.ok(binaryText.includes('Runtime-Manifest-SHA256: '+sha256(from)));
const desired=['CryLo-daemon.exe','CryLo-wallet-rpc.exe',...m.runtime.map(x=>x.file),
  manifestFile,binaryFile];
assert.equal(new Set(desired.map(x=>x.toLowerCase())).size,desired.length);
fs.mkdirSync(path.dirname(output),{recursive:true});
if(fs.existsSync(output)) {
  assert.deepEqual(fs.readdirSync(output).sort(),desired.slice().sort(),
    'Unexpected data in preexisting Windows release staging');
  for(const name of desired)assert.equal(sha256(path.join(output,name)),sha256(path.join(input,name)),
    'Staged original native DLL hash drift: '+name);
  console.log('SIGNED_WINDOWS_NATIVE_ALREADY_STAGED: VERIFIED');
  process.exit(0);
}
fs.mkdirSync(output);
for(const name of desired){
  fs.copyFileSync(path.join(input,name),path.join(output,name),fs.constants.COPYFILE_EXCL);
  assert.equal(sha256(path.join(output,name)),sha256(path.join(input,name)));
}
console.log('SIGNED_WINDOWS_NATIVE_FILES: '+desired.length);
console.log('SIGNED_WINDOWS_RUNTIME_DLL_COUNT: '+m.runtime.length);
console.log('SIGNED_WINDOWS_RUNTIME_MANIFEST: VERIFIED');
console.log('BUILDER_CI_ONLY_NATIVE_COPY: PASS');
