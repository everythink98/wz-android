"""Run with python -B tests/tooling/test_android_search_cadence.py; no device is required."""

from pathlib import Path
import sys
import sqlite3
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "performance"))
from android_baseline_frames import surfaceflinger_vsync, transition_frames


class SearchCadenceTests(unittest.TestCase):
    start = 2_000_000_000
    period = 1e9 / 90
    display = "4619827259835644672"

    def transition(self, trace_ms, samples_ms, change_ms=None):
        with sqlite3.connect(":memory:") as database:
            database.row_factory = sqlite3.Row
            database.executescript("""
                CREATE TABLE trace_bounds(start_ts, end_ts);
                CREATE TABLE metadata(name, int_value);
                INSERT INTO metadata VALUES ('trace_time_clock_id', 6);
                CREATE TABLE stats(name, value, severity);
                CREATE TABLE slice(ts, name);
                CREATE TABLE process(upid, pid, uid, name);
                INSERT INTO process(upid, pid, uid, name) VALUES (1, 77, 10214, 'com.wz.reader'), (2, 78, 1000, 'surfaceflinger');
                CREATE TABLE expected_frame_timeline_slice(upid, surface_frame_token, ts, dur, layer_name);
                CREATE TABLE actual_frame_timeline_slice(upid, surface_frame_token, display_frame_token, ts,
                                                        dur, present_type, layer_name);
            """)
            database.execute("INSERT INTO trace_bounds VALUES (?,?)", (self.start, self.start + trace_ms * 1_000_000))
            database.execute("INSERT INTO slice VALUES (?,?)", (self.start,
                'publishMotionEvent(inputChannel=com.wz.reader.MainActivity (server), action=UP)'))
            frames = ['Flags,FrameTimelineVsyncId,IntendedVsync,FrameCompleted,FrameDeadline']
            elapsed = 0
            while elapsed + 6_000_000 <= samples_ms * 1_000_000:
                period = round(1e9 / (60 if change_ms is not None and elapsed >= change_ms * 1_000_000 else 90))
                ts = self.start + elapsed
                token = len(frames)
                for upid, surface, layer in (
                    (1, token, 'TX - com.wz.reader/com.wz.reader.MainActivity#148'),
                    (2, None, None)
                ):
                    database.execute("INSERT INTO expected_frame_timeline_slice VALUES (?,?,?,?,?)",
                                     (upid, surface, ts, period, layer))
                    database.execute("INSERT INTO actual_frame_timeline_slice VALUES (?,?,?,?,?,?,?)",
                                     (upid, surface, token, ts, 6_000_000, 'On-time Present', layer))
                frames.append(f'0,{token},{ts},{ts+6_000_000},{ts+period}')
                elapsed += period

            def query(_processor, _trace, sql, **_kwargs):
                return [{key: '[NULL]' if row[key] is None else str(row[key]) for key in row.keys()}
                        for row in database.execute(sql)]

            with patch('android_baseline_frames.query', query), patch('android_fluidity.query', query):
                return transition_frames(None, None, dict(markerNs=self.start, pid=77,
                    frameStats='---PROFILEDATA---' + '\n'.join(frames) + '---PROFILEDATA---'), 90)

    def test_only_a_full_fixed_refresh_window_qualifies(self):
        self.assertIn("invalid", self.transition(89, 89))
        self.assertIn("invalid", self.transition(3100, 3100, change_ms=1200))
        self.assertIn("invalid", self.transition(3100, 89))
        self.assertEqual(self.transition(3100, 3100)["cadenceSource"], "expectedFrameTimeline")

    def capture(self):
        rows = []
        for index in range(270):
            ts = self.start + round((index + .4) * self.period)
            rows.append(dict(kind="pulse", ts=ts, track="21", label=f"HW_VSYNC_{self.display}", value=index % 2))
            rows.append(dict(kind="scheduler", ts=ts, label="renderRate 90.00 Hz"))
        for token in (44, 66):
            rows.append(dict(kind="present", token=token, composite=token+100, label=f"EMU_display_0 ({self.display})"))
            rows.append(dict(kind="mode", token=token, composite=token+100, label=f"EMU_display_0 ({self.display})",
                             value="NextFrameInterval 90_Hz"))
        return rows

    def verify(self, rows):
        with patch("android_baseline_frames.query", return_value=rows):
            return surfaceflinger_vsync(None, None, self.start, self.period, {44, 66})

    def test_uses_the_same_physical_display_for_both_app_presentations_and_hardware_pulses(self):
        result = self.verify(self.capture())
        self.assertTrue(result["fixedPeriodVerified"])
        self.assertEqual(result["physicalDisplayId"], self.display)
        self.assertEqual(result["verifiedCompositeTokens"], 2)
        self.assertEqual(result["pulseIntervals"], 269)
        self.assertFalse(surfaceflinger_vsync(None, None, self.start, self.period, set())["fixedPeriodVerified"])

    def test_an_unfinished_dropped_or_unpresented_frame_does_not_validate_a_sparse_turn(self):
        row = dict(up=self.start, taps="1", start_ts=self.start, end_ts=self.start+3_000_000_000,
                   token="72", display_frame_token="44", dur="1000", present_type="On-time Present",
                   presented=self.start+2_000_000, display_type="On-time Present")
        action = dict(markerNs=self.start, pid=3, direction="feed-to-search", frameStats="")
        cases = [(dict(dur="-1"), False), (dict(presented=self.start+3_000_000_001), False),
                 (dict(display_type="Dropped Frame"), False), ({}, True)]
        for change, conflicting_vendor_period in cases:
            cadence = {0: {k: {"fixedPeriodVerified": False, "shortOffGridPeriods": 0, "expectedBudgetMsCounts": {}}
                           for k in ("display", "app")}}
            with (
                self.subTest(change=change, conflict=conflicting_vendor_period),
                patch("android_baseline_frames.query", side_effect=[[{"int_value": "6"}], [], [{**row, **change}]]),
                patch("android_baseline_frames.measured_cadence", return_value=cadence),
                patch("android_baseline_frames.hardware_vsync", return_value={"fixedPeriodVerified": False,
                      "conflictingPeriodObserved": conflicting_vendor_period}),
                patch("android_baseline_frames.surfaceflinger_vsync") as fallback
            ):
                self.assertEqual(transition_frames(None, None, action, 90)["invalid"], "Refresh cadence unconfirmed")
                fallback.assert_not_called()

    def test_unmatched_and_ambiguous_displays_or_composites_are_unknown(self):
        rows = self.capture()
        other = "external (1234)"
        cases = {
            "all pulses from another display": [dict(r, label="HW_VSYNC_1234") if r["kind"]=="pulse" else r for r in rows],
            "unrelated composition target": [dict(r, label=other) if r["kind"]=="mode" else r for r in rows],
            "missing one presented app frame": [r for r in rows if (r["kind"], r.get("token")) != ("present", 66)],
            "two physical displays in one composite": [*rows,dict(rows[-2], label=other)],
            "duplicate physical pulse track": [*rows,dict(rows[0], track="33")],
            "duplicate SF composite for one token": [*rows,dict(rows[-1], composite=99)],
        }
        for name, sample in cases.items():
            with self.subTest(name=name):
                self.assertFalse(self.verify(sample)["fixedPeriodVerified"])

    def test_quarter_second_counts_do_not_hide_repeated_off_grid_intervals(self):
        rows = self.capture()
        pulses = [row for row in rows if row["kind"] == "pulse"]
        pulses[50]["ts"] += 4_000_000  # A delayed notification affects its two neighboring intervals.
        reference = self.verify(rows)
        self.assertTrue(reference["fixedPeriodVerified"])
        for i, pulse in enumerate(pulses):
            # 120, 120, 60 Hz repeating still gives the same 90 pulses per second.
            pulse["ts"] = self.start + round((3 * (i // 3) + .4 + .75 * (i % 3)) * self.period)
        mixed = self.verify(rows)
        self.assertEqual(mixed["quarterSecondPulseCounts"], reference["quarterSecondPulseCounts"])
        self.assertFalse(mixed["fixedPeriodVerified"])

    def test_a_scheduler_vote_alone_or_a_mixed_rate_cannot_prove_three_seconds_at_fixed_hz(self):
        rows = self.capture()
        cases = {
            "no hardware events": [r for r in rows if r["kind"]!="pulse"],
            "no scheduler events": [r for r in rows if r["kind"]!="scheduler"],
            "one presented frame targeted 60 Hz": [*rows[:-1],dict(rows[-1],value="NextFrameInterval 60_Hz")],
            "intermediate scheduler change": [*rows,dict(rows[13], label="renderRate 60.00 Hz")],
            "sparse half-window": [r for r in rows if r["kind"]!="pulse" or r["ts"]>self.start+1_500_000_000],
            "duplicate edge": [dict(r,value=0) if r["kind"]=="pulse" else r for r in rows],
            "missing hardware interval": [r for r in rows if r["kind"]!="pulse" or not self.start+200_000_000<r["ts"]<self.start+400_000_000],
        }
        for name, sample in cases.items():
            with self.subTest(name=name):
                self.assertFalse(self.verify(sample)["fixedPeriodVerified"])


if __name__ == "__main__":
    unittest.main()
