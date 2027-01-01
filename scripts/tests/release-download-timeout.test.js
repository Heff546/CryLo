'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'crylo.js'), 'utf8');
const start = source.indexOf('function httpsDownload(');
const end = source.indexOf('function httpsText(', start);
assert.ok(start >= 0 && end > start);

function fixture(response = {status: 0}) {
  let call;
  const context = vm.createContext({
    URL, root: '/test', process: {env: {}},
    downloadCurlExecutable: () => 'system-curl',
    spawnSync: (command, args, options) => {
      call = {command, args, options};
      return response;
    }
  });
  vm.runInContext(source.slice(start, end), context);
  return {
    download: context.httpsDownload,
    get call() { return call; },
    value(flag) { return call.args[call.args.indexOf(flag) + 1]; }
  };
}

test('small metadata downloads preserve their original timeout', () => {
  const f = fixture();
  f.download('https://github.com/test/manifest.json', 'manifest.json');
  assert.equal(f.value('--max-time'), '120');
  assert.ok(f.call.args.includes('--silent'));
  assert.ok(!f.call.args.includes('--retry'));
});

test('signed release artifacts get a longer deadline, bounded retries and visible progress', () => {
  const f = fixture();
  f.download('https://github.com/test/package.tar', 'package.tar', {releaseArtifact: true});
  assert.equal(f.value('--max-time'), '3600');
  assert.equal(f.value('--retry'), '2');
  assert.equal(f.value('--retry-max-time'), '3600');
  assert.equal(f.value('--speed-time'), '120');
  assert.equal(f.value('--speed-limit'), '1024');
  assert.ok(f.call.args.includes('--progress-bar'));
  assert.equal(f.call.options.stdio[2], 'inherit');
  assert.equal(f.call.options.shell, false);
});

test('large-artifact policy preserves HTTPS, redirect and transport failure gates', () => {
  const f = fixture({status: 28});
  assert.throws(() => f.download('https://github.com/test/package.tar', 'package.tar', {releaseArtifact: true}), /code 28/);
  assert.equal(f.value('--proto'), '=https');
  assert.equal(f.value('--proto-redir'), '=https');
  assert.equal(f.value('--max-redirs'), '5');
  assert.ok(f.call.args.includes('--tlsv1.2'));
  assert.ok(f.call.args.includes('--fail'));
  assert.ok(!f.call.args.includes('--insecure'));
  assert.throws(() => f.download('http://github.com/test/package.tar', 'package.tar', {releaseArtifact: true}), /Refusing non-HTTPS/);
});

test('both signed release artifact download phases use the large-artifact policy', () => {
  assert.match(source, /selected\.remoteArtifact\.browser_download_url,\s*artifactPath,\s*\{ releaseArtifact: true \}/);
  assert.match(source, /remoteBundle\.browser_download_url,\s*bundlePath,\s*\{ releaseArtifact: true \}/);
  assert.equal((source.match(/\{ releaseArtifact: true \}/g) || []).length, 2);
});
