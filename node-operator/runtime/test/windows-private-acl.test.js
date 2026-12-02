'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { protectWindowsPrivatePath, assertWindowsPrivatePath } = require('../src/evidence/windows-private-acl');

test('Windows credential ACL operations protect empty files before writing and reject broad access and redirects',
  { skip: process.platform !== 'win32' }, () => {
    const base = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(base, 'crylo-acl-proof-'));
    try {
      protectWindowsPrivatePath(root, true);
      assertWindowsPrivatePath(root, true);
      const file = path.join(root, 'credential');
      fs.closeSync(fs.openSync(file, 'wx'));
      // Inheritance alone does not meet the existing read policy.
      assert.throws(() => assertWindowsPrivatePath(file), /ACL verification failed/);
      protectWindowsPrivatePath(file);
      assertWindowsPrivatePath(file);
      fs.writeFileSync(file, 'synthetic-test-only');
      assertWindowsPrivatePath(file);
      const icacls = path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'icacls.exe');
      const grant = spawnSync(icacls, [file, '/grant', '*S-1-1-0:R'], { encoding: 'utf8' });
      assert.equal(grant.status, 0, grant.stderr);
      assert.throws(() => assertWindowsPrivatePath(file), /ACL verification failed/);
      protectWindowsPrivatePath(file);
      assertWindowsPrivatePath(file);
      const real = path.join(root, 'real');
      fs.mkdirSync(real);
      protectWindowsPrivatePath(real, true);
      const redirected = path.join(root, 'redirect');
      fs.symlinkSync(real, redirected, 'junction');
      assert.throws(() => protectWindowsPrivatePath(redirected, true), /Unsafe Windows credential path|reparse redirect/);
      fs.unlinkSync(redirected);
      assert.equal(fs.readFileSync(file, 'utf8'), 'synthetic-test-only');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
test('Windows-only ACL primitive refuses to pretend protection on Unix',
  { skip: process.platform === 'win32' }, () => {
    assert.throws(() => protectWindowsPrivatePath('/tmp/test'), /require Windows/);
  });
