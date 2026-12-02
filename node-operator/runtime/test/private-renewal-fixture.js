'use strict';

// Fixture creation only. Never patch the fs module used by production code.
// On Windows the positive renewal cases require real protected ACLs, not a mock.
const fs = require('node:fs');
const path = require('node:path');
const { protectWindowsPrivatePath, assertWindowsPrivatePath, writeNewWindowsPrivateFile } =
  require('../src/evidence/windows-private-acl');
const IS_WIN = process.platform === 'win32';

function mkdtempSync(prefix) {
  if (!IS_WIN) return fs.mkdtempSync(prefix);
  const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(path.dirname(prefix)), path.basename(prefix)));
  protectWindowsPrivatePath(directory, true);
  return directory;
}

function mkdirSync(directory, options) {
  if (!IS_WIN) return fs.mkdirSync(directory, options);
  const existed = fs.existsSync(directory);
  const result = fs.mkdirSync(directory, options);
  if (!existed) protectWindowsPrivatePath(directory, true);
  return result;
}

function writeFileSync(file, contents, options) {
  if (!IS_WIN || fs.existsSync(file)) return fs.writeFileSync(file, contents, options);
  writeNewWindowsPrivateFile(file, contents);
}

module.exports = { mkdtempSync, mkdirSync, writeFileSync, assertWindowsPrivatePath };
