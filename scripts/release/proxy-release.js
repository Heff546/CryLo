'use strict';

// Proxy payload is part of the existing signed desktop artifact. Windows
// library names in the outer archive are prefixed to avoid daemon DLL clashes.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const windowsMembers = Object.freeze([
  ['CryLo-proxy.exe', 'CryLo-proxy.exe'],
  ['CryLo-proxy-libcrypto-3-x64.dll', 'libcrypto-3-x64.dll'],
  ['CryLo-proxy-libssl-3-x64.dll', 'libssl-3-x64.dll'],
  ['CryLo-proxy-uv.dll', 'uv.dll']
].map(Object.freeze));
const unixMembers = Object.freeze([Object.freeze(['CryLo-proxy', 'CryLo-proxy'])]);

function required(network, sequence, platform, architecture) {
  return network === 'testnet' && Number.isSafeInteger(sequence) &&
    sequence >= 43 && (
      (platform === 'linux' && ['x64', 'arm64'].includes(architecture)) ||
      (['win', 'mac'].includes(platform) && architecture === 'x64')
    );
}

function members(platform) {
  if (platform === 'win') return windowsMembers;
  if (platform === 'linux' || platform === 'mac') return unixMembers;
  throw Error('Unsupported CryLo proxy platform');
}

function installations(platform, extracted, directory) {
  return members(platform).map(([entry, name]) => ({
    source: path.join(extracted, entry),
    destination: path.join(directory, name)
  }));
}

function verifyExecutable(directory, platform, env = process.env) {
  const binary = path.join(directory, members(platform)[0][1]);
  for (const [, name] of members(platform)) {
    if (!fs.lstatSync(path.join(directory, name)).isFile()) {
      throw Error('CryLo proxy payload member is not a regular file: ' + name);
    }
  }
  const result = spawnSync(binary, ['--version'], {
    cwd: directory, env, encoding: 'utf8', shell: false,
    windowsHide: true, timeout: 15000
  });
  if (result.error || result.status !== 0 ||
      !/CryLo Proxy [0-9]+\.[0-9]+\.[0-9]+/.test(String(result.stdout) + String(result.stderr))) {
    throw Error('Authenticated CryLo proxy failed native execution: ' +
      (result.error?.message || String(result.stderr || result.status)));
  }
  console.log('CryLo Proxy native preflight: PASS');
}
module.exports = Object.freeze({required, members, installations, verifyExecutable});
