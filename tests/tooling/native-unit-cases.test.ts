// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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
const plan = { sourceRoots: ['src'], excludedSourceDirs: ['otherTask'], classes: ['fixture.JavaTest'], args: [] };
const selected = { ...plan, args: ['--tests', owner] };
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
  writeFileSync(
    join(root, 'src/Behaviors.kt'),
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
  it('runs every dependency JVM test in its owning library without relying on installed source copies', () => {
    const project = process.cwd();
    const suites = join(project, 'tests/androidUnit');
    const plans = Object.values(nativeTestTasks);
    for (const entry of readdirSync(suites, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const suite = 'tests/androidUnit/' + entry.name;
      const owners = plans.filter((task) => task.sourceRoots.includes(suite));
      expect(owners, suite).toHaveLength(1);
      const plan = owners[0]!;
      const declared = readdirSync(join(project, suite), { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.kt') || file.endsWith('.java'))
        .flatMap((file) => junitSourceCases(readFileSync(join(project, suite, file), 'utf8'), file));
      expect(declared.length, suite).toBeGreaterThan(0);
      expect(nativeUnitTestCases(project, plan).sort()).toEqual(declared.sort());
      expect(plan.related(suite + '/new.kt')).toBe(true);
      expect(plan.related('tests/androidUnit/dependencies.gradle')).toBe(true);
    }
  });
  it('keeps native tests out of dependency patches', () => {
    for (const patch of readdirSync('patches').filter((file) => file.endsWith('.patch'))) {
      const stats = execFileSync('git', ['apply', '--numstat', '-z', join('patches', patch)], { encoding: 'utf8' });
      const paths = stats
        .split('\0')
        .map((stat) => stat.split('\t')[2])
        .filter(Boolean);
      expect(
        paths.filter((file) => file.includes('/src/test/') || file.includes('/src/androidTest/')),
        patch
      ).toEqual([]);
    }
  });
  it('discovers Java and Kotlin methods in the selected source set, including a newly added class', () => {
    expect(nativeUnitTestCases(root, plan).sort()).toEqual([
      'fixture.JavaTest#records',
      'fixture.KotlinTest#loads',
      'fixture.KotlinTest#loads[29]',
      'fixture.KotlinTest#restores state'
    ]);
  });

  it('accepts the selected class when its method and SDK executions are present', () => {
    writeKotlinReport(['loads[29]', 'loads', 'restores state']);
    expect(verifyNativeTestReports(reports, run, nativeUnitTestCases(root, selected))).toBe(3);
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
    const expected = nativeUnitTestCases(root, selected);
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
    expect(() => verifyNativeTestReports(reports, run, nativeUnitTestCases(root, selected))).toThrow(
      `${owner}#${missing} (`
    );
  });

  it('rejects a Gradle test filter with no matching declarations', () => {
    expect(() => nativeUnitTestCases(root, { ...plan, args: ['--tests', 'fixture.DeletedTest'] })).toThrow(
      'fixture.DeletedTest'
    );
  });
});

it('requires every video test even when a partial instrumentation run reports success', () => {
  const declared = androidInstrumentationCases(videoSources);
  const methods = selectedAndroidInstrumentationCases(declared, videoOwner);
  expect(methods).toEqual(declared);
  expect(methods.length).toBeGreaterThan(1);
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
