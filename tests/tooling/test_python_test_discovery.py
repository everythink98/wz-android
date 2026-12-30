from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


class PythonTestDiscoveryTests(unittest.TestCase):
    def test_each_matching_file_must_run_cases(self):
        runner = Path(__file__).resolve().parents[2] / "scripts" / "run-python-tests.py"
        with TemporaryDirectory() as temporary:
            root = Path(temporary)

            def run(error=None):
                result = subprocess.run(
                    [sys.executable, "-B", str(runner), str(root)], capture_output=True, text=True
                )
                if error:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(error, result.stderr)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)

            run("No Python test files")
            suite = "import unittest\nclass Cases(unittest.TestCase):\n"
            (root / "test_first.py").write_text(suite + "    def test_first(self): pass\n", encoding="utf-8")
            run()

            extra = root / "nested" / "test_added.py"
            extra.parent.mkdir()
            for source, error in [
                ("", f"No unittest cases discovered in {extra}"),
                ("    def test_added(self): self.fail('added case ran')\n", "added case ran"),
                (
                    "    @classmethod\n    def setUpClass(cls): raise unittest.SkipTest('unavailable')\n"
                    "    def test_setup(self): pass\n",
                    f"No unittest cases ran in {extra}",
                ),
                (
                    "    def test_subcases(self):\n"
                    "        with self.subTest(case='optional'): self.skipTest('unavailable')\n"
                    "        with self.subTest(case='portable'): self.assertEqual(__name__, 'nested.test_added')\n",
                    None,
                ),
            ]:
                with self.subTest(error=error):
                    extra.write_text(suite + source if source else "", encoding="utf-8")
                    run(error)


if __name__ == "__main__":
    unittest.main()
