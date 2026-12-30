"""Run with python -B tests/tooling/test_android_fluidity.py (no Android device required)."""

from collections import defaultdict
from importlib.util import find_spec
from pathlib import Path
import json
import sqlite3
import struct
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "performance"))
import android_fluidity
from android_fluidity import analyze_scroll, deadline_windows, gesture_events, phase_boundaries, return_round, target_cadence
from android_baseline_frames import hardware_vsync, heavy_topic_returns, search_summary
from android_return_pixels import first_feed_frame, frame_times_ns
from android_scroll_pixels import analyze as analyze_pixels, classify, counts, present_gaps, vertical_offset
import verify_android_baseline_profile as verify_profile


def frame(token, start, expected, shown, app_type="Late Present"):
    return dict(inputs="1", back_ns="1000000000", trace_end="3000000000", token=str(token),
                app_start=1_000_000_000 + start, app_duration=5_000_000,
                vsync_ns=1_000_000_000 + expected, jank_type="App Deadline Missed",
                app_type=app_type, display_type="On-time Present", display_matches=1,
                shown=1_000_000_000 + shown)


class FluidityTests(unittest.TestCase):
    def test_cadence_counts_same_pid_uid_and_layer_when_process_is_named_zygote(self):
        period = 11_111_111
        layer = 'TX - com.wz.reader/com.wz.reader.MainActivity#148'
        with sqlite3.connect(':memory:') as database:
            database.row_factory = sqlite3.Row
            database.executescript('''
                CREATE TABLE process(upid, pid, uid, name);
                CREATE TABLE expected_frame_timeline_slice(upid, surface_frame_token, layer_name, ts, dur);
                INSERT INTO process VALUES (1, 6, 10214, 'com.wz.reader'), (2, 7, 10214, 'com.wz.reader');
            ''')
            database.executemany('INSERT INTO expected_frame_timeline_slice VALUES (2,?,?,?,?)',
                                 [(i, layer, i * period, period) for i in range(8)])

            def cadence():
                with patch('android_fluidity.query', side_effect=lambda _p, _t, sql: database.execute(sql).fetchall()):
                    return android_fluidity.measured_cadence(None, None, [(1, 0, 7)], period)[1]['app']

            self.assertEqual(cadence()['intervals'], 7)
            database.execute("UPDATE process SET name='zygote64' WHERE pid=7")
            self.assertEqual(cadence()['intervals'], 7)
            database.execute('UPDATE process SET uid=10123 WHERE pid=7')
            self.assertEqual(cadence()['intervals'], 0)
            database.execute('UPDATE process SET uid=10214 WHERE pid=7')
            database.execute("UPDATE expected_frame_timeline_slice SET layer_name='TX - other.app.MainActivity#1'")
            self.assertEqual(cadence()['intervals'], 0)

    def test_window_frames_use_unique_presentations_for_the_exact_producer_and_layer(self):
        ms = 1_000_000
        layer = "TX - InputMethod's overlay_%#9"
        with sqlite3.connect(":memory:") as db:
            db.row_factory = sqlite3.Row
            db.executescript("""
                CREATE TABLE process(upid, pid, name);
                CREATE TABLE actual_frame_timeline_slice(
                    id INTEGER PRIMARY KEY, upid, layer_name, surface_frame_token, display_frame_token, ts, dur, present_type
                );
                CREATE TABLE trace_bounds(start_ts, end_ts);
                CREATE TABLE stats(name, severity, value);
                INSERT INTO trace_bounds VALUES (0, 200000000);
                INSERT INTO process VALUES (1, 10, 'ime'), (2, 20, 'app'), (3, 30, '/system/bin/surfaceflinger');
            """)

            def add(upid, name, token, display_token, start, duration=1, present="On-time Present"):
                db.execute("""INSERT INTO actual_frame_timeline_slice
                    (upid,layer_name,surface_frame_token,display_frame_token,ts,dur,present_type) VALUES(?,?,?,?,?,?,?)""",
                           (upid, name, token, display_token, start * ms, duration * ms, present))

            def display(token, at, present="On-time Present"):
                add(3, None, None, token, at - 1, present=present)

            def measure(start=20, end=70, pid=10, name=layer):
                record = {"name": "keyboard", "startNs": start * ms, "endNs": end * ms, "pid": pid, "layerName": name}
                with patch("android_fluidity.query", side_effect=lambda _p, _t, sql: db.execute(sql).fetchall()):
                    return android_fluidity.analyze_windows({"records": [record]}, None, None)["windows"][0]

            add(1, layer, 1, 101, 18)
            display(101, 22)  # Started before the action, visible inside it.
            add(1, layer, 2, 102, 30)
            add(1, layer, 3, 102, 31)
            display(102, 40)  # Two submissions, one visible display update.
            add(1, layer, 4, 103, 48, present="Dropped Frame")
            add(1, layer, 5, 104, 55)
            display(104, 60, "Dropped Frame")
            add(1, layer, 6, 105, 62)
            display(105, 70)  # The end of the action is excluded.
            add(1, "another layer", 2, 106, 25)
            add(2, layer, 2, 106, 25)
            display(106, 28)

            result = measure()
            self.assertEqual((result["status"], result["confirmedPresentations"], result["droppedFrames"],
                              result["firstPresentationOffsetMs"], result["maxPresentationGapMs"]),
                             ("complete", 2, 2, 2, 18))
            self.assertEqual(measure(pid=20)["confirmedPresentations"], 1)
            for missing in (measure(end=201), measure(name="TX - InputMethod*"), measure(100, 110), measure(pid=99)):
                self.assertEqual(missing["status"], "unknown")
                self.assertIsNone(missing["droppedFrames"])
                self.assertIsNone(missing["maxPresentationGapMs"])

            add(1, layer, 7, 107, 44)
            display(107, 50)
            display(107, 51)
            add(1, layer, 8, 108, 52)
            add(1, layer, 9, 109, 53, duration=-1)
            add(1, layer, 10, 110, 54, present="Unspecified Present")
            display(110, 59)
            partial = measure()
            self.assertEqual((partial["status"], partial["unresolvedFrames"], partial["confirmedDroppedFrames"],
                              partial["confirmedPresentations"]), ("partial", 4, 2, 2))
            self.assertIsNone(partial["droppedFrames"])
            self.assertIsNone(partial["maxPresentationGapMs"])
            add(1, layer, 1, 111, 57)
            self.assertEqual(measure()["status"], "unknown")
            db.execute("INSERT INTO stats VALUES ('traced_buf_trace_writer_packet_loss', 'data_loss', 1)")
            self.assertEqual(measure(pid=20)["status"], "unknown")

    def test_sparse_search_cadence_requires_hardware_anchors_and_live_dispatch(self):
        period = 8_333_333
        up = 5_000_000_000
        present = up + 7 * period

        def counter(name, offsets, value):
            return [{"name": name, "ts": str(up + offset * period), "value": str(value),
                     "track": "1" if name == "VsyncPeriod" else "2"} for offset in offsets]

        before = counter("VsyncPeriod", range(-81, -75), period)
        after = counter("VsyncPeriod", range(320, 326), period)
        dispatch = counter("VSYNC-app", range(-12, 21), 0)
        cases = (
            (before + after + dispatch, True),
            (before + dispatch, False),
            (before + after, False),
            (before + after + dispatch + counter("VsyncPeriod", [2], 16_666_667), False),
            (before + after + counter("VSYNC-app", range(-12, 21, 2), 0), False),
        )
        for rows, expected in cases:
            with self.subTest(expected=expected, rows=len(rows)), patch("android_baseline_frames.query", return_value=rows):
                self.assertEqual(hardware_vsync(None, None, up, period, window_end=present)["fixedPeriodVerified"], expected)

    def test_return_matches_app_input_and_frame_identity_on_both_android_channel_formats(self):
        sql_file = Path(__file__).resolve().parents[2] / "scripts/performance/android_return_frames.sql"
        sql = sql_file.read_text(encoding="utf-8").format(markers="(1,100,7)")
        windows = (("com.wz.reader.MainActivity (server)", ""),
                   ("com.wz.reader/com.wz.reader.MainActivity", ", seq=148061"))
        for window, suffix in windows:
            with self.subTest(window=window), sqlite3.connect(":memory:") as database:
                database.executescript("""
                    CREATE TABLE slice(id, ts, track_id, name);
                    CREATE TABLE thread_track(id, utid);
                    CREATE TABLE thread(utid, tid, upid);
                    CREATE TABLE process(upid, pid, name, uid);
                    CREATE TABLE actual_frame_timeline_slice(
                        upid, layer_name, display_frame_token, surface_frame_token,
                        ts, dur, present_type, jank_type
                    );
                    CREATE TABLE expected_frame_timeline_slice(upid, surface_frame_token, ts);
                    CREATE TABLE trace_bounds(start_ts, end_ts);
                    INSERT INTO trace_bounds VALUES (0, 2000000000);
                """)
                events = [
                    (1, 110, 1, f"publishKeyEvent(inputChannel=5d0583d {window}, action=DOWN, keyCode=BACK)"),
                    (2, 123, 1, f"publishKeyEvent(inputChannel=5d0583d {window}, action=UP, keyCode=BACK)"),
                    (3, 124, 1, "publishKeyEvent(inputChannel=PointerEventDispatcher0, action=UP, keyCode=BACK)"),
                    (4, 125, 1, "publishKeyEvent(inputChannel=ClientState{mPid=7}, action=UP, keyCode=BACK)"),
                    (5, 140, 1, f"publishMotionEvent(inputChannel=5d0583d {window}, action=DOWN{suffix})"),
                    (6, 142, 1, f"publishMotionEvent(inputChannel=5d0583d {window}, action=UP{suffix})"),
                    (7, 144, 1, "publishMotionEvent(inputChannel=other.package/other.package.MainActivity, action=UP)"),
                    (8, 145, 1, f"publishMotionEvent(inputChannel=5d0583d {window}, action=POINTER_UP{suffix})"),
                    (9, 146, 1, f"publishMotionEvent(inputChannel=5d0583d {window}, action=CANCEL{suffix})"),
                ]
                database.executemany("INSERT INTO slice VALUES (?,?,?,?)", events)
                database.row_factory = sqlite3.Row
                row = database.execute(sql).fetchone()
                self.assertEqual((row["inputs"], row["back_ns"], row["touch_ups"], row["touch_up_ns"],
                                  row["touch_down_ns"]), (1, 123, 1, 142, 140))
                with patch("android_fluidity.query", side_effect=lambda _processor, _trace, query: database.execute(query).fetchall()):
                    observed = gesture_events(None, None, 7)
                self.assertEqual((observed["down"], observed["up"], observed["cancel"]), ([140], [142], [146]))

                # Instrumentation forks after collection starts and can retain the zygote name.
                database.executemany("INSERT INTO process VALUES (?,?,?,?)", [
                    (1, 6, 'com.wz.reader', 10209), (2, 7, 'zygote64', 10209)])
                layer = 'TX - com.wz.reader/com.wz.reader.MainActivity#148'
                database.execute("INSERT INTO actual_frame_timeline_slice VALUES (2,?,2,13,150,40,'On-time Present','None')", (layer,))
                self.assertEqual(database.execute(sql).fetchone()['token'], 13)
                database.execute("UPDATE process SET uid=10123 WHERE pid=7")
                self.assertIsNone(database.execute(sql).fetchone()['token'])
                database.execute("UPDATE process SET uid=10209 WHERE pid=7")
                database.execute("UPDATE actual_frame_timeline_slice SET layer_name='TX - other.app/other.app.MainActivity#148'")
                self.assertIsNone(database.execute(sql).fetchone()['token'])

    def test_long_scroll_frames_identify_the_gesture_even_with_a_later_deadline(self):
        ms = 1_000_000
        first = {"IntendedVsync": 100 * ms, "FrameDeadline": 210 * ms, "FrameCompleted": 150 * ms,
                 "CommandSubmissionCompleted": 104 * ms, "GpuCompleted": 149 * ms}
        shorter = {"IntendedVsync": 111 * ms, "FrameDeadline": 143 * ms, "FrameCompleted": 161 * ms - 1}
        actions = [{"leg": 1, "number": 9, "begin": 0, "end": 200 * ms, "frames": [first, shorter]},
                   {"leg": 1, "number": 10, "begin": 200 * ms, "end": 300 * ms, "frames": [first]}]
        visit = {"i": 2, "actions": actions, "before": {"pssKiB": 200}, "after": []}
        result = analyze_scroll({"records": [visit]}, 11.111 * ms, None, None)["visits"][0]
        self.assertEqual(result["duplicateFrames"], 1)
        self.assertEqual(result["directions"]["up"]["actionsWithFrameAtLeast50Ms"], 1)
        self.assertEqual(result["longAppFrames"], [{"cycle": 1, "direction": "up", "actionInVisit": 1,
            "actionInLeg": 9, "phase": "unknown", "intendedVsyncNs": 100 * ms, "durationMs": 50.0,
            "deadlineBudgetMs": 110.0, "stageMs": {"submissionToGpuComplete": 45.0}}])

    def test_long_scroll_frames_omit_unavailable_or_invalid_stage_timestamps(self):
        ms = 1_000_000
        slow = {"IntendedVsync": 100 * ms, "FrameCompleted": 165 * ms, "FrameDeadline": 0,
                "SyncQueued": 113 * ms, "SyncStart": 112 * ms, "IssueDrawCommandsStart": 128 * ms,
                "CommandSubmissionCompleted": 148 * ms, "GpuCompleted": 2**63 - 1}
        action = {"leg": 2, "begin": 0, "end": 200 * ms, "frames": [slow]}
        visit = {"i": 1, "actions": [action], "before": {"pssKiB": 200}, "after": []}
        row = analyze_scroll({"records": [visit]}, 11.111 * ms, None, None)["visits"][0]["longAppFrames"][0]
        self.assertIsNone(row["deadlineBudgetMs"])
        self.assertIsNone(row["actionInLeg"])
        self.assertEqual((row["cycle"], row["direction"], row["stageMs"]),
                         (2, "down", {"renderSyncToIssue": 16.0, "issueToSubmission": 20.0}))

    def test_pixel_pause_requires_the_same_direction_on_both_sides(self):
        ms = 1_000_000
        times = [i * 10 * ms for i in range(10)]
        window = (0, 60 * ms, 90 * ms)
        pause = classify(times, [-6] + [0] * 6 + [-5, -3], "down", window, 10 * ms)
        self.assertEqual((pause["status"], pause["longestConfirmedMs"]), ("confirmedStall", 60))
        self.assertIn("touchToInertia", pause["phases"])
        long_times = [i * 10 * ms for i in range(15)]
        long_window = (0, 60 * ms, 140 * ms)
        coast = classify(long_times, [-6] * 7 + [0] * 7, "down", long_window, 10 * ms)
        self.assertEqual(coast["status"], "noObservedStall")
        reverse = classify(long_times, [-6] * 7 + [0] * 6 + [4], "down", long_window, 10 * ms)
        self.assertEqual(reverse["status"], "noObservedStall")
        edge = classify(long_times, [None] * 6 + [-6] * 8, "down", long_window, 10 * ms)
        self.assertEqual(edge["status"], "unknown")

    @unittest.skipUnless(find_spec("cv2") and find_spec("numpy"), "install the optional pixel tracker dependencies")
    def test_position_match_requires_texture_at_two_heights(self):
        import cv2
        import numpy as np
        image = np.random.default_rng(42).integers(0, 256, size=(650, 68), dtype=np.uint8)
        self.assertEqual(vertical_offset(image, np.roll(image, 36, axis=0), cv2, np), 36)
        self.assertEqual(vertical_offset(image, image, cv2, np), 0)
        self.assertIsNone(vertical_offset(np.zeros_like(image), image, cv2, np))
        different = image.copy()
        different[:325] = np.roll(different[:325], 36, axis=0)
        self.assertIsNone(vertical_offset(image, different, cv2, np))

    def test_video_gap_and_indistinct_texture_remain_unknown(self):
        ms = 1_000_000
        times = [0, 10 * ms, 70 * ms, 80 * ms, 90 * ms]
        window = (0, 50 * ms, 90 * ms)
        gap = classify(times, [3, 0, 4, 8], "up", window, 10 * ms)
        flat = classify(times, [None] * 4, "up", window, 10 * ms)
        self.assertEqual((gap["status"], flat["status"]), ("unknown", "unknown"))
        self.assertEqual(counts([gap, flat, {"status": "confirmedStall"}, {"status": "noObservedStall"}])["per100Bounds"], [25, 75])

    def test_display_gap_counts_only_completed_presentations_during_real_scroll(self):
        ms = 1_000_000
        times = [i * 10 * ms for i in range(14)]
        presented = [10 * ms, 20 * ms, 80 * ms, 90 * ms, 130 * ms]
        pacing = present_gaps(presented, [], [21 * ms, 35 * ms, 110 * ms], (0, 45 * ms, 115 * ms),
                              times, [-3] * 13, "down", 10 * ms)
        self.assertEqual((pacing["distinctPresentations"], pacing["maxMs"]), (4, 60))
        self.assertEqual(pacing["gaps"], [{"ms": 60, "phase": "touchToInertia", "scrollCallbacksInside": 2,
                                            "directionalPixelsBothSides": True}])
        unknown = present_gaps(presented, [65 * ms], [], (0, 45 * ms, 115 * ms), times, [-3] * 13, "down", 10 * ms)
        self.assertEqual(unknown["status"], "unknown")

    def test_actual_start_is_not_expected_vsync_and_dropped_is_not_presented(self):
        period = 10_000_000
        samples = [frame(1, period, period, 5 * period), frame(2, 2 * period, 2 * period, 6 * period, "Dropped Frame"),
                   frame(3, 2 * period, 3 * period, 7 * period)]
        metrics = return_round(samples, period)
        self.assertEqual((metrics["firstMainActivityPresentMs"], metrics["droppedFrames"],
                          metrics["legacyAdjacentMissPairs"], metrics["expectedAdjacentPresentedMissPairs"],
                          metrics["expectedAdjacentAllAppMissPairs"], metrics["surfaceLatePairsAmongLegacyMisses"]),
                         (50, 1, 1, 0, 2, 0))
        self.assertEqual((metrics["firstAppStartAfterBackMs"], metrics["firstAppStartToPresentMs"],
                          metrics["firstAppTimelineDurationMs"]), (10, 40, 5))
        self.assertEqual((metrics["firstAppTargetAfterBackMs"], metrics["firstAppStartMinusTargetMs"]), (10, 0))

    def test_expected_cycle_order_survives_reordered_and_shared_presentation(self):
        ms = 1_000_000
        ordered = [frame(1, 10 * ms, 10 * ms, 20 * ms), frame(2, 20 * ms, 20 * ms, 43 * ms),
                   frame(3, 30 * ms, 30 * ms, 20 * ms)]
        round_metrics = return_round(ordered, 10 * ms)
        fixed = round_metrics["afterBackWindows"]["0-100ms"]
        self.assertEqual((round_metrics["legacyAdjacentMissPairs"], round_metrics["expectedAdjacentPresentedMissPairs"]), (0, 2))
        self.assertEqual((fixed["expectedAdjacentPresentedMissPairs"], fixed["distinctPresentations"], fixed["maxPresentedGapMs"]), (2, 2, 23))
        self.assertEqual(round_metrics["maxPresentedGapMsFullWindow"], 23)

    def test_missed_targets_report_the_actual_presentation_order_and_hide_dropped_buffers(self):
        ms = 1_000_000
        rows = [frame(1, 11 * ms, 10 * ms, 50 * ms), frame(2, 24 * ms, 20 * ms, 40 * ms),
                frame(3, 31 * ms, 30 * ms, 60 * ms), frame(4, 41 * ms, 40 * ms, 70 * ms, "Dropped Frame")]
        pairs = return_round(rows, 10 * ms)["missedTargetPairDetails"]
        self.assertEqual([p["signedPresentationDeltaMs"] for p in pairs], [-10, 20, None])
        self.assertEqual([p["adjacentInPresentationOrder"] for p in pairs], [False, False, None])
        self.assertEqual((pairs[0]["second"]["targetAfterBackMs"], pairs[0]["second"]["startAfterBackMs"],
                          pairs[0]["second"]["presentAfterBackMs"]), (20, 24, 40))
        self.assertIsNone(pairs[-1]["second"]["presentAfterBackMs"])
        self.assertIsNone(pairs[-1]["second"]["displayType"])
        rows[0]["shown"] = rows[1]["shown"]
        shared = return_round(rows, 10 * ms)["missedTargetPairDetails"]
        self.assertEqual((shared[0]["signedPresentationDeltaMs"], shared[0]["adjacentInPresentationOrder"]), (0, False))
        self.assertTrue(shared[1]["adjacentInPresentationOrder"])
        rows[2]["vsync_ns"] = "[NULL]"
        self.assertIsNone(return_round(rows, 10 * ms)["missedTargetPairDetails"])

    def test_a_different_or_mixed_target_cadence_cannot_pass_a_fixed_rate_gate(self):
        fps90, fps60 = 11_111_111, 16_666_667
        steady = [(fps90*i, 10_111_111) for i in (0, 1, 2, 3, 5, 6)]
        self.assertTrue(target_cadence(steady, fps90)["fixedPeriodVerified"])
        self.assertFalse(target_cadence(steady + [(6*fps90 + fps60, 15_666_667)], fps90)["fixedPeriodVerified"])
        self.assertFalse(target_cadence([(i*fps60, 15_666_667) for i in range(9)], fps90)["fixedPeriodVerified"])

    def return_measurement(self, *, display=99, unfinished=None, errors=(), heavy=False):
        period = 1e9 / 90
        frames = [dict(frame(1, 10_000_000, 10_000_000, 25_000_000), round=1)]
        if unfinished is not None:
            frames.append(dict(frame(2, unfinished, unfinished, 0), round=1, app_duration=-1))
        # App content can settle after four frames while display targets continue.
        targets = [dict(n=1, kind=kind, ts=1_000_000_000 + round(i * period), dur=11_100_000)
                   for kind, count in (("display", display), ("app", 4)) for i in range(count)]

        def query(_processor, _trace, sql):
            if "FROM metadata" in sql:
                return [{"int_value": "6"}]
            if "FROM stats" in sql:
                return errors
            return targets if "expected_frame_timeline_slice" in sql and "actual_frame_timeline_slice" not in sql else frames

        actions = [dict(commandMarkerNs=0, pid=1)]
        with patch("android_fluidity.query", query), patch("android_baseline_frames.query", query):
            if heavy:
                return heavy_topic_returns(None, [None], actions, 90)
            return android_fluidity.analyze_returns({"records": actions}, period, None, None)["batches"][0]

    def test_missing_display_targets_disqualify_nominal_rate_but_sparse_app_can_settle(self):
        self.assertEqual(self.return_measurement()["fixedHzVerifiedRounds"], 1)
        short = self.return_measurement(display=4)
        self.assertEqual((short["fixedHzVerifiedRounds"], short["expectedAdjacentAllAppMissPairs"]), (0, None))

    def test_only_known_first_presentations_contribute_to_return_percentiles(self):
        for heavy in (False, True):
            with self.subTest(heavy=heavy):
                early = self.return_measurement(unfinished=0, heavy=heavy)
                late = self.return_measurement(unfinished=60_000_000, heavy=heavy)
                self.assertEqual((early["firstP50Ms"], early["firstP95Ms"]), (None, None))
                self.assertEqual((early["firstSampleCount"], early["censoredFirstUpperBoundsMs"]), (0, [25]))
                self.assertEqual((late["firstP50Ms"], late["firstP95Ms"], late["firstSampleCount"]), (25, 25, 1))

    def test_loss_disqualifies_trace_timing_but_keeps_independent_pixel_observations(self):
        ms = 1_000_000
        times = [i * 10 * ms for i in range(14)]
        events = dict(down=[0], up=[45 * ms], scroll=[21 * ms, 35 * ms, 110 * ms], cancel=[], coverage=(0, times[-1]))
        info = dict(hz=100, pid=1, apkSha256="test", clips=[dict(video="clip", trace="trace",
                    actions=[dict(direction="down", commandMarkerNs=0)])])
        for name, severity, valid in (("traced_buf_trace_writer_packet_loss", "data_loss", False),
                                      ("frame_timeline_event_parser", "error", False),
                                      ("power_rail_empty_packet", "error", True)):
            errors = [dict(name=name, severity=severity, value=1)]

            def query(_processor, _trace, sql):
                if "FROM metadata" in sql:
                    return [dict(int_value="6")]
                if "FROM stats" in sql:
                    return errors
                return [dict(ts=t, dur=10 * ms) for t in times]

            with (self.subTest(name=name), TemporaryDirectory() as root,
                  patch.dict(sys.modules, {"cv2": Mock(), "numpy": Mock()}),
                  patch("android_fluidity.query", query), patch("android_scroll_pixels.query", query),
                  patch("android_scroll_pixels.gesture_events", return_value=events),
                  patch("android_scroll_pixels.app_presentations", return_value=([times[1], times[9]], [])),
                  patch("android_scroll_pixels.frame_times_ns", return_value=times),
                  patch("android_scroll_pixels.clip_offsets", return_value=[-3] * 13)):
                manifest = Path(root) / "manifest.json"
                manifest.write_text(json.dumps(info), encoding="utf-8")
                (Path(root) / "clip").touch()
                scroll = analyze_pixels(manifest, None, None, None)
                self.assertEqual(scroll["total"]["noObserved"], 1)
                self.assertEqual(scroll["displayPacing"]["observed"], int(valid))
                self.assertEqual(scroll["displayPacing"]["unknown"], int(not valid))
                returned = self.return_measurement(errors=errors)
                self.assertEqual(returned["fixedHzVerifiedRounds"], int(valid))
                self.assertEqual(returned["firstP50Ms"], 25 if valid else None)

    def test_open_late_frame_does_not_erase_the_first_presentation(self):
        samples = [frame(1, 10, 10, 20), dict(frame(2, 100, 100, 150), app_duration=-1)]
        metrics = return_round(samples, 10)
        self.assertTrue(metrics["valid"])
        self.assertEqual(metrics["unfinishedFrames"], 1)
        self.assertFalse(metrics["firstMayBeCensored"])
        self.assertFalse(return_round([dict(samples[0], inputs=2)], 10)["valid"])
        missing = return_round([dict(samples[0], vsync_ns="[NULL]"), frame(3, 110, 110, 130)], 10)
        self.assertIsNone(missing["expectedAdjacentAllAppMissPairs"])
        self.assertIsNone(missing["afterBackWindows"]["0-100ms"]["expectedAdjacentPresentedMissPairs"])
        self.assertEqual(missing["afterBackWindows"]["0-100ms"]["distinctPresentations"], 2)

    def test_phase_matching_requires_observed_pointer_and_scroll(self):
        events = defaultdict(list, down=[11, 300], up=[100, 360], scroll=[30, 84, 130, 150])
        self.assertEqual(phase_boundaries(events, 10, 220), (11, 100, 150))
        self.assertIsNone(phase_boundaries(events, 10, 360))
        self.assertIsNone(phase_boundaries(events, 270, 360))
        events["cancel"] = [84]
        self.assertIsNone(phase_boundaries(events, 10, 220))

    def test_deadlines_on_opposite_sides_of_a_tap_are_not_counted_as_animation_misses(self):
        before = frame(1, 100, 100, 120)
        after = frame(2, 110, 110, 130)
        windows = [("transition", 1_000_000_000, 1_000_000_105), ("afterTap", 1_000_000_105, 1_000_000_130)]
        result = deadline_windows([before, after], 10, windows)
        self.assertEqual(result["transition"]["expectedAdjacentPresentedMissPairs"], 0)
        self.assertEqual(result["afterTap"]["expectedAdjacentPresentedMissPairs"], 0)

    def test_pixels_use_android_elapsed_clock_and_require_a_stable_match(self):
        times = (1_000_000, 2_000_000, 3_000_000, 4_000_000)
        mp4 = b"mdat#VV1NSC0PET1ME2#" + struct.pack("<IqI4Q", 2, 0, len(times), *times)
        self.assertEqual(frame_times_ns(mp4), times)
        topic, feed = bytes(64), bytes([255]) * 64
        metrics = first_feed_frame(topic, feed, topic + topic + feed + feed, times, 1_800_000)
        self.assertEqual(metrics["firstRecognizableFeedMs"], 1.2)
        unrelated = bytes([128]) * 64
        with self.assertRaises(ValueError):
            first_feed_frame(topic, feed, unrelated + unrelated + feed + feed, times, 1_800_000)
        with self.assertRaises(ValueError):
            first_feed_frame(topic, feed, topic + unrelated + feed + feed, times, 2_800_000)
        with self.assertRaises(ValueError):
            first_feed_frame(topic, feed, topic + feed + topic + feed, times, 1_800_000)
        with self.assertRaises(ValueError):
            frame_times_ns(mp4[:-1])

    def test_search_summary_requires_consecutive_refresh_periods_for_adjacent_misses(self):
        ms = 1_000_000
        period = 1_000_000_000 / 120
        step = round(period)
        # Two separate turns 5.8s apart each miss once; another turn misses twice 500ms apart.
        separated = [
            {"gfxFrames": [(1_000 * ms, 1_020 * ms, 1_016 * ms)]},
            {"gfxFrames": [(6_800 * ms, 6_822 * ms, 6_816 * ms)]},
            {"gfxFrames": [(12_000 * ms, 12_021 * ms, 12_016 * ms), (12_500 * ms, 12_521 * ms, 12_516 * ms)]},
        ]
        summary = search_summary(separated, period)
        self.assertEqual(summary["missedDeadlines"], 4)
        self.assertEqual(summary["adjacentDeadlinePairs"], 0)
        self.assertEqual(summary["withinTurnAdjacentMissPairs"], 0)
        self.assertEqual(summary["crossTurnAdjacentMissGapsMs"], [])

        # Consecutive 120 Hz misses within one turn count once; an intervening on-time frame breaks adjacency.
        t0 = 1_000 * ms
        within = [{
            "gfxFrames": [
                (t0, t0 + 18 * ms, t0 + 16 * ms),
                (t0 + step, t0 + step + 18 * ms, t0 + step + 16 * ms),
                (t0 + 2 * step, t0 + 2 * step + 5 * ms, t0 + 2 * step + 16 * ms),
                (t0 + 3 * step, t0 + 3 * step + 18 * ms, t0 + 3 * step + 16 * ms),
            ]
        }]
        within_summary = search_summary(within, period)
        self.assertEqual(within_summary["adjacentDeadlinePairs"], 1)
        self.assertEqual(within_summary["withinTurnAdjacentMissPairs"], 1)
        self.assertEqual(within_summary["crossTurnAdjacentMissGapsMs"], [])

        # Back-to-back turns only count as cross-turn adjacent if they fall in consecutive refresh periods.
        cross = [
            {"gfxFrames": [(t0, t0 + 18 * ms, t0 + 16 * ms)]},
            {"gfxFrames": [(t0 + step, t0 + step + 18 * ms, t0 + step + 16 * ms)]},
        ]
        cross_summary = search_summary(cross, period)
        self.assertEqual(cross_summary["adjacentDeadlinePairs"], 1)
        self.assertEqual(cross_summary["withinTurnAdjacentMissPairs"], 0)
        self.assertEqual(cross_summary["crossTurnAdjacentMissGapsMs"], [round(step / ms, 3)])

    def test_verify_android_baseline_profile_validates_binary_headers_and_rules(self):
        hermes_magic = bytes.fromhex("c61fbc03c103191f") + b"\x00" * 16
        with TemporaryDirectory() as temp:
            root = Path(temp)
            rules_file = root / "baseline-prof.txt"
            rules_file.write_text(
                "# comment\n\nLcom/wz/reader/MainActivity;\nHSPLcom/wz/reader/App;->onCreate()V\n",
                encoding="utf-8",
            )
            self.assertEqual(
                verify_profile.rules_from(rules_file),
                {"Lcom/wz/reader/MainActivity;", "Lcom/wz/reader/App;->onCreate()V"},
            )

            def make_apk(name, profile=b"pro\0abc", metadata=b"prm\0abc", bundle=hermes_magic):
                apk = root / name
                with zipfile.ZipFile(apk, "w") as archive:
                    archive.writestr("assets/dexopt/baseline.prof", profile)
                    archive.writestr("assets/dexopt/baseline.profm", metadata)
                    archive.writestr("assets/index.android.bundle", bundle)
                    archive.writestr("classes.dex", b"dex\n039\0")
                return apk

            mapping = root / "mapping.txt"
            mapping.write_text("", encoding="utf-8")
            profgen = root / "profgen.jar"
            profgen.write_bytes(b"")

            unexpected = AssertionError("Invalid APK reached profgen")
            with patch.object(verify_profile.subprocess, "run", side_effect=unexpected):
                with self.assertRaisesRegex(ValueError, "binary ART Profile"):
                    verify_profile.inspect(make_apk("bad-profile.apk", profile=b"bad\0"), mapping, profgen)
                with self.assertRaisesRegex(ValueError, "binary ART Profile"):
                    verify_profile.inspect(make_apk("bad-metadata.apk", metadata=b"bad\0"), mapping, profgen)
                with self.assertRaisesRegex(ValueError, "Hermes bytecode"):
                    verify_profile.inspect(make_apk("bad-bundle.apk", bundle=b"console.log(1)"), mapping, profgen)

            apk = make_apk("valid.apk")
            rules = "HSPLcom/wz/reader/MainActivity;->onCreate()V\n"

            def fake_profgen(cmd, check):
                self.assertTrue(check)
                self.assertEqual(cmd[cmd.index("-cp") + 1], str(profgen))
                self.assertEqual(cmd[cmd.index("--apk") + 1], str(apk))
                self.assertEqual(cmd[cmd.index("--map") + 1], str(mapping))
                self.assertEqual(Path(cmd[cmd.index("--profile") + 1]).read_bytes(), b"pro\0abc")
                out_path = Path(cmd[cmd.index("--output") + 1])
                out_path.write_text(rules, encoding="utf-8")

            with patch.object(verify_profile.subprocess, "run", side_effect=fake_profgen):
                code, decoded, size = verify_profile.inspect(apk, mapping, profgen)
                rules = ""
                with self.assertRaisesRegex(ValueError, "no decodable rules"):
                    verify_profile.inspect(apk, mapping, profgen)
            self.assertEqual(size, 7)
            self.assertIn("classes.dex", code)
            self.assertIn("assets/index.android.bundle", code)
            self.assertEqual(decoded, {"Lcom/wz/reader/MainActivity;->onCreate()V"})

    def test_reader_font_check_finds_renamed_bytes_and_rejects_compressed_or_missing_resources(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "noto_sans_sc.ttf"
            source.write_bytes(b"reader font")
            for kind in ("stored", "compressed", "missing"):
                apk = root / (kind + ".apk")
                with zipfile.ZipFile(apk, "w") as archive:
                    archive.writestr("res/a.ttf", b"other bytes")
                    if kind != "missing":
                        method = zipfile.ZIP_STORED if kind == "stored" else zipfile.ZIP_DEFLATED
                        archive.writestr("res/Q9.ttf", source.read_bytes(), compress_type=method)
                if kind == "stored":
                    self.assertEqual(verify_profile.stored_reader_font(apk, source), "res/Q9.ttf")
                else:
                    with self.assertRaises(ValueError):
                        verify_profile.stored_reader_font(apk, source)


if __name__ == "__main__":
    unittest.main()
