"""Join Macrobenchmark's taps, gfxinfo and actual SurfaceFlinger presentation."""

import argparse
import csv
import io
import json
from pathlib import Path
import re
from statistics import median

from android_fluidity import analyze_returns, integer, measured_cadence, optional_int, percentile, query

TRANSITION_WINDOW_NS = 3_000_000_000


def hardware_vsync(processor, trace, up, period, *, window_end):
    # The Composer can stop publishing hardware pulses between resyncs. For a
    # sparse transition, bracket the actual presentation and check live dispatch.
    rows = query(processor, trace, f"""
        SELECT c.ts,c.value,t.name,t.id AS track FROM counter c JOIN process_counter_track t ON t.id=c.track_id
        JOIN process p USING(upid)
        WHERE (t.name='VsyncPeriod' AND p.name GLOB '/vendor/bin/hw/*display.composer*'
               AND c.ts BETWEEN {up}-10000000000 AND {window_end}+10000000000)
           OR (t.name='VSYNC-app' AND p.name GLOB '*surfaceflinger'
               AND c.ts BETWEEN {up}-100000000 AND {window_end}+100000000)
        ORDER BY c.ts
    """, full_sort=True)
    tolerance = min(500_000, .045 * period)
    hw = [row for row in rows if row["name"] == "VsyncPeriod"]
    app = [row for row in rows if row["name"] == "VSYNC-app"]

    def intervals(samples):
        timestamps = sorted({int(row["ts"]) for row in samples})
        return [b - a for a, b in zip(timestamps, timestamps[1:])]

    def nominal_pulses(samples):
        return sum(abs(delta - period) <= tolerance for delta in intervals(samples))

    within = [row for row in hw if up <= int(row["ts"]) <= window_end]
    times = [up, *sorted({int(row["ts"]) for row in within}), window_end]
    direct = nominal_pulses(within)
    continuous = direct >= 3 and max(b-a for a, b in zip(times, times[1:])) <= 1.5 * period
    before = nominal_pulses([row for row in hw if int(row["ts"]) < up])
    after = nominal_pulses([row for row in hw if int(row["ts"]) > window_end])
    dispatch = intervals(app)
    dispatch_nominal = sum(abs(delta - period) <= 1_000_000 for delta in dispatch)
    hardware_matches = len({row["track"] for row in hw}) == 1 and all(
        abs(float(row["value"]) - period) <= tolerance for row in hw)
    live_dispatch = (len({row["track"] for row in app}) == 1 and dispatch_nominal >= 8
                     and dispatch_nominal >= .8 * len(dispatch)
                     and int(app[0]["ts"]) < up and int(app[-1]["ts"]) > window_end
                     and max(dispatch) <= 2.5 * period
                     and all(abs(d - round(d / period) * period) <= 1_000_000 for d in dispatch))
    return {"pulses": len(hw), "nominalSinglePeriods": direct, "beforeInputPeriods": before,
            "afterPresentationPeriods": after, "dispatchPeriods": len(dispatch),
            "nominalDispatchPeriods": dispatch_nominal,
            "conflictingPeriodObserved": any(abs(float(r["value"]) - period) > tolerance for r in hw),
            "fixedPeriodVerified": hardware_matches and (continuous or (before >= 3 and after >= 3 and live_dispatch))}


