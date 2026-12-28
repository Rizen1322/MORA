#!/bin/bash
# Run on a fresh booted iPhone simulator after cap sync. Never replace installed app data.
set -euo pipefail
cd "$(dirname "$0")/../../.."
device=$1
if xcrun simctl get_app_container "$device" ru.mora.player data >/dev/null 2>&1; then
  echo "Touch checks require an empty simulator without MORA" >&2
  exit 1
fi
sh apps/mobile/scripts/build-rust-ios.sh iphonesimulator
work=${RUNNER_TEMP:-${TMPDIR:-/tmp}}
# Keep the Debug products for the subsequent cold-start check.
report() {
  local data
  data=$(xcrun simctl get_app_container "$device" ru.mora.player data 2>/dev/null) || return 0
  if [[ -f "$data/Documents/mora-touches.txt" ]]; then
    echo "Event, uptime ms, queue index, playing, media seconds, display callbacks, interval p95/max ms since prior event"
    cat "$data/Documents/mora-touches.txt"
  fi
  xcrun simctl uninstall "$device" ru.mora.player
}
trap report EXIT
xcodebuild test -project apps/mobile/ios/App/App.xcodeproj -scheme TouchTests \
  -configuration Debug -destination "id=$device" -derivedDataPath "$work/mora-ui" \
  -parallel-testing-enabled NO ONLY_ACTIVE_ARCH=YES IPHONEOS_DEPLOYMENT_TARGET=18.4 \
  > "$work/mora-touch-build.log" 2>&1 || {
    grep -E 'error:|failed|Assertion|Test Case' "$work/mora-touch-build.log" | tail -35 || true
    tail -55 "$work/mora-touch-build.log"
    exit 1
  }
grep -E 'Test Case|Executed .* tests?|TEST SUCCEEDED' "$work/mora-touch-build.log"

# A no-op open followed by a swipe on Home must not masquerade as dismissal.
data=$(xcrun simctl get_app_container "$device" ru.mora.player data)
python3 - "$data/Documents/mora-touches.txt" <<'PYTHON'
import sys
rows = [r.split() for r in open(sys.argv[1])]
events = [r[0] for r in rows]
assert events.count("miniOpen") == 3, events
assert events.count("dismissed") == 3, events
assert events.count("action") == 2, events  # the drag out must cancel
assert events.count("lyrics") == 3 and events.count("cover") == 3, events
assert any(r[0] == "dismissed" and r[2:4] == ["1", "1"] for r in rows)
first = events.index("opening")
end = events.index("dismissed")
touch = events.index("touch", first, end)
print("First reverse touch:", "during presentation" if "presented" in events[touch:end] else "no evidence of pre-completion input")
print("First reverse touch ms after willAppear:", float(rows[touch][1]) - float(rows[first][1]))
PYTHON
