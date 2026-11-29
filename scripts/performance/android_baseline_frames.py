"""Join Macrobenchmark's taps, gfxinfo and actual SurfaceFlinger presentation."""

import argparse
import csv
import io
import json
from pathlib import Path
from statistics import median

from android_fluidity import analyze_returns, integer, measured_cadence, optional_int, percentile, query


def hardware_vsync(processor, trace, up, period, *, last_present):
    # The Composer can stop publishing hardware pulses between resyncs. For a
    # sparse transition, bracket the actual presentation and check live dispatch.
    rows = query(processor, trace, f"""
        SELECT c.ts,c.value,t.name,t.id AS track FROM counter c JOIN process_counter_track t ON t.id=c.track_id
        JOIN process p USING(upid)
        WHERE (t.name='VsyncPeriod' AND p.name GLOB '/vendor/bin/hw/*display.composer*'
               AND c.ts BETWEEN {up}-10000000000 AND {last_present}+10000000000)
           OR (t.name='VSYNC-app' AND p.name GLOB '*surfaceflinger'
               AND c.ts BETWEEN {up}-100000000 AND {last_present}+100000000)
        ORDER BY c.ts
    """)
    tolerance = min(500_000, .045 * period)
    hw = [row for row in rows if row["name"] == "VsyncPeriod"]
    app = [row for row in rows if row["name"] == "VSYNC-app"]

    def intervals(samples):
        timestamps = sorted({int(row["ts"]) for row in samples})
        return [b - a for a, b in zip(timestamps, timestamps[1:])]

    def nominal_pulses(samples):
        return sum(abs(delta - period) <= tolerance for delta in intervals(samples))

    direct = nominal_pulses([row for row in hw if up <= int(row["ts"]) <= max(last_present, up + 1_100_000_000)])
    before = nominal_pulses([row for row in hw if int(row["ts"]) < up])
    after = nominal_pulses([row for row in hw if int(row["ts"]) > last_present])
    dispatch = intervals(app)
    dispatch_nominal = sum(abs(delta - period) <= 1_000_000 for delta in dispatch)
    hardware_matches = len({row["track"] for row in hw}) == 1 and all(
        abs(float(row["value"]) - period) <= tolerance for row in hw)
    live_dispatch = (len({row["track"] for row in app}) == 1 and dispatch_nominal >= 8
                     and dispatch_nominal >= .8 * len(dispatch)
                     and int(app[0]["ts"]) < up and int(app[-1]["ts"]) > last_present
                     and max(dispatch) <= 2.5 * period)
    return {"pulses": len(hw), "nominalSinglePeriods": direct, "beforeInputPeriods": before,
            "afterPresentationPeriods": after, "dispatchPeriods": len(dispatch),
            "nominalDispatchPeriods": dispatch_nominal,
            "fixedPeriodVerified": hardware_matches and (direct >= 3 or (before >= 3 and after >= 3 and live_dispatch))}


