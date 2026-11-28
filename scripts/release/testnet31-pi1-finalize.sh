#!/usr/bin/env bash
# CryLo v1.1.1-testnet.31: prepare, authenticate, sign and publish on Pi1.
# Uses the existing Pi1 signing key. Never uploads or prints private key bytes.
set -euo pipefail
umask 077

REPO='Heff546/CryLo'
FROZEN='866fa9599458baa6d0cdcc1cc27755a9c13f9bdd'
NATIVE_COMMIT='e2b37014d7b31d100003b28e2e2b9df76cbe1ffe'
TAG='v1.1.1-testnet.31'
ROOT="$HOME/CryLo-Testing"
CRYLO="$HOME/CryLo"
INPUT="$ROOT/Testnet31-Final-CI-Inputs"
SIGN="$ROOT/Testnet31-Official-Signing-Source"
NATIVE="$ROOT/Testnet31-Native-ARM64-v28/bin"
APP="$ROOT/Testnet31-Electron-ARM64/electron/dist/CryLo Wallet-1.1.1-arm64.AppImage"
BRANCH='release/testnet31-signed-source-20261128'

printf '===== PREPUBLICATION SAFETY =====\n'
[ "$(uname -m)" = 'aarch64' ]
[ -f "$APP" ] && [ -d "$NATIVE" ] && [ -d "$CRYLO/.git" ]
command -v gh >/dev/null
command -v node >/dev/null
command -v git >/dev/null
AVAILABLE_KIB="$(df -Pk "$ROOT" | awk 'NR==2 {print $4}')"
if [ -z "$AVAILABLE_KIB" ] || [ "$AVAILABLE_KIB" -lt 2600000 ]; then
  echo 'STOP: Free at least 2.6 GB on Pi1 before downloading and duplicating release candidates'
  exit 1
fi
[ ! -e "$INPUT" ] && [ ! -e "$SIGN" ]
if git -C "$CRYLO" show-ref --verify --quiet "refs/heads/$BRANCH"; then
  echo 'STOP: signing branch already exists'; exit 1
fi
if git -C "$CRYLO" show-ref --verify --quiet "refs/tags/$TAG"; then
  echo 'STOP: official tag already exists locally'; exit 1
fi
if [ -n "$(git -C "$CRYLO" ls-remote --tags origin "refs/tags/$TAG")" ]; then
  echo 'STOP: official tag already exists on GitHub'; exit 1
fi
if gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1; then
  echo 'STOP: official release already exists'; exit 1
fi
printf '%s  %s\n' \
  'c0093e27ba392b3678318b82a1d4e62cbcadaca87a6c501a5fd2cc37010e9fd1' \
  "$APP" | sha256sum -c -

printf '===== DOWNLOAD FOUR COMPLETED CI ARTIFACTS =====\n'
mkdir -p "$INPUT"
gh run download 46178034472 --repo "$REPO" \
  --name crylo-testnet31-windows-x64-UNSIGNED --dir "$INPUT/win-x64"
gh run download 46176450578 --repo "$REPO" \
  --name crylo-testnet31-linux-x64-UNSIGNED --dir "$INPUT/linux-x64"
gh run download 46176237605 --repo "$REPO" \
  --name crylo-testnet31-mac-x64-UNSIGNED --dir "$INPUT/mac-x64"
gh run download 46176237605 --repo "$REPO" \
  --name crylo-testnet31-mac-arm64-UNSIGNED --dir "$INPUT/mac-arm64"
for target in win-x64 linux-x64 mac-x64 mac-arm64; do
  echo "===== CHECK CI ARTIFACT: $target ====="
  (cd "$INPUT/$target" && sha256sum -c SHA256SUMS-CI-ONLY.txt)
done

printf '===== INDEPENDENT NATIVE PROVENANCE AND PACKAGE CHECK =====\n'
python3 - "$INPUT" "$NATIVE" "$APP" "$FROZEN" "$NATIVE_COMMIT" <<'PY'
from pathlib import Path
import hashlib, json, sys, tarfile, zipfile
inputs,native,app=map(Path,sys.argv[1:4])
frozen,native_commit=sys.argv[4:6]
checks=[
 ('win-x64','win','x64','CryLo-Release-1.1.1-win-x64.zip'),
 ('linux-x64','linux','x64','CryLo-Release-1.1.1-linux-x64.tar'),
 ('mac-x64','mac','x86_64','CryLo-1.1.1-mac-x64-unsigned.pkg'),
 ('mac-arm64','mac','arm64','CryLo-1.1.1-mac-arm64-unsigned.pkg')]
