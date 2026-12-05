#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 1 ]]; then echo "Usage: $0 /absolute/path/to/disposable/build/bin" >&2; exit 2; fi
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BIN="$(realpath -- "$1")"
PARENT="$(readlink /proc/self/ns/net)"
# Failure to create a new namespace is fatal; never fall back to host network.
exec unshare --user --map-root-user --net -- python3 "$ROOT/native_custody_regtest.py" --bin-dir "$BIN" --parent-netns "$PARENT"
