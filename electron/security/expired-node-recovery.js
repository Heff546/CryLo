'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Wallet, getAddress, verifyTypedData } = require('ethers');
const { verifyAuthorization } = require('./node-renewal-staging');
const { typedDataFor } = require('./validator-reward-authorization');
const { assertWindowsPrivatePath, protectNewDirectory, writeNewPrivateFile } = require('./renewal-private-storage');

function safe(file, directory = false) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() ||
      (directory ? !stat.isDirectory() : !stat.isFile()) ||
      (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw new Error('Unsafe recovery credential path');
  }
  assertWindowsPrivatePath(file, directory);
}

function exists(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function verifyCredential({ tier, owner, nodeId, finalizationContract, authorization, key }) {
  if (Object.hasOwn(authorization, 'sessionPrivateKey')) {
    throw new Error('Private key in authorization document');
  }
  if (tier === 'Operator') {
    const dates = verifyAuthorization(authorization, key, owner, nodeId);
    return { ...dates, sessionAddress: getAddress(authorization.delegation.sessionAddress) };
  }
  if (tier !== 'Validator' || authorization.version !== 2) {
    throw new Error('Invalid Validator recovery authorization');
  }
  const d = authorization.delegation;
  const typed = typedDataFor(d);
  if (getAddress(d.validatorAddress) !== owner || d.nodeId !== nodeId ||
      getAddress(d.finalizationContract) !== getAddress(finalizationContract) ||
      new Wallet(key).address !== getAddress(d.sessionAddress) ||
      getAddress(verifyTypedData(typed.domain, typed.types, typed.value,
        authorization.delegationSignature)) !== owner) {
    throw new Error('Validator recovery credential identity mismatch');
  }
  return { issued: Date.parse(d.issuedAt), expires: Date.parse(d.expiresAt),
    sessionAddress: getAddress(d.sessionAddress) };
}

function inspectExpiredSession({ directory, tier, owner, nodeId, nodeStaking,
    finalizationContract, activeAuthorizationPath, activeKeyPath, nowMs }) {
  const root = path.resolve(directory);
  safe(root, true);
  for (const name of ['pending-renewal', 'pending-validator-renewal']) {
    if (exists(path.join(root, name))) throw new Error('A renewal is already pending');
  }
  const config = JSON.parse(fs.readFileSync(path.join(root, 'operator.json'), 'utf8'));
  if (config.tier !== tier || getAddress(config.operatorAddress) !== owner ||
      config.nodeIdentity?.publicId !== nodeId ||
      getAddress(config.contracts.nodeStaking) !== getAddress(nodeStaking)) {
    throw new Error('Recovery configuration identity mismatch');
  }
  const marker = path.join(root, 'active-' + tier.toLowerCase() + '-session.json');
  let expectedAuth = path.join(root, tier === 'Operator' ? 'authorization.json' :
    'validator-reward-approval-authorization.json');
  let expectedKey = path.join(root, tier === 'Operator' ? 'signing-key' : 'validator-session.key');
  let markerHash = null;
  if (exists(marker)) {
    safe(marker);
    const raw = fs.readFileSync(marker);
    const record = JSON.parse(raw);
    const relative = path.join('renewal-sessions', tier.toLowerCase() + '-' +
      getAddress(record.sessionAddress).toLowerCase());
    if (record.version !== 1 || record.tier !== tier || record.relativeDirectory !== relative) {
      throw new Error('Invalid recovery session marker');
    }
    safe(path.join(root, 'renewal-sessions'), true);
    safe(path.join(root, relative), true);
    expectedAuth = path.join(root, relative, 'authorization.json');
    expectedKey = path.join(root, relative, tier === 'Operator' ? 'signing-key' : 'session.key');
    markerHash = digest(raw);
  }
  if (path.resolve(activeAuthorizationPath) !== expectedAuth ||
      path.resolve(activeKeyPath) !== expectedKey) throw new Error('Recovery credential selection changed');
  safe(expectedAuth);
  safe(expectedKey);
  const rawAuth = fs.readFileSync(expectedAuth);
  const rawKey = fs.readFileSync(expectedKey);
  const previous = verifyCredential({ tier, owner, nodeId, finalizationContract,
    authorization: JSON.parse(rawAuth), key: rawKey.toString().trim() });
  if (!Number.isSafeInteger(nowMs) || previous.expires > nowMs) {
    throw new Error('Existing authorization has not expired');
  }
  // Do not discard peer observations or unfinished windows. Validator
  // approval/replay/consensus state is never replaced by credential recovery.
  if (tier === 'Operator') {
    if (!path.isAbsolute(config.service?.dataDirectory || '')) {
      throw new Error('Missing peer-window state directory');
    }
    const peerFile = path.join(config.service.dataDirectory, 'verification',
      'operator-peer-windows.json');
    if (exists(peerFile)) {
      const peer = JSON.parse(fs.readFileSync(peerFile, 'utf8'));
      if (peer.version !== 2 || !peer.peers || typeof peer.peers !== 'object' ||
          Array.isArray(peer.peers) || !Array.isArray(peer.finalized) ||
          Object.keys(peer.peers).length !== 0) {
        throw new Error('Unfinished peer windows require reconciliation');
      }
    }
  }
  return Object.freeze({ ...previous, markerHash, authHash: digest(rawAuth),
    keyHash: digest(rawKey) });
}

function sync(file, directory = false) {
  if (directory && process.platform === 'win32') return;
  const fd = fs.openSync(file, process.platform === 'win32' ? 'r+' : 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function commitExpiredSession({ recovery, previous, checkpoint, authorization, signingKey, nowMs }) {
  const current = inspectExpiredSession({ ...recovery, nowMs });
  if (JSON.stringify(current) !== JSON.stringify(previous)) {
    throw new Error('Expired credentials changed during activation');
  }
  const { directory, tier, owner, nodeId, finalizationContract, nodeStaking } = recovery;
  const renewed = verifyCredential({ tier, owner, nodeId, finalizationContract,
    authorization, key: signingKey });
  if (checkpoint.chainId !== 5546 || checkpoint.tier !== tier ||
      checkpoint.walletAddress !== owner || checkpoint.nodeStaking !== getAddress(nodeStaking) ||
      checkpoint.confirmations < 2 ||
      renewed.issued !== Date.parse(checkpoint.issuedAt) ||
      renewed.expires !== Date.parse(checkpoint.expiresAt) ||
      renewed.issued < current.expires || renewed.expires <= nowMs ||
      renewed.sessionAddress === current.sessionAddress) {
    throw new Error('Recovered credential does not match confirmed activation');
  }

  // Publish the new protected pair, then atomically select it. The old
  // credentials and all historical evidence remain untouched.
  const root = path.resolve(directory);
  const sessions = path.join(root, 'renewal-sessions');
  if (!exists(sessions)) {
    fs.mkdirSync(sessions, { mode: 0o700 });
    protectNewDirectory(sessions);
  }
  safe(sessions, true);
  const relativeDirectory = path.join('renewal-sessions', tier.toLowerCase() + '-' +
    renewed.sessionAddress.toLowerCase());
  const destination = path.join(root, relativeDirectory);
  if (exists(destination)) throw new Error('Recovery session already exists');
  const temporary = fs.mkdtempSync(path.join(sessions, '.recovery-'));
  const marker = path.join(root, 'active-' + tier.toLowerCase() + '-session.json');
  const tempMarker = path.join(root, '.recovery-marker-' + crypto.randomBytes(16).toString('hex'));
  try {
    protectNewDirectory(temporary);
    const authFile = path.join(temporary, 'authorization.json');
    const keyFile = path.join(temporary, tier === 'Operator' ? 'signing-key' : 'session.key');
    writeNewPrivateFile(authFile, JSON.stringify(authorization, null, 2) + '\n');
    writeNewPrivateFile(keyFile, signingKey.trim() + '\n');
    sync(authFile); sync(keyFile); sync(temporary, true);
    fs.renameSync(temporary, destination);
    sync(sessions, true);
    writeNewPrivateFile(tempMarker, JSON.stringify({ version: 1, tier,
      sessionAddress: renewed.sessionAddress, relativeDirectory }, null, 2) + '\n');
    sync(tempMarker);
    fs.renameSync(tempMarker, marker);
    sync(root, true);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
    fs.rmSync(tempMarker, { force: true });
  }
  return { status: 'RECOVERED', sessionAddress: renewed.sessionAddress };
}

module.exports = { inspectExpiredSession, commitExpiredSession };
