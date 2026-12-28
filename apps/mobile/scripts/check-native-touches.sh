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
