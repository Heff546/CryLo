'use strict';
const fs = require('node:fs');
const path = require('node:path');

// The exact same reviewed ACL implementation ships in operator-runtime.
function implementation() {
  const file = process.versions.electron && require('electron').app?.isPackaged
    ? path.join(process.resourcesPath, 'operator-runtime', 'src', 'evidence', 'windows-private-acl.js')
    : path.resolve(__dirname, '..', '..', 'node-operator', 'runtime', 'src', 'evidence', 'windows-private-acl.js');
  return require(file);
}
function assertWindowsPrivatePath(file, directory = false) {
  if (process.platform === 'win32') implementation().assertWindowsPrivatePath(file, directory);
}
function protectNewDirectory(file) {
  if (process.platform === 'win32') implementation().protectWindowsPrivatePath(file, true);
  else fs.chmodSync(file, 0o700);
}
function writeNewPrivateFile(file, value) {
  if (process.platform === 'win32') implementation().writeNewWindowsPrivateFile(file, value);
  else fs.writeFileSync(file, value, { mode: 0o600, flag: 'wx' });
}
module.exports = { assertWindowsPrivatePath, protectNewDirectory, writeNewPrivateFile };
