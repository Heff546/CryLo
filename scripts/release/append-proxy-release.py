#!/usr/bin/env python3
"""Add a pinned proxy payload to an already provenance-verified unsigned bundle.

Run on the release preparation host before creation/signing of the release
manifest. Never alters the original desktop archive or signs/publishes it.
"""
import argparse
import io
import pathlib
import shutil
import tarfile
import tempfile
import zipfile
from importlib.machinery import SourceFileLoader
from importlib.util import spec_from_loader, module_from_spec

loader = SourceFileLoader("stage_proxy", str(pathlib.Path(__file__).with_name("stage-proxy-candidate.py")))
spec = spec_from_loader(loader.name, loader)
stage_proxy = module_from_spec(spec)
loader.exec_module(stage_proxy)

def append(target, base, archive, output):
    if not base.is_file() or base.is_symlink() or output.exists() or output.is_symlink():
        raise ValueError("Require an existing verified base and absent output")
    with tempfile.TemporaryDirectory() as temp:
        directory = pathlib.Path(temp) / "proxy"
        stage_proxy.stage(target, archive, directory, outer=True)
        additions = {p.name: p for p in directory.iterdir()}
        try:
            if target == "windows-x64":
                with zipfile.ZipFile(base) as original:
                    names = original.namelist()
                    if (len({n.lower() for n in names}) != len(names) or
                        any(pathlib.PurePosixPath(n).name != n or "\\" in n or ":" in n or n in (".", "..") for n in names) or
                        {n.lower() for n in names} & {n.lower() for n in additions}):
                        raise ValueError("Unexpected, duplicate, or colliding Windows base members")
                    required = {"CryLo-daemon.exe", "CryLo-wallet.exe", "CryLo-wallet-rpc.exe", "WINDOWS-BUILD-RUNTIME-MANIFEST.json", "BINARY-MANIFEST.txt"}
                    if not required.issubset(names):
                        raise ValueError("Incomplete verified Windows base")
                with output.open("xb") as dest, base.open("rb") as src:
                    shutil.copyfileobj(src, dest)
                with zipfile.ZipFile(output, "a", compression=zipfile.ZIP_DEFLATED) as z:
                    for name, file in sorted(additions.items()):
                        info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
                        info.compress_type = zipfile.ZIP_DEFLATED
                        z.writestr(info, file.read_bytes())
            else:
                with tarfile.open(base, "r:") as original:
                    members = original.getmembers()
                    names = [m.name for m in members]
                    if (len(names) != len(set(names)) or
                        any(not m.isfile() or pathlib.PurePosixPath(m.name).name != m.name or "\\" in m.name or m.name in (".", "..") for m in members) or
                        set(names) & set(additions)):
                        raise ValueError("Unexpected, duplicate, or colliding Linux base members")
                    required = {"CryLo-daemon", "CryLo-wallet", "CryLo-wallet-rpc"}
                    if not required.issubset(names) or len(members) != 4 or not any(n.endswith(".AppImage") for n in names):
                        raise ValueError("Incomplete verified Linux base")
                    with tarfile.open(output, "x:", format=tarfile.USTAR_FORMAT) as out:
                        for member in members:
                            with original.extractfile(member) as data:
                                out.addfile(member, data)
                        for name, file in sorted(additions.items()):
                            data = file.read_bytes()
                            info = tarfile.TarInfo(name)
                            info.size = len(data)
                            info.mode = 0o755
                            out.addfile(info, io.BytesIO(data))
        except BaseException:
            if output.exists():
                output.unlink()
            raise
    print("UNSIGNED DESKTOP BUNDLE WITH PINNED PROXY:", output)

if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("target", choices=["linux-x64", "linux-arm64", "windows-x64"])
    p.add_argument("verified_base", type=pathlib.Path)
    p.add_argument("proxy_archive", type=pathlib.Path)
    p.add_argument("output", type=pathlib.Path)
    a = p.parse_args()
    append(a.target, a.verified_base, a.proxy_archive, a.output)
