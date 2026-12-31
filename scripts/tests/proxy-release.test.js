'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const proxy = require('../release/proxy-release');
test('previous releases remain compatible and Testnet.43 requires exactly the supported proxy platforms', () => {
  for (const [p,a] of [['linux','x64'],['linux','arm64'],['win','x64'],['mac','x64']]) {
    assert.equal(proxy.required('testnet',42,p,a),false);
    assert.equal(proxy.required('testnet',43,p,a),true);
    assert.equal(proxy.required('testnet',44,p,a),true);
    assert.equal(proxy.required('mainnet',43,p,a),false);
  }
  assert.equal(proxy.required('testnet',43,'mac','arm64'),false);
  assert.equal(proxy.required('testnet',43,'win','arm64'),false);
});
test('Windows proxy DLL closure is separate from the daemon runtime and uses exact names', () => {
  assert.deepEqual(proxy.members('win').map(x=>x[1]),[
    'CryLo-proxy.exe','libcrypto-3-x64.dll','libssl-3-x64.dll','uv.dll'
  ]);
  const records = proxy.installations('win','outer','proxy');
  assert.equal(records[1].source,path.join('outer','CryLo-proxy-libcrypto-3-x64.dll'));
  assert.equal(records[1].destination,path.join('proxy','libcrypto-3-x64.dll'));
  assert.deepEqual(proxy.members('linux'),[['CryLo-proxy','CryLo-proxy']]);
  assert.deepEqual(proxy.members('mac'),[['CryLo-proxy','CryLo-proxy']]);
});
