"""Compare synthetic DSP fixtures on the same host. Includes fixture construction and JSON."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[3]
RENDERER = "apps/mobile/ios/App/App/NativeDSPRenderer.swift"
FIXTURE = ROOT / "apps/mobile/test/native-dsp/main.swift"


def run_once(binary, output):
    start = time.monotonic()
    child = subprocess.Popen([binary, output], stdout=subprocess.DEVNULL)
    _, status, usage = os.wait4(child.pid, 0)
    child.returncode = os.waitstatus_to_exitcode(status)
    if child.returncode:
        raise subprocess.CalledProcessError(child.returncode, child.args)
    return {
        "wall_s": time.monotonic() - start,
        "cpu_s": usage.ru_utime + usage.ru_stime,
        "max_rss_kib": usage.ru_maxrss / (1024 if os.uname().sysname == "Darwin" else 1),
    }


def compare(folder, baseline):
    old = folder / "NativeDSPRenderer.swift"
    old.write_bytes(subprocess.check_output(["git", "show", f"{baseline}:{RENDERER}"], cwd=ROOT))
    builds = {"before": old, "after": ROOT / RENDERER}
    for phase, source in builds.items():
        subprocess.run(["swiftc", "-O", source, FIXTURE, "-o", folder / phase], check=True)

    results = {phase: [] for phase in builds}
    for n in range(8):
        for phase in (builds if n % 2 == 0 else reversed(builds)):
            sample = run_once(folder / phase, folder / f"{phase}.json")
            if n:
                results[phase].append(sample)

    for phase, rows in results.items():
        medians = {k: round(statistics.median(r[k] for r in rows), 5) for k in rows[0]}
        cpu = [round(r["cpu_s"], 5) for r in rows]
        pcm = (folder / f"{phase}.json").read_bytes()
        print(phase, json.dumps(medians), "cpu_range_s", min(cpu), max(cpu), "sha256", hashlib.sha256(pcm).hexdigest())
    if (folder / "before.json").read_bytes() != (folder / "after.json").read_bytes():
        raise SystemExit("The fixture output changed. Review the PCM, timing and event differences.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", help="Full baseline commit SHA")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-f0-9]{40}", args.baseline):
        parser.error("Expected a full baseline commit SHA")
    with tempfile.TemporaryDirectory(prefix="mora-dsp-") as directory:
        compare(Path(directory), args.baseline)
