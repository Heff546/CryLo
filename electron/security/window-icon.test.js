'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
test('wallet window uses packaged CryLo icon', () => {
  const root = path.join(__dirname, '..');
  const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(source.includes("icon: path.join(__dirname, 'assets', 'icon.png')"));
  assert.ok(fs.existsSync(path.join(root, 'assets', 'icon.png')));
  assert.equal(manifest.build.linux.icon, 'assets/icon.png');
  assert.ok(manifest.build.files.includes('assets/**/*'));
});
