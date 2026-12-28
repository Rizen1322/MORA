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
sh apps/mobile/scripts/build-rust-ios.sh iphonesimulator
# Retain DEBUG probes but optimize the real audio path as on device.
# At -Onone the simulator rendered only ~0.25 media seconds per second.
# The independent startup check still builds the standard Debug app.
echo "[touch] Starting Xcode simulator build $(date -u)"
report() {
  local data
  data=$(xcrun simctl get_app_container "$device" ru.mora.player data 2>/dev/null) || return 0
  if [[ -f "$data/Documents/mora-touches-phases.txt" ]]; then cat "$data/Documents/mora-touches-phases.txt"; fi
  if [[ -f "$data/Documents/mora-touches-idle.txt" ]]; then cat "$data/Documents/mora-touches-idle.txt"; fi
  if [[ -f "$data/Documents/mora-touches.txt" ]]; then
    echo "Event, uptime ms, queue index, playing, media seconds, display callbacks, interval p95/max ms since prior event, event timestamp ms"
    cat "$data/Documents/mora-touches.txt"
  fi
  xcrun simctl uninstall "$device" ru.mora.player
}
trap report EXIT
xcodebuild test -project apps/mobile/ios/App/App.xcodeproj -scheme TouchTests \
  -configuration Debug -destination "id=$device" -derivedDataPath "$work/mora-ui" \
  -parallel-testing-enabled NO ONLY_ACTIVE_ARCH=YES IPHONEOS_DEPLOYMENT_TARGET=18.4 SWIFT_OPTIMIZATION_LEVEL=-O SWIFT_COMPILATION_MODE=wholemodule \
  -test-timeouts-enabled YES -default-test-execution-time-allowance 600 \
  2>&1 | tee "$work/mora-touch-build.log" | awk '
    /^(SwiftEmitModule|SwiftDriver |Ld |CodeSign |Test session results)/ {
      print "[touch-build]", substr($0, 1, 125); fflush()
    }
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
python3 -u - "$data/Documents/mora-touches.txt" "$data/Documents/mora-touches-idle.txt" "$data/Documents/mora-touches-phases.txt" <<'PYTHON'
import sys
phase = [r.split() for r in open(sys.argv[3])]
marks = [r[0] for r in phase]
print("Held transition control, never counted as natural-speed input", marks)
i = -1
for mark in ("miniOpen","opening","phaseOpeningHeld","touch","panBegan","panEnded","closeStart",
             "phaseClosingHeld","touch","reopenDown","release","reopenAction","miniOpen","reverse","presented","dismissed","sheetCleared"):
    i = marks.index(mark,i+1)
assert marks.count("opening")==marks.count("dismissed")==marks.count("sheetCleared")==1
assert marks.index("reverse") < marks.index("presented") < marks.index("dismissed")
assert all(r[2:4]==["0","1"] for r in phase[marks.index("miniOpen"):]), "Interrupted playback"
for target in ("phaseOpeningHeld","phaseClosingHeld"):
    a=marks.index(target)
    b=marks.index("touch",a)
    c=marks.index("panBegan" if target=="phaseOpeningHeld" else "reverse",b)
    print(target,"delivery ms",round(float(phase[b][1])-float(phase[b][8]),2),
          "touch to response ms",round(float(phase[c][1])-float(phase[b][1]),2))
idle = [r.split()[0] for r in open(sys.argv[2])]
def one_reselect(names, cursor, layout):
    tap = names.index("homeRetap", cursor)
    top = names.index("homeTop", tap)
    assert names[tap:top].count("homeRetap") == 1 and "touch" not in names[tap:top], layout
    return tap, top

cursor = 0
for _ in range(2):
    _, top = one_reselect(idle, cursor, "idle")
    cursor = top + 1
