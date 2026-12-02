from pathlib import Path
import sys
import unittest


class ToolingTestResult(unittest.TextTestResult):
    passed = False

    def addSuccess(self, test):
        self.passed = True
        super().addSuccess(test)

    def addSubTest(self, test, subtest, err):
        if err is None:
            self.passed = True
        super().addSubTest(test, subtest, err)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Provide the Python test directory")
    directory = Path(sys.argv[1]).resolve()
    files = sorted(directory.rglob("test_*.py"))
    if not files:
        sys.exit(f"No Python test files found in {directory}")

    sys.path.insert(0, str(directory))
    runner = unittest.TextTestRunner(verbosity=2, resultclass=ToolingTestResult)
    for file in files:
        name = ".".join(file.relative_to(directory).with_suffix("").parts)
        suite = unittest.defaultTestLoader.loadTestsFromName(name)
        if not suite.countTestCases():
            sys.exit(f"No unittest cases discovered in {file}")
        result = runner.run(suite)
        if not result.wasSuccessful():
            sys.exit(1)
        if not result.passed and not result.expectedFailures:
            sys.exit(f"No unittest cases ran in {file}")