def digest(data): return hashlib.sha256(data).hexdigest()
for directory,platform,arch,filename in checks:
    root=inputs/directory
    prov=json.loads((root/'NATIVE-PROVENANCE.json').read_text())
    assert prov['nativeCommit']==native_commit,(directory,'wrong native source')
    assert prov['platform']==platform and prov['arch']==arch,(directory,'wrong architecture')
    assert prov['classification']=='UNSIGNED_TESTNET31_NATIVE_INPUT'
    payload=root/filename
    assert payload.is_file() and payload.stat().st_size>1_000_000, filename
    if platform=='win':
        with zipfile.ZipFile(payload) as z:
            names=set(z.namelist())
            m=json.loads(z.read('WINDOWS-BUILD-RUNTIME-MANIFEST.json'))
            assert m['gitCommit']==native_commit and m['network']=='testnet'
            roots=m['roots']; dlls=m['runtime']
            assert len(roots)==3 and len(dlls)>=40
            wanted={r['file'] for r in roots}|{d['file'] for d in dlls}
            assert wanted.issubset(names)
            assert 'CryLo-Wallet-Setup-1.1.1-x64.exe' in names
            assert {n for n in names if n.lower().endswith('.dll')}=={d['file'] for d in dlls}
            for entry in roots+dlls:
                data=z.read(entry['file'])
                assert len(data)==entry['size']
                assert digest(data)==entry['sha256']==prov['sha256'][entry['file']]
            print('WIN_X64_SIGNED_NATIVE_DLL_CLOSURE: PASS')
    if platform=='linux':
        with tarfile.open(payload) as t:
            members={Path(m.name).name:m for m in t.getmembers() if m.isfile()}
            names={'CryLo-daemon','CryLo-wallet','CryLo-wallet-rpc',
                   'CryLo-Wallet-1.1.1-x64.AppImage'}
            assert names.issubset(members)
            for name in names-{'CryLo-Wallet-1.1.1-x64.AppImage'}:
                with t.extractfile(members[name]) as f: data=f.read()
                assert digest(data)==prov['sha256'][name]
            print('LINUX_X64_SIGNED_NATIVE_PARITY: PASS')
    print(directory,'PROVENANCE_AND_ARTIFACT: PASS')
expected={
 'CryLo-daemon':'d49a206094b0dfb56d79efeb1ade55c6b04e5d6efe48f20a54d2246f2b49f194',
 'CryLo-wallet':'a7faffe12c4cc8ac02c2df43606b5f51a31c58884e8cce5425c31308aac5fcd4',
 'CryLo-wallet-rpc':'40b687ce2305ff3d30d3b83be761d3d48e0d215f6b23c0f2c556ca9e4d074e34'
}
for name,sha in expected.items():
    assert digest((native/name).read_bytes())==sha
assert digest(app.read_bytes())=='c0093e27ba392b3678318b82a1d4e62cbcadaca87a6c501a5fd2cc37010e9fd1'
print('PI1_NATIVE_AND_APPIMAGE: VERIFIED')
PY

printf '===== PREPARE CLEAN FROZEN SIGNING WORKTREE =====\n'
git -C "$CRYLO" fetch --no-tags origin prep/testnet31-crylo-electron-sync-20261128
[ "$(git -C "$CRYLO" rev-parse FETCH_HEAD)" = "$FROZEN" ]
git -C "$CRYLO" worktree add -b "$BRANCH" "$SIGN" "$FROZEN"
[ -z "$(git -C "$SIGN" status --porcelain --untracked-files=all)" ]
DIST="$SIGN/electron/dist"
mkdir -p "$DIST"

printf '===== CREATE VERIFIED LINUX ARM64 RELEASE ARCHIVE =====\n'
python3 - "$NATIVE" "$APP" "$DIST/CryLo-Release-1.1.1-linux-arm64.tar" <<'PY'
from pathlib import Path
import sys, tarfile
native=Path(sys.argv[1]); app=Path(sys.argv[2]); output=Path(sys.argv[3])
files=[(native/name,name) for name in ('CryLo-daemon','CryLo-wallet','CryLo-wallet-rpc')]
files.append((app,'CryLo-Wallet-1.1.1-arm64.AppImage'))
with tarfile.open(output,'w',format=tarfile.PAX_FORMAT) as archive:
    for source,name in files:
        info=tarfile.TarInfo(name)
        info.size=source.stat().st_size
        info.mode=0o755; info.mtime=0; info.uid=0; info.gid=0
        with source.open('rb') as f: archive.addfile(info,f)
print('LINUX_ARM64_RELEASE_ARCHIVE: CREATED',output.stat().st_size)
PY

printf '===== COLLECT FIVE SIGNED-CHANNEL ARTIFACT INPUTS =====\n'
for row in \
  'win-x64:CryLo-Release-1.1.1-win-x64.zip' \
  'linux-x64:CryLo-Release-1.1.1-linux-x64.tar' \
  'mac-x64:CryLo-1.1.1-mac-x64-unsigned.pkg' \
  'mac-arm64:CryLo-1.1.1-mac-arm64-unsigned.pkg'; do
  target="${row%%:*}"
  name="${row#*:}"
  [ ! -e "$DIST/$name" ]
  install -m 0644 "$INPUT/$target/$name" "$DIST/$name"
done
[ -z "$(git -C "$SIGN" status --porcelain --untracked-files=all)" ]

