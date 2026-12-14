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
function normalizedEntry(value) {
  let s=value.split(path.win32.sep).join('/');
  while(s.startsWith('/'))s=s.slice(1);
  return s;
}
const packagedEntries=new Set(allEntries.map(normalizedEntry));
console.log('ASAR_PACKAGED_ABI_FILES:',JSON.stringify(
  [...packagedEntries].filter(x=>x.startsWith('src/abis/')).sort()
));
function readAsarFile(name){
  assert.ok(packagedEntries.has(name),'Missing packaged source asset: '+name);
  const nativeWinName=name.split('/').join(path.win32.sep);
  const choices=platform==='win'
    ? [name,nativeWinName,path.win32.sep+nativeWinName]
    : [name];
  let failure=null;
  for(const candidate of [...new Set(choices)]){
    try{return Buffer.from(extractFile(archive,candidate));}
    catch(error){failure=error;}
  }
  throw new Error('Unable to extract packaged asset: '+name+'; '+String(failure));
}
for(const name of files){
  assert.deepEqual(readAsarFile(name),
    fs.readFileSync(path.join(sourceRoot,'electron',name)),
    'Packaged Electron source mismatch: '+name);
  console.log('ASAR_SOURCE_PARITY: PASS '+name);
}
const profile=JSON.parse(readAsarFile('security/nexus-network-profile.json').toString());
assert.equal(profile.chainId,5546);
assert.equal(profile.bridgePrivacyVersion,'private-v3-canonical');
assert.equal(profile.genesisHash,'0x16c03e3e40a1c648e85df92d3ddc8ffae9b584d69d204a37933a46fc68f3f175');
assert.equal(profile.wCryLoAddress.toLowerCase(),'0x53e57880dd0865b484afd0f467bbe8844c9d9727');
assert.equal(profile.bridgeManagerAddress.toLowerCase(),'0x625b2dc4f7f43be42715dcdcf43dd595f9f932c7');
assert.equal(profile.bridgeApiUrl,'https://rpc.crylo.network/crylonexus-canonical-api');
console.log('CANONICAL_5546_INTEGRATION: PASS');
console.log('PACKAGED_ELECTRON_SOURCE_IDENTITY: PASS');

// Testnet33 complete production source inventory.
{
  const { execFileSync } = await import('node:child_process');

  function tracked(paths) {
    return execFileSync('git', [
      '-C', sourceRoot,
      'ls-files', '-z', '--', ...paths
    ]).toString('utf8').split('\0').filter(Boolean);
  }

  const electronFiles = tracked([
    'electron/main.js',
    'electron/preload.js',
    'electron/security',
    'electron/src',
    'electron/assets'
  ]);

  for (const file of electronFiles) {
    const relative = file.slice('electron/'.length);

    // electron-builder places this explicitly declared extraResource outside
    // app.asar on macOS. Verify its actual shipped location, never omit it.
    if (platform === 'mac' && relative === 'security/macos-update-client.js') {
      assert.deepEqual(fs.readFileSync(path.join(path.dirname(archive), 'macos-update', 'macos-update-client.js')),
        fs.readFileSync(path.join(sourceRoot, file)), 'Packaged macOS updater mismatch');
      console.log('COMPLETE_MAC_UPDATER_PARITY:', file);
      continue;
    }

    assert.deepEqual(
      readAsarFile(relative),
      fs.readFileSync(path.join(sourceRoot, file)),
      'Electron production mismatch: ' + relative
    );

    console.log('COMPLETE_ELECTRON_PARITY:', relative);
  }

  const resources = path.dirname(archive);

  if (platform === 'mac') {
    const macTrustInputs = [
      'scripts/release/macos-package-trust.js',
      'scripts/release/macos-unsigned-update-stage.js',
      'scripts/release/keys/crylo-testnet-release-ed25519-public.pem',
      'electron/security/macos-update-client.js',
      'scripts/release/macos-installed-update.js',
      'scripts/release/macos-installed-release-state.js'
    ];
    for (const file of macTrustInputs) {
      assert.deepEqual(fs.readFileSync(path.join(resources, 'macos-update', path.basename(file))),
        fs.readFileSync(path.join(sourceRoot, file)), 'Packaged macOS trust resource mismatch: ' + file);
      console.log('COMPLETE_MAC_TRUST_PARITY:', file);
    }
  }

  function verifyResources(prefix, destination, files) {
    for (const file of files) {
      const relative = file.slice(prefix.length + 1);

      assert.deepEqual(
        fs.readFileSync(
          path.join(resources, destination, relative)
        ),
        fs.readFileSync(path.join(sourceRoot, file)),
        'Packaged resource mismatch: ' + file
      );

      console.log('COMPLETE_RESOURCE_PARITY:', file);
    }
  }

  const runtime = 'node-operator/runtime';

  const runtimeFiles = tracked([
    runtime + '/package.json',
    runtime + '/package-lock.json',
    runtime + '/src',
    runtime + '/abis'
  ]);

  verifyResources(
    runtime, 'operator-runtime', runtimeFiles
  );

  const protocol = 'node-operator/protocol';

  const protocolFiles = tracked([
    protocol + '/package.json',
    protocol + '/package-lock.json',
    protocol + '/schemas',
    protocol + '/validation',
    protocol + '/test-vectors',
    protocol + '/examples'
  ]);

  verifyResources(
    protocol, 'protocol', protocolFiles
  );

  const runtimePackage = JSON.parse(
    fs.readFileSync(
      path.join(
        resources, 'operator-runtime', 'package.json'
      ), 'utf8'
    )
  );

  assert.equal(runtimePackage.version, '2.0.4');

  console.log('COMPLETE_ELECTRON_FILES:', electronFiles.length);
  console.log('COMPLETE_RUNTIME_FILES:', runtimeFiles.length);
  console.log('COMPLETE_PROTOCOL_FILES:', protocolFiles.length);
  console.log('COMPLETE_PRODUCTION_SOURCE_PARITY: PASS');
}
