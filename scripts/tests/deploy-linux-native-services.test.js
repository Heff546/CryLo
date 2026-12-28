'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { deployLinuxNativeServices } = require('../release/deploy-linux-native-services');

const stable = '/opt/crylo/bin';
const source = '/signed';
const names = ['CryLo-daemon', 'CryLo-wallet', 'CryLo-wallet-rpc'];
const commit = '598e6d4171a116aa4c27aab8ffc63fb281eb063a';
const daemon = 'crylo-relay.service';
const activeWallet = 'crylo-wallet-api.service';
const inactiveWallet = 'crylo-gas-treasury-wallet-rpc.service';

function fixture(options = {}) {
  const fs = new Map([[stable, 'directory'], ['/etc/crylo/crylo-relay.conf', 'rpc-bind-ip=127.0.0.1']]);
  for (const name of names) {
    fs.set(source + '/' + name, 'new-' + name);
    fs.set(stable + '/' + name, 'old-' + name);
  }
  const services = new Map([
    [daemon, { state: 'active', target: stable + '/CryLo-daemon', pid: '100' }],
    [activeWallet, { state: 'active', target: stable + '/CryLo-wallet-rpc', pid: '101' }],
    [inactiveWallet, { state: 'inactive', target: stable + '/CryLo-wallet-rpc', pid: '102' }],
    ['crylo-l1-signer.service', { state: 'active', target: '/opt/crylo-native-signer/runner', pid: '103' }]
  ]);
  if (options.walletOnly) services.delete(daemon);
  if (options.inactive) for (const s of services.values()) s.state = 'inactive';
  if (options.pinned) services.get(inactiveWallet).target = '/opt/crylo/releases/old/CryLo-wallet-rpc';
  if (options.noDirectory) fs.delete(stable);
  if (options.badVersion) fs.set(source + '/CryLo-wallet-rpc', 'bad');
  const commands = [];
  let failedStart = false;
  let failedMove = false;
  const ok = stdout => ({ok: true, stdout});
  const no = {ok: false, stdout: ''};
  function probe(cmd, args) {
    if (cmd.startsWith(source)) return ok('CryLo Chain Testnet (v1.0.0-' +
      (fs.get(cmd) === 'bad' ? '123456789' : commit.slice(0,9)) + ')');
    if (cmd === 'systemctl') {
      const [op, name] = args;
      if (op === 'list-units' || op === 'list-unit-files') return ok([...services.keys()].join('\n'));
      const s = services.get(name);
      if (op === 'is-active') return services.get(args.at(-1))?.state === 'active' ? ok('active') : no;
      if (op === 'show') {
        const prop = args[3];
        if (prop === 'ActiveState') return ok(s.state);
        if (prop === 'ExecStart') return ok('{ path=' + s.target + ' ; argv[]=not-printed ; }');
        if (prop === 'MainPID') return ok(s.pid);
      }
    }
    if (cmd === 'sudo' && args[0] === 'sha256sum') return ok(fs.get(args.at(-1)) + '  file');
    if (cmd === 'sudo' && args[0] === 'readlink') {
      const pid = args[2].split('/')[2];
      const service = [...services.values()].find(s => s.pid === pid);
      return service ? ok(service.target) : no;
    }
    if (cmd === 'readlink') return ok(args.at(-1));
    if (cmd === 'curl') return ok(JSON.stringify({result: {status: 'OK', offline: false}}));
    throw new Error('Unexpected probe: ' + cmd + ' ' + args.join(' '));
  }
  function privileged(args) {
    commands.push(args);
    const [op, sub, name] = args;
    const target = args.at(-1), from = args.at(-2);
    if (op === 'mkdir') fs.set(target, 'directory');
    else if (op === 'install' || op === 'cp') fs.set(target, fs.get(from));
    else if (op === 'mv') {
      if (options.failMove && target === stable + '/CryLo-wallet-rpc' && from.endsWith('.new') && !failedMove) {
        failedMove = true; throw new Error('install failed');
      }
      fs.set(target, fs.get(from)); fs.delete(from);
    } else if (op === 'rm') {
      for (const key of fs.keys()) if (key === target || key.startsWith(target + '/')) fs.delete(key);
    } else if (op === 'systemctl') {
      if (sub === 'start' && name === activeWallet && options.failStart && !failedStart) {
        failedStart = true; throw new Error('wallet start failed');
      }
      services.get(name).state = sub === 'start' ? 'active' : 'inactive';
    } else throw new Error('Unexpected privileged operation');
  }
  const run = () => deployLinuxNativeServices({
    native: {directory: source}, commit, probe, privileged,
    waitForProbe: fn => fn(), exists: p => fs.has(p),
    read: p => fs.get(p), hash: p => fs.get(p), log: () => {},
    createId: () => 'fixed'
  });
  const actions = () => commands.filter(c => c[0] === 'systemctl').map(c => c.slice(1).join(' '));
  return {fs, services, commands, run, actions};
}

test('updates all signed native executables, stops wallets before daemon and starts only active managed services', () => {
  const f = fixture();
  f.run();
  for (const name of names) assert.equal(f.fs.get(stable+'/'+name), 'new-'+name);
  assert.deepEqual(f.actions(), ['stop '+activeWallet, 'stop '+daemon, 'start '+daemon, 'start '+activeWallet]);
  assert.equal(f.services.get(inactiveWallet).state, 'inactive');
  assert.equal(f.services.get('crylo-l1-signer.service').state, 'active');
});

test('updates wallet-only hosts even when anchor and relay are not active', () => {
  const f = fixture({walletOnly: true});
  f.run();
  assert.deepEqual(f.actions(), ['stop '+activeWallet, 'start '+activeWallet]);
  assert.equal(f.fs.get(stable+'/CryLo-wallet-rpc'), 'new-CryLo-wallet-rpc');
});

test('updates inactive native executables without starting any service', () => {
  const f = fixture({inactive: true});
  f.run();
  assert.deepEqual(f.actions(), []);
  assert.equal(f.fs.get(stable+'/CryLo-wallet-rpc'), 'new-CryLo-wallet-rpc');
});

test('rolls back every native executable if a wallet restart fails', () => {
  const f = fixture({failStart: true});
  assert.throws(f.run, /wallet start failed/);
  for (const name of names) assert.equal(f.fs.get(stable+'/'+name), 'old-'+name);
  assert.equal(f.services.get(activeWallet).state, 'active');
  assert.equal(f.services.get(daemon).state, 'active');
  assert.equal(f.services.get(inactiveWallet).state, 'inactive');
});

test('rolls back partial file activation before restarting the original services', () => {
  const f = fixture({failMove: true});
  assert.throws(f.run, /install failed/);
  for (const name of names) assert.equal(f.fs.get(stable+'/'+name), 'old-'+name);
  assert.equal(f.services.get(activeWallet).state, 'active');
  assert.equal(f.services.get(daemon).state, 'active');
});

test('rejects a pinned legacy path before deployment rather than silently skipping it', () => {
  const f = fixture({pinned: true});
  assert.throws(f.run, /fixed native release path/);
  assert.deepEqual(f.commands, []);
});

test('rejects an executable from the wrong release before service changes', () => {
  const f = fixture({badVersion: true});
  assert.throws(f.run, /revision mismatch/);
  assert.deepEqual(f.commands, []);
});

test('ordinary desktop installation does not create infrastructure directories', () => {
  const f = fixture({noDirectory: true, inactive: true});
  f.run();
  assert.deepEqual(f.commands, []);
});