echo '===== CREATE ANNOTATED RELEASE TAG AND MANIFEST ====='
git -C "$SIGN" tag -a "$TAG" "$FROZEN" \
  -m 'CryLo unified Testnet.31 five-platform release, Nexus 5546 canonical wCryLo test candidate'
node "$SIGN/scripts/release/create-release-manifest.js" \
  --network testnet --sequence 31 --release-tag "$TAG" \
  --artifact 'linux:arm64:electron/dist/CryLo-Release-1.1.1-linux-arm64.tar' \
  --artifact 'linux:x64:electron/dist/CryLo-Release-1.1.1-linux-x64.tar' \
  --artifact 'win:x64:electron/dist/CryLo-Release-1.1.1-win-x64.zip' \
  --artifact 'mac:x64:electron/dist/CryLo-1.1.1-mac-x64-unsigned.pkg' \
  --artifact 'mac:arm64:electron/dist/CryLo-1.1.1-mac-arm64-unsigned.pkg'
(cd "$DIST" && sha256sum -c SHA256SUMS)

printf '===== SIGN WITH EXISTING PI1 TESTNET RELEASE KEY =====\n'
printf 'Enter the LOCAL PATH to your EXISTING Testnet Ed25519 signing key: '
read -r KEY_PATH
[ -n "$KEY_PATH" ] && [ -r "$KEY_PATH" ]
node "$SIGN/scripts/release/sign-release-manifest.js" \
  --network testnet --key "$KEY_PATH"
unset KEY_PATH
node "$SIGN/scripts/release/verify-release-manifest.js" \
  --network testnet --minimum-sequence 31

printf '===== VERIFY EXACT FIVE PLATFORM RELEASE IDENTITY =====\n'
python3 - "$DIST/crylo-release-manifest.json" "$FROZEN" <<'PY'
import json,sys
m=json.load(open(sys.argv[1])); expected=sys.argv[2]
assert m['gitCommit']==expected
assert m['releaseTag']=='v1.1.1-testnet.31'
assert m['releaseSequence']==31
assert m['gitBranch']=='release/testnet31-signed-source-20261128'
assert len(m['artifacts'])==5
assert {(x['platform'],x['architecture']) for x in m['artifacts']}=={
 ('linux','x64'),('linux','arm64'),('win','x64'),('mac','x64'),('mac','arm64')}
print('FIVE_PLATFORM_RELEASE31_MANIFEST: PASS')
PY

printf '===== PUBLISH TRUSTED RELEASE 31 =====\n'
git -C "$SIGN" push origin "refs/tags/$TAG"
gh release create "$TAG" \
  "$DIST/CryLo-Release-1.1.1-linux-arm64.tar" \
  "$DIST/CryLo-Release-1.1.1-linux-x64.tar" \
  "$DIST/CryLo-Release-1.1.1-win-x64.zip" \
  "$DIST/CryLo-1.1.1-mac-x64-unsigned.pkg" \
  "$DIST/CryLo-1.1.1-mac-arm64-unsigned.pkg" \
  "$DIST/crylo-release-manifest.json" \
  "$DIST/crylo-release-manifest.json.sig" \
  "$DIST/SHA256SUMS" \
  --repo "$REPO" --prerelease --verify-tag \
  --title 'CryLo Testnet.31 — unified five-platform Electron and Nexus compatibility' \
  --notes 'Five-platform testnet release. Native HF21 source preserved from signed Testnet.28; Electron uses the canonical Nexus 5546 wCryLo and Private V3 ABI. Live bridge API remains disabled pending controlled pilot. macOS installers are unsigned/unnotarized. Public HF21 activation is not scheduled by this release.'

printf '===== VERIFY PUBLISHED TESTNET31 RELEASE =====\n'
gh release view "$TAG" --repo "$REPO" --json tagName,isDraft,isPrerelease,assets \
  | python3 -c '
import json,sys
x=json.load(sys.stdin)
expected={
 "CryLo-Release-1.1.1-linux-arm64.tar", "CryLo-Release-1.1.1-linux-x64.tar",
 "CryLo-Release-1.1.1-win-x64.zip", "CryLo-1.1.1-mac-x64-unsigned.pkg",
 "CryLo-1.1.1-mac-arm64-unsigned.pkg", "crylo-release-manifest.json",
 "crylo-release-manifest.json.sig", "SHA256SUMS"}
actual={a["name"] for a in x["assets"]}
assert x["tagName"]=="v1.1.1-testnet.31"
assert x["isDraft"] is False and x["isPrerelease"] is True
assert actual==expected,(actual,expected)
print("PUBLISHED_TESTNET31_8_ASSETS: VERIFIED")
'
echo 'TESTNET31_OFFICIAL_RELEASE: PUBLISHED'
echo 'PI1_CRYLO_UPDATE: NEXT (not run automatically)'
echo 'NEXUS_VM_AND_BLOCKCHAIN: UNCHANGED'