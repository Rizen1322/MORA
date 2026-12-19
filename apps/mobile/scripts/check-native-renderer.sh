#!/usr/bin/env bash
# File-backed renderer regressions and targeted 128-frame allocation counter.
# An optional baseline commit compares the same PCM with the old renderer.
set -eu
cd "$(dirname "$0")/../../.."
dir=$(mktemp -d "${TMPDIR:-/tmp}/mora-render.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
export TMPDIR="$dir"
sourceFile=apps/mobile/ios/App/App/NativeDSPRenderer.swift
test=apps/mobile/test/native-renderer

measure_buffers() {
    local phase="$1" source="$2"
    mkdir -p "$dir/$phase"
    node - "$source" "$dir/$phase/NativeDSPRenderer.swift" <<'JS'
const {readFileSync, writeFileSync} = require('node:fs');
const input = readFileSync(process.argv[2], 'utf8');
const alloc = 'p = .allocate(capacity: max(1, count))';
if (input.split(alloc).length !== 2) throw Error('Review the buffer allocation probe');
writeFileSync(process.argv[3], 'var allocations128 = 0\n' +
  input.replace(alloc, 'if count == 128 { allocations128 += 1 }\n        ' + alloc));
JS
    swiftc -O "$dir/$phase/NativeDSPRenderer.swift" "$test/allocations/main.swift" -o "$dir/$phase/probe"
    echo "$phase"
    shift 2
    TMPDIR="$dir/$phase" "$dir/$phase/probe" "$@"
}

swiftc -O "$sourceFile" "$test/main.swift" -o "$dir/check"
"$dir/check"
measure_buffers current "$sourceFile" --expect-reuse
if [[ $# -gt 0 ]]; then
    [[ "$1" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full baseline commit SHA" >&2; exit 2; }
    git show "$1:$sourceFile" > "$dir/original.swift"
    measure_buffers baseline "$dir/original.swift"
    cmp "$dir/current/allocation-pcm.bin" "$dir/baseline/allocation-pcm.bin"
    echo 'PCM identical'
fi