assert "homeTop" in idle[idle.index("homeRetap", cursor):], "missing rapid idle return"
assert "tidePixelsOK" in idle and "tidePixelsError" not in idle, idle
assert "tideMoved" in idle, "Home never painted two different nonempty frames"
assert idle.count("homeTop") >= 3 and idle.count("homeRetap") >= 3, idle
assert "discoveryLoad" not in idle[idle.index("homeRetap"):], idle
rows = [r.split() for r in open(sys.argv[1])]
events = [r[0] for r in rows]
assert "localAdvanced" in events and not any(e.startswith("setupFailed") for e in events), events
assert events.count("miniOpen") == 3, events
assert events.count("closeStart") == 3 and "closeCancelled" in events, events
assert events.count("dismissed") + events.count("reverse") == 3, events
assert events.count("dismissed") == events.count("sheetCleared"), events
assert "tideMoved" in events[events.index("sheetCleared"):], "No animated frame pair after closing"
assert events.count("action") == 2, events  # the drag out must cancel
assert events.count("lyrics") == 3 and events.count("cover") == 3, events
assert events.count("coverNext") == 1, "Missing or duplicate cover swipe"
swipe = events.index("coverNext")
changed = events.index("transportEntryChanged", swipe)
assert rows[swipe][2:4] == ["0", "1"] and rows[changed][3] == "1", "Unexpected playback during skip"
print("Cover swipe action to player entry change ms", round(float(rows[changed][1])-float(rows[swipe][1]),1))
assert any(r[0] == "dismissed" and r[2:4] == ["1", "1"] for r in rows)
home = events.index("homeRetap")
assert events[home:].count("homeTop") >= 5, events
cursor = home
for layout in ("compact", "regular", "compact", "regular"):
    attempt, top = one_reselect(events, cursor, layout)
    print("Single Home", layout, "to first feed marker ms", round(float(rows[top][1])-float(rows[attempt][1]),1))
    cursor = top + 1
assert "homeTop" in events[events.index("homeRetap", cursor):], "missing rapid playing return"
assert "discoveryLoad" not in events[home:], events
assert all(r[2:4] == ["1", "1"] for r in rows[home:]), "Home changed the track or stopped playback"
assert float(rows[-1][4]) + 0.2 >= float(rows[home][4]), "Home reset playback progress"
# Classify by delivered input, not by how fast the test requested it.
def stamp(i):
    return float(rows[i][1])
first = events.index("opening")
end = events.index("dismissed")
touch = events.index("touch", first, end)
assert "panBegan" in events[touch:end] and "closeStart" in events[touch:end]
print("First reverse touch:", "before presentation completion" if "presented" in events[touch:end] else "pre-completion input not established")
print("First reverse touch ms after willAppear:", round(stamp(touch)-stamp(first), 1))
for i,event in enumerate(events):
    if event not in ("miniOpen","action","closeStart","homeRetap"): continue
    start = max(k for k in range(i) if events[k]=="touch")
    lag = stamp(start) - float(rows[start][8])
    print(event, "delivery and touch-to-action ms",round(lag,1),round(stamp(i)-stamp(start),1))
    if event=="miniOpen":
        k = next(j for j in range(i+1,len(rows)) if events[j] in ("reverse","firstFrame"))
        print("open action to", events[k], round(stamp(k)-stamp(i),1), "ms")
        if events[k]=="reverse":
            assert events.index("closeStart") < start and "dismissed" not in events[start:k]
            print("Reopen reached the live closing transition")
    if event=="homeRetap":
        following = next((k for k in range(i+1,len(rows)) if events[k]=="homeTop"),None)
        if following is not None: print("Home top after",round(stamp(following)-stamp(i),1),"ms")
if "reverse" not in events: print("Reopen after dismissal only; no early reopen claim")
samples = [r[0].split("-", 6)[1:] for r in rows if r[0].startswith("emphasis-")]
print("Lyric pipeline", [e for e in events if e.startswith(("lyric","emphasis-","cueMs"))][:40])
assert any(any(0<int(f)<1000 for f in s[2:5]) for s in samples), "No intermediate whole-word opacity reached the compositor"
assert any("-mask" in e and int(e.rsplit("-mask",1)[1])>0 for e in events if e.startswith("lyric-")), "Empty text stencil"
assert any(r[0].endswith("-wholeLine") and r[2] == "1" for r in rows[changed:]), "Missing line-only cue after skip"
assert not any(r[0].startswith("emphasis-") and r[2] == "1" for r in rows[changed:]), "Estimated word animation after skip"
assert not any(e.endswith("-movingEdge") for e in events), "Word extent changed during emphasis"
levels = {}
for line,ms,a,b,c,y in samples:
    for word,amount in enumerate((a,b,c)):
        if 0<int(amount)<1000:
            levels.setdefault((line,word),set()).add(int(amount))
assert any(len(amounts)>=3 for amounts in levels.values()), "Word brightness stayed static"
print("Word presentation samples",len(samples),"distinct intermediate opacity levels in one word",max(map(len,levels.values())))
PYTHON
