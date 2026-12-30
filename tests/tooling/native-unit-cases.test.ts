// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { globSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporaryDirectory';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  androidInstrumentationCases,
  beginNativeTestReportRun,
  junitSourceCases,
  nativeTestTasks,
  nativeUnitTestCases,
  selectedAndroidInstrumentationCases,
  verifyNativeTestReports
} from '../../scripts/native-test-plan.mjs';

const owner = 'fixture.KotlinTest';
const plan = { sourceRoots: ['src'], excludedSourceDirs: ['otherTask'] };
const kotlin = { sourceRoots: ['src/kotlin'] };
const videoSources = 'tests/androidTest/expo-video/java';
const videoOwner = 'expo.modules.video.ReaderPlaybackInstrumentedTest';
let root: string;
let reports: string;
let run: ReturnType<typeof beginNativeTestReportRun>;

beforeEach(() => {
  root = temporaryDirectory('native-junit-methods-');
  reports = join(root, 'reports');
  run = beginNativeTestReportRun(reports);
  mkdirSync(join(root, 'src/otherTask'), { recursive: true });
  mkdirSync(join(root, 'src/kotlin'));
  writeFileSync(
    join(root, 'src/kotlin/Behaviors.kt'),
    [
      'package fixture',
      '@Config(sdk = [29, 35,])',
      'class KotlinTest {',
      '  /* @Test fun fake() {} */',
      '  val example = "@Test fun bogus() {}"',
      '  @Test fun loads() {}',
      '  @org.junit.Test',
      '  @Config(sdk = [35])',
      '  fun `restores state`() {}',
      '}'
    ].join('\n')
  );
  writeFileSync(
    join(root, 'src/JavaTest.java'),
    ['package fixture;', 'public class JavaTest {', '  @org.junit.Test', '  public void records() {}', '}'].join('\n')
  );
  writeFileSync(
    join(root, 'src/otherTask/SeparateTest.kt'),
    'package fixture\nclass SeparateTest { @Test fun ignoredByThisTask() {} }'
  );
});

function writeKotlinReport(methods: string[]) {
  const rows = methods.map((method) => `<testcase classname="${owner}" name="${method}"/>`);
  writeFileSync(
    join(reports, 'TEST.xml'),
    `<testsuite name="${owner}" tests="${methods.length}">${rows.join('')}</testsuite>`
  );
}

