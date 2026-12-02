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

            def run():
                return subprocess.run(
                    [sys.executable, "-B", str(runner), str(root)], capture_output=True, text=True
                )

            self.assertNotEqual(run().returncode, 0)
            (root / "test_first.py").write_text(
                "from pathlib import Path\nimport unittest\nclass First(unittest.TestCase):\n"
                "    def test_first(self): Path(__file__).with_name('visited').write_text('first', encoding='utf-8')\n",
                encoding="utf-8"
            )
            success = run()
            self.assertEqual(success.returncode, 0, success.stderr)
            self.assertEqual((root / "visited").read_text(encoding="utf-8"), "first")

            nested = root / "nested"
            nested.mkdir()
            extra = nested / "test_added.py"
            extra.write_text(
                "import unittest\nclass Added(unittest.TestCase):\n"
                "    def test_added(self): self.fail('added case ran')\n", encoding="utf-8"
            )
            failure = run()
            self.assertNotEqual(failure.returncode, 0)
            self.assertIn("added case ran", failure.stderr)

            extra.write_text("import unittest\n", encoding="utf-8")
            empty = run()
            self.assertNotEqual(empty.returncode, 0)
            self.assertIn(f"No unittest cases discovered in {extra}", empty.stderr)

            extra.write_text(
                "import unittest\nclass Skipped(unittest.TestCase):\n"
                "    @classmethod\n    def setUpClass(cls): raise unittest.SkipTest('fixture unavailable')\n"
                "    def test_setup(self): self.fail('never runs')\n", encoding="utf-8"
            )
            skipped = run()
            self.assertNotEqual(skipped.returncode, 0)
            self.assertIn(f"No unittest cases ran in {extra}", skipped.stderr)

            extra.write_text(
                "import unittest\nclass Partial(unittest.TestCase):\n"
                "    def test_subcases(self):\n"
                "        with self.subTest(case='optional'): self.skipTest('fixture unavailable')\n"
                "        with self.subTest(case='portable'): self.assertEqual(__name__, 'nested.test_added')\n",
                encoding="utf-8"
            )
            partial = run()
            self.assertEqual(partial.returncode, 0, partial.stderr)


if __name__ == "__main__":
    unittest.main()