def transition_frames(processor, trace, action, hz):
    marker, pid = integer(action["markerNs"]), integer(action["pid"])
    clock = query(processor, trace, "SELECT int_value FROM metadata WHERE name='trace_time_clock_id'")
    errors = query(processor, trace, "SELECT name,value FROM stats WHERE value>0 AND severity IN ('data_loss','error')")
    # The OEM power rail packet is independent of input and FrameTimeline coverage.
    if [row["int_value"] for row in clock] != ["6"] or any(row["name"] != "power_rail_empty_packet" for row in errors):
        return {"invalid": "Trace clock or data loss", "traceErrors": errors}
    rows = query(processor, trace, f"""
        WITH tap AS (
          SELECT min(ts) AS up, count(*) AS taps FROM slice
          WHERE ts BETWEEN {marker} AND {marker}+250000000
            AND (name GLOB 'publishMotionEvent(inputChannel=*com.wz.reader.MainActivity (server), action=UP)*'
              OR name GLOB 'publishMotionEvent(inputChannel=*com.wz.reader/com.wz.reader.MainActivity, action=UP[),]*')
        ), display AS (
          SELECT display_frame_token, min(a.ts+a.dur) AS presented
          FROM actual_frame_timeline_slice a JOIN process p USING(upid)
          WHERE p.name GLOB '*surfaceflinger' AND surface_frame_token IS NULL AND a.dur>0
          GROUP BY display_frame_token HAVING count(*)=1
        )
        SELECT tap.*, a.surface_frame_token AS token, a.present_type, display.presented
        FROM tap LEFT JOIN actual_frame_timeline_slice a
          ON a.upid IN (SELECT upid FROM process WHERE pid={pid} AND name='com.wz.reader')
          AND a.layer_name GLOB '*MainActivity*' AND a.ts BETWEEN tap.up AND tap.up+3000000000
        LEFT JOIN display USING(display_frame_token) ORDER BY display.presented
    """)
    if len(rows) == 0 or rows[0]["taps"] != "1":
        return {"invalid": "Expected one app-delivered tap UP"}
    up = int(rows[0]["up"])
    period = 1e9 / hz
    delivered = {row["token"]: int(row["presented"]) for row in rows
                 if optional_int(row["presented"]) is not None and "Dropped" not in row["present_type"]}
    cadence = measured_cadence(processor, trace, [(0, up, pid)], period)[0]
    verified = all(value["fixedPeriodVerified"] for value in cadence.values())
    if not verified and "direction" in action and delivered and not any(
            value["shortOffGridPeriods"] for value in cadence.values()):
        cadence["hardware"] = hardware_vsync(processor, trace, up, period, last_present=max(delivered.values()))
        verified = cadence["hardware"]["fixedPeriodVerified"]
    if not verified:
        return {"invalid": "Refresh cadence unconfirmed", "cadence": cadence}
    frames = {}
    for section in action["frameStats"].split("---PROFILEDATA---")[1::2]:
        for frame in csv.DictReader(io.StringIO(section.strip())):
            token = frame.get("FrameTimelineVsyncId")
            if frame.get("Flags") == "0" and token in delivered:
                vsync = int(frame["IntendedVsync"])
                complete = int(frame["FrameCompleted"])
                deadline = int(frame["FrameDeadline"])
                if 0 < vsync < complete and vsync < deadline < 2**63 - 1:
                    frames[token] = (vsync, complete, deadline)
    if not frames:
        return {"invalid": "Missing paired App frames", "cadence": cadence}
    costs = [(complete-vsync)/1e6 for vsync, complete, _ in frames.values()]
    ordered = sorted(frames.values())
    adjacent = sum(0.5*period < b[0]-a[0] < 1.5*period and a[1]>a[2] and b[1]>b[2]
                   for a, b in zip(ordered, ordered[1:]))
    return {"associatedFrames": len(frames), "presentedFrames": len(delivered), "cadence": cadence,
            "p95Ms": percentile(costs, .95), "worstMs": max(costs), "over35": sum(cost > 35 for cost in costs),
            "adjacentDeadlinePairs": adjacent, "firstPresentationMs": (min(delivered.values())-up)/1e6,
            "traceErrors": errors, "gfxFrames": ordered}


def search_summary(turns, period):
    all_frames = sorted((ts, n, done, deadline) for n, turn in enumerate(turns)
                        for ts, done, deadline in turn.get("gfxFrames", []))
    costs = [(done-ts)/1e6 for ts, _, done, _ in all_frames]
    adjacent = [(a, b) for a, b in zip(all_frames, all_frames[1:])
                if 0.5*period < b[0]-a[0] < 1.5*period and a[2] > a[3] and b[2] > b[3]]
    return {"turns": len(turns), "validTurns": sum("invalid" not in turn for turn in turns),
            "p95Ms": percentile(costs, .95), "worstMs": max(costs, default=None),
            "over35": sum(cost > 35 for cost in costs),
            "missedDeadlines": sum(done > deadline for _, _, done, deadline in all_frames),
            "adjacentDeadlinePairs": len(adjacent),
            "withinTurnAdjacentMissPairs": sum(a[1] == b[1] for a, b in adjacent),
            "crossTurnAdjacentMissGapsMs": [round((b[0]-a[0])/1e6, 3) for a, b in adjacent if a[1] != b[1]]}