describe('JVM source methods and Gradle execution reports', () => {
  it('assigns every JVM test to a single Gradle task, including library overlays', () => {
    const project = process.cwd();
    const files = globSync(
      [
        'tests/androidUnit/**/*.{kt,java}',
        'tests/native/**/*.{kt,java}',
        'modules/*/android/src/{test,testShared}/{java,kotlin}/**/*.{kt,java}'
      ],
      { exclude: ['tests/native/reanimated-settlement/**'] }
    );
    const declared = files.flatMap((file) => junitSourceCases(readFileSync(file, 'utf8'), file));
    const plans = Object.values(nativeTestTasks);
    expect(plans.flatMap((task) => nativeUnitTestCases(project, task)).sort()).toEqual(declared.sort());
    for (const entry of readdirSync('tests/androidUnit', { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const suite = 'tests/androidUnit/' + entry.name;
      const owners = plans.filter((task) => task.sourceRoots.includes(suite));
      expect(owners, suite).toHaveLength(1);
      expect(owners[0].related(suite + '/new.kt')).toBe(true);
      expect(owners[0].related('tests/androidUnit/dependencies.gradle')).toBe(true);
    }
  });

  it('requires all methods after screens tests move into one renamed class, only in the screens task', () => {
    const directory = join(root, 'tests/native/screens');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'UnifiedTest.kt'),
      'package fixture\nclass UnifiedTest { @Test fun pop() {} @Test fun retain() {} }'
    );
    writeFileSync(join(directory, '../AppTest.kt'), 'package fixture\nclass AppTest { @Test fun tap() {} }');
    const screens = nativeUnitTestCases(root, nativeTestTasks[':react-native-screens:testDebugUnitTest']);
    expect(screens).toEqual(['fixture.UnifiedTest#pop', 'fixture.UnifiedTest#retain']);
    expect(nativeUnitTestCases(root, nativeTestTasks[':app:testReleaseUnitTest'])).toEqual(['fixture.AppTest#tap']);
  });

  it('discovers Java and Kotlin methods in the selected source set, including a newly added class', () => {
    expect(nativeUnitTestCases(root, plan).sort()).toEqual([
      'fixture.JavaTest#records',
      'fixture.KotlinTest#loads',
      'fixture.KotlinTest#loads[29]',
      'fixture.KotlinTest#restores state'
    ]);
  });

  it('keeps tests between Kotlin raw strings that end in a literal quote', () => {
    const source = `package fixture
      class KotlinTest {
        val action = Regex("""action="([^"]+)"""")
        @Test fun followsRedirect() {}
        val example = """@Test fun fake() {} "quoted""""
        @Test fun uploadsOnce() {}
      }`;
    expect(junitSourceCases(source, 'KotlinTest.kt')).toEqual([`${owner}#followsRedirect`, `${owner}#uploadsOnce`]);
  });

  it('accepts the selected class when its method and SDK executions are present', () => {
    writeKotlinReport(['loads[29]', 'loads', 'restores state']);
    expect(verifyNativeTestReports(reports, run, nativeUnitTestCases(root, kotlin))).toBe(3);
  });

  it.each([
    { state: 'executed', skipped: 0, body: '' },
    { state: 'skipped', skipped: 1, body: '<skipped/>' }
  ])('rejects an extra $state method even if the expected class and method both ran', ({ skipped, body }) => {
    writeKotlinReport(['loads[29]', 'loads', 'restores state']);
    writeFileSync(
      join(reports, 'TEST-other.xml'),
      `<testsuite name="unselected.Other" tests="1" skipped="${skipped}"><testcase classname="unselected.Other" name="elsewhere">${body}</testcase></testsuite>`
    );
    const expected = nativeUnitTestCases(root, kotlin);
    expect(() => verifyNativeTestReports(reports, run, [owner])).toThrow(owner);
    expect(() => verifyNativeTestReports(reports, run, [`${owner}#loads`])).toThrow('Unexpected');
    expect(() => verifyNativeTestReports(reports, run, expected)).toThrow('unselected.Other#elsewhere');
  });

  it.each([
    { methods: ['loads', 'loads[29]'], missing: 'restores state' },
    { methods: ['loads', 'restores state'], missing: 'loads[29]' },
    { methods: ['loads', 'loads[34]', 'restores state'], missing: 'loads[29]' },
    { methods: ['loads[29]', 'restores state'], missing: 'loads' }
  ])('rejects the reported methods $methods when $missing is missing', ({ methods, missing }) => {
    writeKotlinReport(methods);
    expect(() => verifyNativeTestReports(reports, run, nativeUnitTestCases(root, kotlin))).toThrow(
      `${owner}#${missing} (`
    );
  });

  it('refuses an empty task, an empty test file among valid tests and duplicate methods', () => {
    const directory = join(root, 'src/empty');
    mkdirSync(directory);
    writeFileSync(join(directory, 'Helper.kt'), 'class Helper {}');
    expect(() => nativeUnitTestCases(root, { sourceRoots: ['src/empty'] })).toThrow('No JUnit cases');
    const file = join(directory, 'LostTest.kt');
    writeFileSync(file, 'class LostTest { /* @Test fun skipped() {} */ }');
    expect(() => nativeUnitTestCases(root, plan)).toThrow('LostTest.kt');
    writeFileSync(file, 'package fixture\nclass KotlinTest { @Test fun loads() {} }');
    expect(() => nativeUnitTestCases(root, plan)).toThrow('Duplicate JUnit source case: fixture.KotlinTest#loads');
  });
});

it('requires every video test even when a partial instrumentation run reports success', () => {
  const declared = androidInstrumentationCases(videoSources);
  const methods = selectedAndroidInstrumentationCases(declared, videoOwner);
  expect(methods).toEqual(declared);
  const verify = (executed: string[]) => {
    const frames = executed.flatMap((id) => {
      const [classname, method] = id.split('#');
      const fields = [`INSTRUMENTATION_STATUS: class=${classname}`, `INSTRUMENTATION_STATUS: test=${method}`];
      return [...fields, 'INSTRUMENTATION_STATUS_CODE: 1', ...fields, 'INSTRUMENTATION_STATUS_CODE: 0'];
    });
    return spawnSync(process.execPath, ['scripts/verify-android-instrumentation.mjs', videoSources, videoOwner], {
      encoding: 'utf8',
      input: [...frames, `OK (${executed.length} tests)`, 'INSTRUMENTATION_CODE: -1'].join('\r\n')
    });
  };
  const complete = verify(methods);
  expect(complete.status, complete.stderr).toBe(0);
  const partial = verify(methods.slice(1));
  expect(partial.status).not.toBe(0);
  expect(partial.stderr).toContain(`${methods.length - 1}/${methods.length} methods`);
});
