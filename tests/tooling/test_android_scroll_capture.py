from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "performance"))
import capture_android_scroll_pixels as capture


class ScrollCaptureTests(unittest.TestCase):
    def test_adb_keeps_device_and_trust_settings_without_build_overrides(self):
        adb_env = {
            "Path": "tools", "SystemRoot": "windows", "HOME": "home", "TEMP": "tmp",
            "ANDROID_HOME": "sdk", "ANDROID_USER_HOME": "settings", "ANDROID_SERIAL": "default",
            "ADB_SERVER_SOCKET": "tcp:localhost:5038", "ADB_VENDOR_KEYS": "test-keys",
        }
        inherited = {
            **adb_env, "ENTRY_FILE": "other", "ORG_GRADLE_PROJECT_EXPO_PUBLIC_USE_RN_FETCH": "0",
            "JAVA_TOOL_OPTIONS": "-DENTRY_FILE=other", "WZ_ANDROID_KEY_ALIAS": "test-only",
        }
        argv = ["capture", "clip.json", "--serial", "selected", "--apk-sha256", "a" * 64, "--hz", "90"]
        with (
            patch.object(sys, "argv", argv),
            patch("os.environ", inherited),
            patch.object(Path, "exists", return_value=False),
            patch.object(subprocess, "check_output", side_effect=subprocess.TimeoutExpired("adb", 40)) as run,
        ):
            with self.assertRaises(subprocess.TimeoutExpired):
                capture.main()
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0], ["adb", "-s", "selected", "shell", "pm", "path", "com.wz.reader"])
        self.assertEqual(run.call_args.kwargs.get("env", inherited), adb_env)


if __name__ == "__main__":
    unittest.main()