def heavy_topic_returns(processor, traces, actions, hz):
    rounds = []
    for trace, action in zip(traces, actions):
        clock = query(processor, trace, "SELECT int_value FROM metadata WHERE name='trace_time_clock_id'")
        errors = query(processor, trace, "SELECT name,value FROM stats WHERE value>0 AND severity IN ('data_loss','error')")
        if [row["int_value"] for row in clock] != ["6"] or any(row["name"] != "power_rail_empty_packet" for row in errors):
            rounds.append({"valid": False, "invalid": "Trace clock or data loss", "traceErrors": errors})
            continue
        report = analyze_returns({"records": [action]}, 1e9 / hz, trace, processor)
        rounds.append(report["rounds"][0])
    verified = [row for row in rounds if row.get("eligibleForFixedHzGate")]
    firsts = [row["firstMainActivityDeltaNs"] / 1e6 for row in verified]
    miss_pairs = [row["expectedAdjacentAllAppMissPairs"] for row in verified]
    return {"validRounds": len(verified), "firstP50Ms": round(median(firsts), 2) if firsts else None,
            "firstP95Ms": percentile(firsts, .95),
            "expectedAdjacentAllAppMissPairs": sum(miss_pairs) if miss_pairs and None not in miss_pairs else None,
            "rounds": rounds}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("measurement", type=Path, help="Path to the Macrobenchmark measurement.json")
    parser.add_argument("--processor", required=True, type=Path)
    parser.add_argument("--hz", required=True, type=int, choices=[60, 90, 120])
    args = parser.parse_args()
    report = json.loads(args.measurement.read_text(encoding="utf-8"))
    scenario = report.get("scenario")
    if scenario not in ("historyCold", "searchWarm", "heavyTopicBack") or not report["passed"]:
        parser.error("pass a completed historyCold, searchWarm, or heavyTopicBack measurement")
    traces = sorted(args.measurement.parent.rglob(f"*{scenario}*.perfetto-trace"))
    context = {"apkSha256": report["apkSha256"], "hz": args.hz, "compilation": report["compilation"]}
    if scenario == "heavyTopicBack":
        actions = report["returnActions"]
        if len(traces) != report["iterations"] or len(actions) != len(traces) or len({a["pid"] for a in actions}) != 1:
            parser.error("expected one trace and one Back action per iteration in the same Reader process")
        print(json.dumps({**context, **heavy_topic_returns(args.processor, traces, actions, args.hz)}, indent=2))
        return
    search = scenario == "searchWarm"
    actions = report["searchActions"] if search else report["historyActions"]
    if len(traces) != report["iterations"] or len(actions) != len(traces) * (2 if search else 1):
        parser.error("unexpected trace or action count")
    if search and (len({action["pid"] for action in actions}) != 1 or
                   [action["direction"] for action in actions] != ["feed-to-search", "search-to-feed"] * len(traces)):
        parser.error("expected two ordered Search actions per iteration in the same Reader process")
    rounds = []
    for n, action in enumerate(actions):
        trace = traces[n//2] if search else traces[n]
        frame_result = transition_frames(args.processor, trace, action, args.hz)
        if search:
            frame_result["direction"] = action["direction"]
        rounds.append(frame_result)
    result = {**context, "validRounds": sum("invalid" not in item for item in rounds), "rounds": rounds}
    if search:
        period = 1e9 / args.hz
        result["overall"] = search_summary(rounds, period)
        result["directions"] = {direction: search_summary([turn for turn in rounds if turn["direction"] == direction], period)
                                for direction in ("feed-to-search", "search-to-feed")}
    for item in rounds:
        item.pop("gfxFrames", None)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
