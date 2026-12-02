import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "performance"))
from android_hermes_return_windows import pair_window


class HermesFrameWindowTest(unittest.TestCase):
    def test_joins_only_samples_between_the_accepted_input_and_presentation(self):
        measurement = {"keyDownUptimeMs": 1000, "keyUpUptimeMs": 1001, "injectionCompletedMs": 2,
                       "bootMinusMonotonicNs": [100_000_000, 100_010_000],
                       "samples": [{"afterBackMs": t, "stack": ["path"]} for t in (0, 1.1, 2, 49.999, 52)]}
        frame = {"inputs": 1, "back_ns": 1_101_105_000, "trace_end": 3_000_000_000, "token": 12,
                 "app_duration": 1_000_000, "app_type": "On-time Present", "display_type": "On-time Present",
                 "display_matches": 1, "shown": 1_150_000_000, "app_start": 1_102_000_000}
        result = pair_window(measurement, [frame])
        self.assertEqual(result["presentMs"], 48.895)
        self.assertEqual(result["mappedSamples"], 1)
        self.assertEqual(result["samples"][0]["afterBackMs"], 2)
        self.assertEqual(result["boundaryUncertainSamples"], 2)
        for bad in ({**frame, "inputs": 2}, {**frame, "back_ns": 1_141_000_000}, {**frame, "display_matches": 2}):
            self.assertFalse(pair_window(measurement, [bad])["known"])
        pending = copy.copy(frame)
        pending.update(token=13, app_duration=-1)
        self.assertFalse(pair_window(measurement, [frame, pending])["known"])


if __name__ == "__main__":
    unittest.main()
