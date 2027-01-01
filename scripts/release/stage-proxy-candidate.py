#!/usr/bin/env python3
"""Stage the four already-tested CryLoProxy artifacts; never compile or fetch code."""
import argparse
import hashlib
import pathlib
import shutil
import stat
import zipfile

ORIGINAL = "17231a3e9cd8901fc090c1bbc3822045a5ab9cd7"
MAC = "4ea5085b37a32ff435fbddd07ef6762d5512195b"
LINUX_COMPAT = "aec583b1a9a932389f9257d729b489cf2b611459"
PINS = {
    "linux-x64": (18302004773, "279f48ff6dbd74c05dde25550ec4ad25ae5bb99dc35395e10e7e59735eb590ae", LINUX_COMPAT, {
        "crylo-proxy-linux-x64": ("CryLo-proxy", "18cf7007ee2a3698b912c629c0a6e4354fc6615535e856224d29e3c2e8fd6ff2"),
    }, {"GLIBC.txt", "RUNTIME-LIBRARIES.txt"}),
    "linux-arm64": (18302082352, "de61d1c2ea664c033833a5ea2caaaff89d1af3b4dce4f2f03203dd448356f496", LINUX_COMPAT, {
        "crylo-proxy-linux-arm64": ("CryLo-proxy", "0ae85304f8fac557f29c00af20d9dc174d0735dc254125454a6f9f06d28e61f5"),
    }, {"GLIBC.txt", "RUNTIME-LIBRARIES.txt"}),
    "windows-x64": (18298926565, "95a421328d9e927f5fab034cd15b1c99aa2f2dbcbd0ddbeed844544e714bd342", ORIGINAL, {
        "crylo-proxy-windows-x64.exe": ("CryLo-proxy.exe", "7f543781b09993dcc28d0b08f4ffeff958c5e7b3a7b4b094bf9d0eaa851737f0"),
        "libcrypto-3-x64.dll": ("libcrypto-3-x64.dll", "5922aa63958e3165d7b98a1b993e43f56e43142e4749e54e8d293fd445da1bfb"),
        "libssl-3-x64.dll": ("libssl-3-x64.dll", "f9f31062479709049706463e47275256b8ab3996adf90fd9add5c3c08de790a9"),
        "uv.dll": ("uv.dll", "3dd34523d6594d73cf241bd3cdb3f970517cf34aa30850f6fde63761028aff5a"),
    }, set()),
    "mac-x64": (18299782380, "d66d657d5924f2a52f6a34cd43a16359a5e486140ec6252d5bb1e0ce523c1715", MAC, {
        "crylo-proxy-macos-x64": ("CryLo-proxy", "b8d88949541b58150a018aa2071a9159ad0e7c51739a932ea230ba02aa9e0d37"),
    }, {"RUNTIME-LIBRARIES.txt"}),
}

def stage(target, archive, dest, outer=False):
    _, digest, source, files, metadata = PINS[target]
    if archive.is_symlink() or not archive.is_file() or archive.stat().st_size > 100 * 1024 * 1024:
        raise ValueError("Invalid proxy candidate archive")
    if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
        raise ValueError("Proxy artifact ZIP SHA256 mismatch")
    if dest.exists() or dest.is_symlink():
        raise ValueError("Proxy output must not already exist")
    with zipfile.ZipFile(archive) as z:
        members = z.infolist()
        expected = set(files) | metadata | {"SOURCE-COMMIT.txt", "SHA256SUMS"}
        if len(members) != len(expected) or {i.filename for i in members} != expected:
            raise ValueError("Unexpected or duplicate proxy candidate ZIP entries")
        for item in members:
            if item.is_dir() or item.file_size > 100 * 1024 * 1024 or stat.S_ISLNK(item.external_attr >> 16):
                raise ValueError("Invalid proxy candidate ZIP member")
        if z.read("SOURCE-COMMIT.txt").decode("ascii").strip() != source:
            raise ValueError("Proxy source identity mismatch")
        data = {}
        for original, (name, sha) in files.items():
            payload = z.read(original)
            if hashlib.sha256(payload).hexdigest() != sha:
                raise ValueError("Proxy native payload SHA256 mismatch: " + original)
            if outer and target == "windows-x64" and name.endswith(".dll"):
                name = "CryLo-proxy-" + name
            data[name] = payload
        dest.mkdir(parents=True)
        try:
            for name, payload in data.items():
                file = dest / name
                with file.open("xb") as out:
                    out.write(payload)
                file.chmod(0o755 if not name.endswith(".dll") else 0o644)
        except BaseException:
            shutil.rmtree(dest)
            raise
    print("VERIFIED EXISTING PROXY CANDIDATE:", target, source)

def main():
    p = argparse.ArgumentParser()
    p.add_argument("target", choices=PINS)
    p.add_argument("archive", type=pathlib.Path)
    p.add_argument("output", type=pathlib.Path)
    p.add_argument("--outer", action="store_true", help="Use flattened signed desktop bundle names")
    args = p.parse_args()
    stage(args.target, args.archive, args.output, args.outer)

if __name__ == "__main__":
    main()
