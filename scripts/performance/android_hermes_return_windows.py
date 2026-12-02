"""Join a Hermes Back profile to the same capture's input and displayed app frame."""
import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path

from android_fluidity import optional_int, query


def pair_window(measurement, frames):
    key = measurement["keyDownUptimeMs"] * 1_000_000
    low, high = measurement["bootMinusMonotonicNs"]
    first = frames[0]
    back = optional_int(first["back_ns"])
    if int(first["inputs"]) != 1 or back is None:
        return {"known": False, "reason": "Missing or ambiguous Back-UP"}
    up = measurement["keyUpUptimeMs"] * 1_000_000
    injection_end = key + round(measurement["injectionCompletedMs"] * 1_000_000)
    if not up + low <= back <= injection_end + high + 1_000_000:
        return {"known": False, "reason": "Back-UP lies outside this instrumentation injection"}
    if int(first["trace_end"]) < back + 1_100_000_000:
        return {"known": False, "reason": "Frame window truncated"}
    app = [f for f in frames if optional_int(f["token"]) is not None]
    if len({f["token"] for f in app}) != len(app):
        return {"known": False, "reason": "Ambiguous MainActivity surface token"}
    complete = [f for f in app if (optional_int(f["app_duration"]) or 0) > 0]
    displayed = [f for f in complete if "Dropped" not in f["app_type"] and "Dropped" not in str(f["display_type"])]
    if not displayed or any(optional_int(f["display_matches"]) != 1 for f in displayed):
        return {"known": False, "reason": "Missing or ambiguous SurfaceFlinger presentation"}
    shown = min(int(f["shown"]) for f in displayed)
    if any(int(f["app_start"]) < shown for f in app if f not in complete):
        return {"known": False, "reason": "Unfinished app frame precedes first known presentation"}
    eligible, uncertain = [], 0
    for sample in measurement["samples"]:
        t = key + round(sample["afterBackMs"] * 1_000_000)
        if back <= t + low and t + high < shown:
            eligible.append(sample)
        elif t + high >= back and t + low < shown:
            uncertain += 1
    return {"known": True, "backUpBootNs": back, "firstAppPresentBootNs": shown,
            "presentMs": round((shown - back) / 1e6, 3), "boundaryUncertainSamples": uncertain,
            "samples": eligible, "mappedSamples": sum(bool(s["stack"]) for s in eligible)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("report", "trace", "processor", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    data = json.loads(args.report.read_text(encoding="utf-8"))
    if hashlib.sha256(args.trace.read_bytes()).hexdigest() != data.get("pairedTraceSha256"):
        raise ValueError("Perfetto trace is not the file collected with this Hermes capture")
    measurements = data["results"]
    markers = ",".join(f"({int(r['round'])},{int(r['keyDownBootNsBounds'][0])},{int(r['pid'])})"
                       for r in measurements)
    sql = Path(__file__).with_name("android_return_frames.sql").read_text(encoding="utf-8")
    grouped = defaultdict(list)
    for row in query(args.processor, args.trace, sql.format(markers=markers)):
        grouped[int(row["round"])].append(row)
    errors = query(args.processor, args.trace, "SELECT name,value FROM stats WHERE severity='data_loss' AND value>0")
    results = []
    for row in measurements:
        batch = grouped[row["round"]]
        result = pair_window(row, batch) if batch and not errors else {"known": False, "reason": "Missing or lost trace data"}
        results.append({"round": row["round"], "pid": row["pid"], **result})
    with args.out.open("x", encoding="utf-8") as output:
        json.dump({"targetSha256": data["preflight"]["target"], "rounds": results, "dataLoss": errors}, output, indent=2)
    print(json.dumps([{k: v for k, v in r.items() if k != "samples"} for r in results]))


if __name__ == "__main__":
    main()
