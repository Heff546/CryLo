// Validation-only Testnet.31 staging helper. Never builds, signs or publishes.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const [archive, platform, arch, output] = process.argv.slice(2);
const LEGACY_SOURCE = 'e2b37014d7b31d100003b28e2e2b9df76cbe1ffe';
assert.ok(archive && platform && arch && output);
assert.ok((platform === 'linux' && ['arm64','x64'].includes(arch)) ||
          (platform === 'win' && arch === 'x64'));
assert.ok(fs.statSync(archive).isFile());
assert.ok(!fs.existsSync(output), 'Native staging directory must be new');
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const tarCommand = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  : 'tar';
const tar = (args, maxBuffer = 64 * 1024 * 1024) => {
  const result = spawnSync(tarCommand, args, {encoding: null, maxBuffer, timeout: 180000});
  if(result.error || result.status !== 0)
    throw new Error('Authenticated archive extraction failed: ' +
                    String(result.stderr || result.error || result.status).slice(0,500));
  return result.stdout;
};
const members = tar(['-tf', archive], 8 * 1024 * 1024).toString('utf8')
  .split(/\r?\n/).filter(Boolean);
const unique = new Set(members);
assert.equal(unique.size, members.length, 'Duplicate archive path');
for(const name of members){
  assert.ok(!path.posix.isAbsolute(name) && !name.includes('\\') &&
    !name.split('/').includes('..'), 'Unsafe archive member');
}
function bytes(name) {
  const matches = members.filter(x => path.posix.basename(x.replace(/\/$/,'')) === name);
  assert.equal(matches.length,1,'Expected one native artifact member '+name);
  return tar(['-xOf',archive,matches[0]]);
}
function checkArch(name,data){
  if(platform === 'linux'){
    assert.equal(data.toString('ascii',0,4),'\x7fELF');
    assert.equal(data[4],2); assert.equal(data[5],1);
    assert.equal(data.readUInt16LE(18),arch === 'arm64' ? 183 : 62);
  }else{
    assert.equal(data.toString('ascii',0,2),'MZ');
    const offset = data.readUInt32LE(0x3c);
    assert.ok(offset > 0 && offset < data.length-6);
    assert.equal(data.toString('ascii',offset,offset+4),'PE\x00\x00');
    assert.equal(data.readUInt16LE(offset+4),0x8664);
  }
}
let definitions;
let originalManifest = null;
if(platform === 'win'){
  const manifestBytes = bytes('WINDOWS-BUILD-RUNTIME-MANIFEST.json');
  originalManifest = JSON.parse(manifestBytes);
  assert.equal(originalManifest.product,'CryLo');
  assert.equal(originalManifest.network,'testnet');
  assert.equal(originalManifest.architecture,'x64');
  assert.equal(originalManifest.gitCommit,LEGACY_SOURCE);
  assert.deepEqual(originalManifest.roots.map(x=>x.file).sort(),
    ['CryLo-daemon.exe','CryLo-wallet.exe','CryLo-wallet-rpc.exe'].sort());
  assert.ok(originalManifest.runtime.length >= 40,'Missing native runtime DLL closure');
  definitions = [...originalManifest.roots, ...originalManifest.runtime];
}else{
  definitions = ['CryLo-daemon','CryLo-wallet','CryLo-wallet-rpc'].map(file=>({file}));
}
// Create the temporary directory on the DESTINATION volume. Windows
// runner stores os.tmpdir() on C: while runner.temp is on D:; rename
// across volumes would fail even for already verified source binaries.
const parent = path.dirname(path.resolve(output));
fs.mkdirSync(parent,{recursive:true});
const temp = fs.mkdtempSync(path.join(parent,'.crylo-testnet31-native-'));
const staged = path.join(temp,'bin');
fs.mkdirSync(staged);
const hashes={};
try{
  for(const entry of definitions){
    const name=entry.file;
    assert.match(name,/^[A-Za-z0-9_.+-]+$/);
    const data=bytes(name);
    checkArch(name,data);
    const actualSha=sha(data);
    if(entry.sha256)assert.equal(actualSha,entry.sha256.toLowerCase(),'Manifest SHA mismatch: '+name);
    if(entry.size)assert.equal(data.length,entry.size,'Manifest size mismatch: '+name);
    hashes[name]=actualSha;
    const pathname=path.join(staged,name);
    fs.writeFileSync(pathname,data,{flag:'wx',mode:0o755});
    console.log('VERIFIED '+platform+'/'+arch+' '+name+' '+actualSha);
  }
  if(platform === 'win'){
    fs.writeFileSync(path.join(staged,'WINDOWS-BUILD-RUNTIME-MANIFEST.json'),
      bytes('WINDOWS-BUILD-RUNTIME-MANIFEST.json'),{flag:'wx'});
    fs.writeFileSync(path.join(staged,'BINARY-MANIFEST.txt'),
      bytes('BINARY-MANIFEST.txt'),{flag:'wx'});
  }
  const release = JSON.stringify({classification:'UNSIGNED_TESTNET31_NATIVE_INPUT',
    nativeCommit:LEGACY_SOURCE,platform,arch,sha256:hashes,
    archiveSHA256:sha(fs.readFileSync(archive))},null,2)+'\n';
  fs.writeFileSync(path.join(temp,'NATIVE-PROVENANCE.json'),release);
  fs.renameSync(temp,output);
  console.log('TESTNET31_NATIVE_ARCHIVE_STAGE: PASS');
}catch(e){
  fs.rmSync(temp,{recursive:true,force:true});
  throw e;
}
