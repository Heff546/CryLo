'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { requireBridgeApiUrl } = require('./private-bridge');
const { rememberBridgeStatusCapability, bridgeStatusCapability } = require('./bridge-status-capabilities');
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
const start = main.indexOf("secureIpcHandle('bridge-request',");
const end = main.indexOf("secureIpcHandle('bridge-release-status',", start);
assert.ok(start >= 0 && end > start);

test('inbound private status is retained outside renderer and queried with capability', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crylo-private-status-'));
  const handlers = {};
  const pid = '1234567890abcdef';
  const token = 'b'.repeat(64);
  const calls = [];
  try {
    vm.runInNewContext(main.slice(start,end), {
      secureIpcHandle: (name,fn) => {handlers[name]=fn;},
      requireBridgeApiUrl, rememberBridgeStatusCapability, bridgeStatusCapability,
      BRIDGE_API_URL: 'https://rpc.example.org/canonical',
      getNexusRuntimeConfig: async () => ({}),
      getUserDataPath: () => dir,
      fetch: async (url,opts) => {
        calls.push({url,opts});
        if(url.endsWith('/bridge/request')) return {ok:true,text:async()=>JSON.stringify({paymentId:pid,integratedAddress:'fixture',statusToken:token})};
        return {ok:true,json:async()=>({ok:true,status:'minted'})};
      }
    });
    const req = await handlers['bridge-request'](null,{});
    assert.equal(req.ok,true);
    assert.equal(req.statusToken,undefined);
    assert.equal(bridgeStatusCapability(dir,pid),token);
    const res = await handlers['bridge-status'](null,pid);
    assert.equal(res.ok,true);
    assert.equal(res.status,'minted');
    assert.equal(calls[1].url,'https://rpc.example.org/canonical/bridge/status');
    assert.equal(calls[1].opts.method,'POST');
    assert.equal(calls[1].opts.redirect,'error');
    assert.equal(calls[1].opts.headers['X-Bridge-Status-Token'],token);
    assert.equal(JSON.parse(calls[1].opts.body).paymentId,pid);
    const missing=await handlers['bridge-status'](null,'fedcba0987654321');
    assert.equal(missing.ok,false);
    assert.equal(calls.length,2);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('renderer accepts only the private minted state for inbound completion',()=>{
  const start=app.indexOf('function pollCryLoBridgeStatus()');
  const poll=app.slice(start,start+5000);
  assert.ok(poll.includes("res.status === 'minted'"));
  assert.ok(!poll.includes('if (res.processed)'));
});
