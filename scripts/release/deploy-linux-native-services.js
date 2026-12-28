'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const managedDirectory = '/opt/crylo/bin';
const nativeNames = ['CryLo-daemon', 'CryLo-wallet', 'CryLo-wallet-rpc'];
const roles = {
  'crylo-anchor.service': '/etc/crylo/crylo-anchor.conf',
  'crylo-relay.service': '/etc/crylo/crylo-relay.conf'
};

function deployLinuxNativeServices({
  native, commit, probe, privileged, waitForProbe,
  exists = fs.existsSync, read = (p) => fs.readFileSync(p, 'utf8'),
  hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'),
  log = console.log, createId = () => crypto.randomBytes(12).toString('hex')
}) {
  const requireOk = (result, message) => {
    if (!result.ok) throw new Error(message);
    return result.stdout;
  };
  const system = (...args) => requireOk(probe('systemctl', args),
    'Unable to inspect CryLo systemd services.');
  const query = (service, property) =>
    system('show', service, '-p', property, '--value').trim();

  if (!exists(managedDirectory)) {
    // The desktop installation has its own signed binary directory.
    // An active managed infrastructure service must never be silently skipped.
    for (const service of Object.keys(roles)) {
      if (probe('systemctl', ['is-active', '--quiet', service]).ok)
        throw new Error('Active CryLo infrastructure has no managed native binary directory.');
    }
    return;
  }

  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/i.test(commit))
    throw new Error('Managed native deployment requires an authenticated release commit.');

  const files = nativeNames.map((name) => ({
    name, source: path.join(native.directory, name),
    target: path.join(managedDirectory, name)
  }));
  for (const f of files) {
    if (!exists(f.source)) throw new Error('Missing authenticated native artifact: ' + f.name);
    const version = requireOk(probe(f.source, ['--version']),
      'Native executable preflight failed: ' + f.name);
    const revision = version.match(/v\d+\.\d+\.\d+-([0-9a-f]{7,40})\)/i);
    if (!revision || !commit.toLowerCase().startsWith(revision[1].toLowerCase()))
      throw new Error('Native executable revision mismatch: ' + f.name);
    f.digest = hash(f.source);
    f.existed = exists(f.target);
  }

  const loaded = system('list-units', '--all', '--type=service',
    '--no-legend', '--plain', '--no-pager');
  const installed = system('list-unit-files', '--type=service',
    '--no-legend', '--no-pager');
  const names = [...new Set((loaded + '\n' + installed).split('\n')
    .map(line => line.trim().split(/\s+/)[0])
    .filter(name => /^crylo[-.][A-Za-z0-9_.@-]+\.service$/.test(name) && !name.endsWith('@.service')))];
  const active = [];
  for (const name of names) {
    const exec = query(name, 'ExecStart');
    const paths = [...exec.matchAll(/(?:^|[\s{])path=([^;\s]+)\s*;/g)].map(m => m[1]);
    const direct = paths.filter(p => files.some(f => f.target === p));
    const pinned = paths.some(p => p.startsWith('/opt/crylo/releases/') &&
      nativeNames.includes(path.basename(p)));
    if (pinned) throw new Error(name + ' uses a fixed native release path; migrate it to /opt/crylo/bin before updating.');
    if (direct.length === 0) {
      if (Object.hasOwn(roles, name) && query(name, 'ActiveState') === 'active')
        throw new Error(name + ' is active outside the managed native directory.');
      continue;
    }
    if (Object.hasOwn(roles, name) && direct[0] !== managedDirectory + '/CryLo-daemon')
      throw new Error('Managed daemon service has unexpected executable: ' + name);
    if (direct.length !== 1 || paths.length !== 1)
      throw new Error('Unsupported managed service execution layout: ' + name);
    const state = query(name, 'ActiveState');
    if (state === 'active') {
      active.push({ name, target: direct[0] });
    } else if (!['inactive', 'failed'].includes(state)) {
      throw new Error('Managed service is transitioning: ' + name);
    }
  }
  // Start daemons before wallets and stop in reverse order.
  active.sort((a,b) => Number(b.target.endsWith('/CryLo-daemon')) -
    Number(a.target.endsWith('/CryLo-daemon')));
  for (const service of active) {
    if (!Object.hasOwn(roles, service.name)) continue;
    const config = roles[service.name];
    if (!exists(config)) throw new Error('Missing CryLo daemon configuration: ' + config);
    const value = (key, fallback) => {
      const match = read(config).match(new RegExp('^\\s*' + key + '\\s*=\\s*(.+?)\\s*$', 'm'));
      return match ? match[1] : fallback;
    };
    const host = value('rpc-bind-ip', '127.0.0.1');
    const port = value('rpc-bind-port', '22641');
    service.rpcUrl = 'http://' + (host === '0.0.0.0' ? '127.0.0.1' : host) + ':' + port + '/json_rpc';
  }

  const stage = path.join(managedDirectory, '.crylo-update-' + createId());
  const changed = [];
  let stageCreated = false;
  let servicesTouched = false;
  const sudo = (...args) => privileged(args);
  const verifyRunning = (service) => {
    if (!waitForProbe(() => {
      if (!probe('systemctl', ['is-active', '--quiet', service.name]).ok) return false;
      const pid = probe('systemctl', ['show', service.name, '-p', 'MainPID', '--value']);
      if (!pid.ok || !/^[1-9]\d*$/.test(pid.stdout)) return false;
      const current = probe('sudo', ['readlink', '-f', '/proc/' + pid.stdout + '/exe']);
      const target = probe('readlink', ['-f', service.target]);
      return current.ok && target.ok && current.stdout === target.stdout;
    })) throw new Error('Managed service did not start the deployed executable: ' + service.name);
    if (service.rpcUrl && !waitForProbe(() => {
      const response = probe('curl', ['--fail', '--silent', '--max-time', '2',
        '-H', 'Content-Type: application/json', '-d',
        '{"jsonrpc":"2.0","id":"0","method":"get_info"}', service.rpcUrl]);
      if (!response.ok) return false;
      try {
        const result = JSON.parse(response.stdout).result;
        return result.status === 'OK' && result.offline === false;
      } catch { return false; }
    }, 120)) throw new Error('Managed daemon RPC failed: ' + service.name);
  };

  try {
    sudo('mkdir', '-m', '0700', '--', stage);
    stageCreated = true;
    for (const f of files) {
      f.staged = path.join(stage, f.name + '.new');
      f.backup = path.join(stage, f.name + '.before');
      sudo('install', '-o', 'root', '-g', 'root', '-m', '0755', '--', f.source, f.staged);
      const checksum = requireOk(probe('sudo', ['sha256sum', '--', f.staged]),
        'Staged checksum failed: ' + f.name).split(/\s+/)[0];
      if (checksum !== f.digest) throw new Error('Staged artifact hash mismatch: ' + f.name);
      if (f.existed) sudo('cp', '-aT', '--', f.target, f.backup);
    }
    servicesTouched = true;
    for (const service of [...active].reverse()) sudo('systemctl', 'stop', service.name);
    for (const f of files) {
      sudo('mv', '-T', '--', f.staged, f.target);
      changed.push(f);
    }
    for (const service of active) {
      sudo('systemctl', 'start', service.name);
      verifyRunning(service);
    }
    for (const f of files) {
      if (hash(f.target) !== f.digest) throw new Error('Installed artifact hash mismatch: ' + f.name);
    }
  } catch (error) {
    const rollbackErrors = [];
    const attempt = (...args) => {
      try { sudo(...args); } catch { rollbackErrors.push(args[0]); }
    };
    if (servicesTouched && changed.length) {
      for (const service of [...active].reverse()) attempt('systemctl', 'stop', service.name);
    }
    for (const f of [...changed].reverse()) {
      if (f.existed) attempt('mv', '-T', '--', f.backup, f.target);
      else attempt('rm', '-f', '--', f.target);
    }
    if (servicesTouched && !rollbackErrors.length) {
      for (const service of active) {
        attempt('systemctl', 'start', service.name);
        try { verifyRunning(service); } catch { rollbackErrors.push(service.name); }
      }
    }
    if (stageCreated && !rollbackErrors.length) attempt('rm', '-rf', '--', stage);
    if (rollbackErrors.length)
      throw new Error(error.message + '; rollback incomplete, recovery directory: ' + stage);
    throw error;
  }
  for (const f of files) log('Managed infrastructure executable verified: ' + f.target);
  log('Managed native runtime backup preserved: ' + stage);
}

module.exports = { deployLinuxNativeServices };
