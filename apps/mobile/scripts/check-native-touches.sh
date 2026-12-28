#!/bin/bash
# Run on a fresh booted iPhone simulator after cap sync. Never replace installed app data.
set -euo pipefail
cd "$(dirname "$0")/../../.."
device=$1
if xcrun simctl get_app_container "$device" ru.mora.player data >/dev/null 2>&1; then
  echo "Touch checks require an empty simulator without MORA" >&2
  exit 1
fi
work=${RUNNER_TEMP:-${TMPDIR:-/tmp}}
args=(-project apps/mobile/ios/App/App.xcodeproj -scheme TouchTests
      -configuration Debug -destination "id=$device" -derivedDataPath "$work/mora-ui"
      -parallel-testing-enabled NO ONLY_ACTIVE_ARCH=YES IPHONEOS_DEPLOYMENT_TARGET=18.4)
if [[ ${2:-} != --run ]]; then
  sh apps/mobile/scripts/build-rust-ios.sh iphonesimulator
  xcodebuild build-for-testing "${args[@]}" > "$work/mora-touch-compile.log" 2>&1 || {
    grep -E 'error:|failed|Assertion' "$work/mora-touch-compile.log" | tail -35 || true
    tail -25 "$work/mora-touch-compile.log"
    exit 1
  }
  if [[ ${2:-} == --compile ]]; then exit 0; fi
fi
# Keep the Debug products for the subsequent cold-start check.
report() {
  local data
  data=$(xcrun simctl get_app_container "$device" ru.mora.player data 2>/dev/null) || return 0
  if [[ -f "$data/Documents/mora-touches-idle.txt" ]]; then cat "$data/Documents/mora-touches-idle.txt"; fi
  if [[ -f "$data/Documents/mora-touches.txt" ]]; then
    echo "Event, uptime ms, queue index, playing, media seconds, display callbacks, interval p95/max ms since prior event"
    cat "$data/Documents/mora-touches.txt"
  fi
  xcrun simctl uninstall "$device" ru.mora.player
}
trap report EXIT
xcodebuild test-without-building "${args[@]}" \
  -test-timeouts-enabled YES -default-test-execution-time-allowance 600 \
  2>&1 | tee "$work/mora-touch-build.log" | awk '
    /Test Case|Test Suite|^ +t =|error:|TEST (FAILED|SUCCEEDED)|Build target|Testing started/ {
      print substr($0, 1, 400); fflush()
    }' || {
    grep -E 'error:|failed|Assertion|Test Case' "$work/mora-touch-build.log" | tail -35 || true
    tail -55 "$work/mora-touch-build.log"
    exit 1
  }
grep -E 'Test Case|Executed .* tests?|TEST SUCCEEDED' "$work/mora-touch-build.log"

# A no-op open followed by a swipe on Home must not masquerade as dismissal.
data=$(xcrun simctl get_app_container "$device" ru.mora.player data)
python3 - "$data/Documents/mora-touches.txt" "$data/Documents/mora-touches-idle.txt" <<'PYTHON'
import sys
idle = [r.split()[0] for r in open(sys.argv[2])]
assert idle.count("homeTop") >= 2 and idle.count("homeRetap") >= 2, idle
assert "discoveryLoad" not in idle[idle.index("homeRetap"):], idle
rows = [r.split() for r in open(sys.argv[1])]
events = [r[0] for r in rows]
assert events.count("miniOpen") == 3, events
assert events.count("dismissed") == 3, events
assert events.count("action") == 2, events  # the drag out must cancel
assert events.count("lyrics") == 3 and events.count("cover") == 3, events
assert any(r[0] == "dismissed" and r[2:4] == ["1", "1"] for r in rows)
home = events.index("homeRetap")
assert events[home:].count("homeTop") >= 4, events
assert "discoveryLoad" not in events[home:], events
assert all(r[2:4] == ["1", "1"] for r in rows[home:]), "Home changed the track or stopped playback"
assert float(rows[-1][4]) + 0.2 >= float(rows[home][4]), "Home reset playback progress"
first = events.index("opening")
end = events.index("dismissed")
touch = events.index("touch", first, end)
print("First reverse touch:", "during presentation" if "presented" in events[touch:end] else "no evidence of pre-completion input")
print("First reverse touch ms after willAppear:", float(rows[touch][1]) - float(rows[first][1]))
PYTHON
