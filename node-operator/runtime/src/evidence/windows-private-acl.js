'use strict';

// Windows-only credential ACL primitive. Derived from the existing Electron
// protected operator-path writer and runtime signing-key read policy.
// Do not write secrets until their directory and empty file are protected.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function checkPath(target, directory) {
  if (process.platform !== 'win32') throw new Error('Windows ACL operations require Windows');
  if (typeof target !== 'string' || !path.isAbsolute(target))
    throw new Error('Absolute Windows credential path required');
  const resolved = path.resolve(target);
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()))
    throw new Error('Unsafe Windows credential path');
  const real = fs.realpathSync.native(resolved);
  if (path.normalize(real).toLowerCase() !== path.normalize(resolved).toLowerCase())
    throw new Error('Windows credential path must not traverse a symbolic link or reparse redirect');
  return resolved;
}

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$target = $env:CRYLO_ACL_TARGET
$isDirectory = $env:CRYLO_ACL_DIRECTORY -eq '1'

if ([string]::IsNullOrWhiteSpace($target)) {
  throw 'CryLo ACL target is missing.'
}

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$userSid = $identity.User
$systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$administratorsSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
$allow = [System.Security.AccessControl.AccessControlType]::Allow
$fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl

$item = Get-Item -LiteralPath $target -Force
if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'CryLo private path is a reparse point.' }
if ($item.PSIsContainer -ne $isDirectory) { throw 'CryLo private path type mismatch.' }
if ($env:CRYLO_ACL_PROTECT -eq '1') {
if ($isDirectory) {
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  $propagation = [System.Security.AccessControl.PropagationFlags]::None
} else {
  $acl = New-Object System.Security.AccessControl.FileSecurity
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
  $propagation = [System.Security.AccessControl.PropagationFlags]::None
}

$acl.SetOwner($userSid)
$acl.SetAccessRuleProtection($true, $false)

foreach ($sid in @($userSid, $systemSid, $administratorsSid)) {
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, $fullControl, $inheritance, $propagation, $allow)
  [void]$acl.AddAccessRule($rule)
}

Set-Acl -LiteralPath $target -AclObject $acl

}
$verified = Get-Acl -LiteralPath $target
$ownerSid = $verified.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
if ($ownerSid -ne $userSid.Value) { throw 'CryLo private ACL owner mismatch.' }
if (-not $verified.AreAccessRulesProtected) {
  throw 'CryLo private ACL inheritance remains enabled.'
}

$allowed = @($userSid.Value, $systemSid.Value, $administratorsSid.Value)
$rules = $verified.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
$seen = @{}

foreach ($rule in $rules) {
  $sid = $rule.IdentityReference.Value
  if ($allowed -notcontains $sid) { throw ('Unexpected ACL principal: ' + $sid) }
  if ($rule.IsInherited) { throw ('Inherited ACL entry detected: ' + $sid) }
  if ($rule.AccessControlType -ne $allow) { throw ('Non-Allow ACL entry detected: ' + $sid) }
  $granted = [int64]$rule.FileSystemRights
  $required = [int64][System.Security.AccessControl.FileSystemRights]::FullControl
  if (($granted -band $required) -ne $required) { throw ('Incomplete ACL rights for: ' + $sid) }
  $seen[$sid] = $true
}

foreach ($sid in $allowed) {
  if (-not $seen.ContainsKey($sid)) { throw ('Required ACL principal is missing: ' + $sid) }
}
`;

function enforce(target, directory, protect) {
  const resolved = checkPath(target, directory);
  const exe = path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(exe, [
    '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(SCRIPT, 'utf16le').toString('base64')
  ], {
    encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024,
    env: { ...process.env, CRYLO_ACL_TARGET: resolved,
      CRYLO_ACL_DIRECTORY: directory ? '1' : '0', CRYLO_ACL_PROTECT: protect ? '1' : '0' }
  });
  if (result.error || result.status !== 0)
    throw new Error('Windows credential ACL ' + (protect ? 'protection' : 'verification') +
      ' failed: ' + String(result.stderr || result.stdout || result.error?.message || result.status).trim());
  checkPath(resolved, directory);
}

function protectWindowsPrivatePath(target, directory = false) {
  enforce(target, directory, true);
}
function assertWindowsPrivatePath(target, directory = false) {
  enforce(target, directory, false);
}

// Only create new files here; do not repair an untrusted existing credential.
function writeNewWindowsPrivateFile(target, value) {
  assertWindowsPrivatePath(path.dirname(target), true);
  fs.closeSync(fs.openSync(target, 'wx'));
  try {
    protectWindowsPrivatePath(target);
    const fd = fs.openSync(target, 'r+');
    try {
      fs.writeFileSync(fd, value);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    assertWindowsPrivatePath(target);
  } catch (error) {
    fs.rmSync(target, { force: true });
    throw error;
  }
}

module.exports = Object.freeze({
  protectWindowsPrivatePath, assertWindowsPrivatePath, writeNewWindowsPrivateFile
});