def surfaceflinger_vsync(processor, trace, up, period, display_tokens):
    """Prove the sparse Search window on its physical display using SurfaceFlinger's gfx traces."""
    if not display_tokens:
        return {"fixedPeriodVerified": False, "physicalDisplayId": None, "verifiedCompositeTokens": 0}
    targets = ",".join(f"({integer(token)})" for token in sorted(display_tokens))
    end = up + TRANSITION_WINDOW_NS
    rows = query(processor, trace, f"""
        WITH wanted(token) AS (VALUES {targets}), composites AS MATERIALIZED (
          SELECT w.token, s.id FROM wanted w JOIN slice s ON s.name='composite ' || w.token
          JOIN thread_track t ON t.id=s.track_id JOIN thread th USING (utid) JOIN process p USING (upid)
          WHERE p.name IN ('/system/bin/surfaceflinger', 'surfaceflinger') AND s.ts BETWEEN {up} AND {end + 250_000_000}
        ), outputs AS MATERIALIZED (
          SELECT c.token, c.id composite, d.id stage, substr(d.name,instr(d.name,' for ')+5) label,
                 d.name GLOB 'presentFrameAndReleaseLayers for *' present
          FROM composites c JOIN descendant_slice(c.id) d
          WHERE d.name GLOB 'chooseCompositionStrategy for * ([0-9]*)'
             OR d.name GLOB 'presentFrameAndReleaseLayers for * ([0-9]*)'
        )
        SELECT 'present' kind, token, composite, label, NULL value, NULL ts, NULL track
        FROM outputs WHERE present
        UNION ALL
        SELECT 'mode', o.token, o.composite, o.label, d.name, NULL, NULL
        FROM outputs o JOIN descendant_slice(o.stage) d
        WHERE NOT o.present AND d.name GLOB 'NextFrameInterval *_Hz'
        UNION ALL
        SELECT 'scheduler', NULL, NULL, s.name, NULL, s.ts, NULL
        FROM slice s JOIN thread_track t ON t.id=s.track_id JOIN thread th USING (utid) JOIN process p USING (upid)
        WHERE p.name IN ('/system/bin/surfaceflinger','surfaceflinger')
          AND s.name GLOB 'renderRate * Hz' AND s.ts>={up} AND s.ts<{end}
        UNION ALL
        SELECT 'pulse', NULL, NULL, t.name, c.value, c.ts, t.id
        FROM counter c JOIN process_counter_track t ON t.id=c.track_id JOIN process p USING (upid)
        WHERE p.name IN ('/system/bin/surfaceflinger','surfaceflinger')
          AND t.name GLOB 'HW_VSYNC_[0-9]*' AND c.ts>={up} AND c.ts<{end}
    """, full_sort=True)
    hz = 1e9 / period
    composites = [r for r in rows if r["kind"] in ("mode", "present")]
    displays = {m[1] for r in composites if (m := re.fullmatch(r".+ \((\d+)\)", r["label"]))}
    display = next(iter(displays)) if len(displays) == 1 else None
    verified_tokens = 0
    for token in display_tokens:
        output = [r for r in composites if int(r["token"]) == int(token)]
        modes = [re.fullmatch(r"NextFrameInterval (\d+(?:\.\d+)?)_Hz", r["value"]) for r in output if r["kind"] == "mode"]
        if (display and len({r["composite"] for r in output}) == 1 and any(r["kind"] == "present" for r in output)
                and all(r["label"].endswith(f" ({display})") for r in output)
                and modes and all(m and abs(float(m[1]) - hz) < .05 for m in modes)):
            verified_tokens += 1
    scheduler = sorted((int(r["ts"]), r["label"]) for r in rows if r["kind"] == "scheduler")
    rates = {label for _, label in scheduler}
    rate = re.fullmatch(r"renderRate (\d+(?:\.\d+)?) Hz", next(iter(rates))) if len(rates) == 1 else None
    target_times = [up] + [ts for ts, _ in scheduler] + [end]
    max_gap = max(b - a for a, b in zip(target_times, target_times[1:]))

    pulses = sorted((int(r["ts"]), r["track"], r["label"], float(r["value"])) for r in rows if r["kind"] == "pulse")
    tracks = {(track, label) for _, track, label, _ in pulses}
    intervals = [b[0] - a[0] for a, b in zip(pulses, pulses[1:])]
    bins = [0] * 12
    for ts, *_ in pulses:
        bins[(ts - up) // 250_000_000] += 1
    # Each quarter-second bin can straddle a boundary and one delayed HAL notification.
    # Counting short intervals separately rejects a mid-window mode change hidden by a 3s mean.
    fixed = (verified_tokens == len(display_tokens) and display is not None and rate and abs(float(rate[1]) - hz) < .05
             and max_gap < 4 * period and len(tracks) == 1 and pulses[0][2] == f"HW_VSYNC_{display}"
             and {p[3] for p in pulses} == {0., 1.} and all(a[3] != b[3] for a, b in zip(pulses, pulses[1:]))
             and all(delta > 0 for delta in intervals) and abs(len(pulses) - 3 * hz) <= max(2, .01 * 3 * hz)
             and all(abs(n - .25 * hz) <= 2 for n in bins))
    return {"fixedPeriodVerified": bool(fixed), "physicalDisplayId": display, "verifiedCompositeTokens": verified_tokens,
            "targetObservations": len(scheduler), "schedulerRates": sorted(rates), "maxUnmarkedTargetGapMs": round(max_gap/1e6, 3),
            "displayPulseCount": len(pulses), "pulseIntervals": len(intervals), "quarterSecondPulseCounts": bins,
            "meanPulseIntervalMs": round(sum(intervals)/len(intervals)/1e6, 3) if intervals else None}


def transition_frames(processor, trace, action, hz):
    marker, pid = integer(action["markerNs"]), integer(action["pid"])
    clock = query(processor, trace, "SELECT int_value FROM metadata WHERE name='trace_time_clock_id'", full_sort=True)
    errors = query(processor, trace, "SELECT name,value FROM stats WHERE value>0 AND severity IN ('data_loss','error')", full_sort=True)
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
          SELECT display_frame_token, min(a.ts+a.dur) AS presented, min(a.present_type) AS display_type
          FROM actual_frame_timeline_slice a JOIN process p USING(upid)
          WHERE p.name GLOB '*surfaceflinger' AND surface_frame_token IS NULL AND a.dur>0
          GROUP BY display_frame_token HAVING count(*)=1
        )
        SELECT tap.*, bounds.start_ts, bounds.end_ts, a.surface_frame_token AS token, a.display_frame_token, a.dur, a.present_type,
               display.presented, display.display_type
        FROM tap CROSS JOIN trace_bounds bounds LEFT JOIN actual_frame_timeline_slice a
          ON a.upid IN (SELECT upid FROM process WHERE pid={pid} AND name='com.wz.reader')
          AND a.layer_name GLOB '*MainActivity*' AND a.ts BETWEEN tap.up AND tap.up+{TRANSITION_WINDOW_NS}
        LEFT JOIN display USING(display_frame_token) ORDER BY display.presented
    """, full_sort=True)
    if len(rows) == 0 or rows[0]["taps"] != "1":
        return {"invalid": "Expected one app-delivered tap UP"}
    up = int(rows[0]["up"])
    end = up + TRANSITION_WINDOW_NS
    if int(rows[0]["start_ts"]) > up or int(rows[0]["end_ts"]) < end:
        return {"invalid": "Trace does not cover the full three-second transition"}
    period = 1e9 / hz
    delivered = {row["token"]: int(row["presented"]) for row in rows if (optional_int(row["dur"]) or 0) > 0
                 and optional_int(row["presented"]) is not None and up <= int(row["presented"]) <= end
                 and "Dropped" not in row["present_type"] and "Dropped" not in row["display_type"]}
    cadence = measured_cadence(processor, trace, [(0, up, pid)], period, window_ns=TRANSITION_WINDOW_NS)[0]
    expected_fixed = (all(value["fixedPeriodVerified"] for value in cadence.values())
                      and cadence["display"]["maxTargetGapNs"] <= 1.5 * period)
    source = "expectedFrameTimeline" if expected_fixed else None
    if not source and "direction" in action and delivered and not any(
            value["shortOffGridPeriods"] or len(value["expectedBudgetMsCounts"]) > 1 for value in cadence.values()):
        cadence["hardware"] = hardware_vsync(processor, trace, up, period, window_end=end)
        if cadence["hardware"]["fixedPeriodVerified"]:
            source = "vendorVsyncPeriod"
        elif not cadence["hardware"]["conflictingPeriodObserved"]:
            display_tokens = {row["display_frame_token"] for row in rows if row["token"] in delivered}
            cadence["surfaceFlinger"] = surfaceflinger_vsync(processor, trace, up, period, display_tokens)
            if cadence["surfaceFlinger"]["fixedPeriodVerified"]:
                source = "surfaceFlingerDisplay"
    if not source:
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
    return {"associatedFrames": len(frames), "presentedFrames": len(delivered), "cadence": cadence, "cadenceSource": source,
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
