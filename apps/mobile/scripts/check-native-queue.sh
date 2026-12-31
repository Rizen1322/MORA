#!/usr/bin/env bash
# Swift controller and renderer with fake providers. Five extra cases use HTTP on loopback.
# Optional argument: full commit SHA for the 30 common baseline scenarios.
set -eu
cd "$(dirname "$0")/../../.."
dir=$(mktemp -d "${TMPDIR:-/tmp}/mora-queue.XXXXXXXX")
trap 'rm -rf "$dir"' EXIT
ulimit -c 0
export TMPDIR="$dir"
app=apps/mobile/ios/App/App
sources=()
flags=(-D MORA_LOOPBACK)
scenarios=(core downloads restore stale pause pause-manifest pause-own empty edge boundary drop offline-only
           wifi-next wifi-empty wifi-prepared wifi-burst wifi-concurrent stale-refill wrong-row
           prepare-loss no-next station-failure artist stale-host tap-liked tap-downloads tap-pinned tap-missing tap-corrupt tap-remote)
if [[ $# -gt 0 ]]; then
    [[ "$1" =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full baseline commit SHA" >&2; exit 2; }
    flags=(-D MORA_BASELINE)
else
    sources+=("$app/NativeWaveState.swift")
    scenarios+=(retune retune-paused retune-pause retune-own retune-late retune-failed retune-newer retune-offline retune-online)
    scenarios+=(cancelled-job stale-job path-loss prepare-timeout prepare-progress empty-window previous)
    scenarios+=(starved starved-ready starved-path starved-paused starved-resumed interrupted-stream stuck-boundary)
    scenarios+=(moving-refill prime-wave retune-old-job starved-replay)
    scenarios+=(dislike missing-first filtered-recovery)
    scenarios+=(mixed-prepared mixed-retry mixed-lost mixed-failure selection-owner stale-skip)
    scenarios+=(feedback-clock feedback-long feedback-replay feedback-promote feedback-idle feedback-next feedback-publish feedback-natural bulk-feedback account-relink account-disconnect account-pending account-unrelated station-overlap history-failure history-insert)
    scenarios+=(catalog-download catalog-pause catalog-newer catalog-link catalog-tail catalog-tail-linked catalog-order catalog-radio catalog-cancel catalog-retune)
    scenarios+=(artist-auth artist-rate artist-service artist-empty artist-network artist-prepare artist-success artist-interrupt artist-lookup-401 artist-lookup-429 artist-lookup-empty artist-superseded)
    scenarios+=(track-source track-offline track-malformed track-foreign-session artist-legacy)
    scenarios+=(smart-replace smart-failed smart-empty smart-update smart-joined smart-offline smart-rehit)
    scenarios+=(bound-foreign bound-old bound-unavailable bound-current bound-manifest bound-direct bound-changed bound-wave bound-orphan bound-same)
    scenarios+=(local-search local-album local-orphan local-remote local-expired local-binding local-index local-mismatch local-retune local-damaged local-pinned)
    scenarios+=(seek-target seek-alias seek-stale seek-advanced seek-restored seek-restored-stale seek-rejected seek-invalid)
    scenarios+=(api-auth api-denied api-limited api-service api-empty api-refill api-refill-auth)
    scenarios+=(empty-restore large-save large-shuffle)
    scenarios+=(selection-rollback selection-remove selection-dislike selection-move selection-append)
    scenarios+=(skip-cold skip-pause skip-reverse skip-replace skip-liked)
fi
for name in ShellState DSPRenderer MixTimeline MediaHTTP DownloadQueue DownloadsState ProbeWave QueueController; do
    file="$app/Native$name.swift"
    if [[ $# -gt 0 ]]; then
        git show "$1:$file" > "$dir/original"
        file="$dir/Native$name.swift"
        if [[ "$name" == MediaHTTP && $(uname) == Linux ]]; then
            # The unmodified baseline used Darwin Foundation. Only adapt that import and flag.
            { echo 'import FoundationNetworking'; sed '/config.waitsForConnectivity = true/d' "$dir/original"; } > "$file"
        else
            mv "$dir/original" "$file"
        fi
    fi
    sources+=("$file")
done
swiftc "${flags[@]}" "${sources[@]}" apps/mobile/test/native-queue/main.swift -o "$dir/check"
status=0
for scenario in "${scenarios[@]}"; do
    samples=1
    case "$scenario" in tap-liked|tap-downloads|tap-pinned) samples=${TAP_SAMPLES:-1} ;; esac
    [[ "$samples" =~ ^[1-9][0-9]?$ ]] || { echo "Expected 1–99 samples" >&2; exit 2; }
    for ((i=1; i<=samples; i++)); do
        export HOME="$dir/$scenario-$i"
        export XDG_CONFIG_HOME="$HOME/.config"
        mkdir -p "$XDG_CONFIG_HOME"
        if "$dir/check" "$scenario"; then echo "PASS $scenario"; else echo "FAIL $scenario"; status=1; fi
    done
done
if [[ $# -eq 0 ]]; then node apps/mobile/test/native-queue/loopback.mjs "$dir/check"; fi
exit "$status"
