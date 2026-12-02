// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  androidInstrumentationCases,
  junitSourceCases,
  nativeTestTasks,
  nativeUnitTestCases,
  selectedAndroidInstrumentationCases,
  verifyNativeTestReports
} from '../../scripts/native-test-plan.mjs';

const owner = 'fixture.KotlinTest';
const plan = { sourceRoots: ['src'], excludedSourceDirs: ['otherTask'], classes: ['fixture.JavaTest'], args: [] };
const selected = { ...plan, args: ['--tests', owner] };
const videoSources = 'node_modules/expo-video/android/src/androidTest/java';
const videoOwner = 'expo.modules.video.ReaderPlaybackInstrumentedTest';
let root: string;
let reports: string;
let reportStart: number;

beforeEach(() => {
  reportStart = Date.now();
  root = mkdtempSync(join(tmpdir(), 'native-junit-methods-'));
  reports = join(root, 'reports');
  mkdirSync(reports);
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
afterEach(() => rmSync(root, { recursive: true, force: true }));

function writeKotlinReport(methods: string[]) {
  const rows = methods.map((method) => `<testcase classname="${owner}" name="${method}"/>`);
  writeFileSync(
    join(reports, 'TEST.xml'),
    `<testsuite name="${owner}" tests="${methods.length}">${rows.join('')}</testsuite>`
  );
}

describe('JVM source methods and Gradle execution reports', () => {
  it('includes every patched JVM or instrumentation method in its Gradle or device selection', () => {
    const project = process.cwd();
    const plans = Object.values(nativeTestTasks).filter((task) =>
      task.sourceRoots.some((source) => source.startsWith('node_modules/'))
    );
    const planned = new Set([
      ...plans.flatMap((task) => nativeUnitTestCases(project, task)),
      ...selectedAndroidInstrumentationCases(androidInstrumentationCases(videoSources), videoOwner)
    ]);
    const declared = new Set<string>();
    for (const patch of readdirSync(join(project, 'patches')).filter((file) => file.endsWith('.patch'))) {
      const patchFile = join(project, 'patches', patch);
      const files = [
        ...readFileSync(patchFile, 'utf8').matchAll(
          /^\+\+\+ b\/(.+\/src\/(?:test|androidTest)\/[^\r\n]+\.(?:kt|java))\r?$/gmu
        )
      ].map((match) => match[1]);
      if (!files.length) continue;
      execFileSync(
        'git',
        [
          'apply',
          '--reverse',
          '--check',
          '--whitespace=nowarn',
          ...files.map((file) => `--include=${file}`),
          patchFile
        ],
        { cwd: project }
      );
      for (const file of files) {
        for (const id of junitSourceCases(readFileSync(join(project, file), 'utf8'), file)) declared.add(id);
      }
    }
    expect(declared.size).toBeGreaterThan(0);
    expect([...declared].filter((id) => !planned.has(id))).toEqual([]);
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
    expect(
      verifyNativeTestReports(reports, reportStart, nativeUnitTestCases(root, selected), { exactCases: true })
    ).toBe(3);
  });

  it.each([
    { state: 'executed', skipped: 0, body: '', executed: 4 },
    { state: 'skipped', skipped: 1, body: '<skipped/>', executed: 3 }
  ])(
    'rejects an extra $state method in a complete manifest and permits it for subset checks',
    ({ skipped, body, executed }) => {
      writeKotlinReport(['loads[29]', 'loads', 'restores state']);
      writeFileSync(
        join(reports, 'TEST-other.xml'),
        `<testsuite name="unselected.Other" tests="1" skipped="${skipped}"><testcase classname="unselected.Other" name="elsewhere">${body}</testcase></testsuite>`
      );
      const expected = nativeUnitTestCases(root, selected);
      const now = reportStart;
      expect(verifyNativeTestReports(reports, now, [owner])).toBe(executed);
      expect(verifyNativeTestReports(reports, now, [`${owner}#loads`])).toBe(executed);
      expect(() => verifyNativeTestReports(reports, now, expected, { exactCases: true })).toThrow(
        'unselected.Other#elsewhere'
      );
    }
  );

  it.each([
    { methods: ['loads', 'loads[29]'], missing: 'restores state' },
    { methods: ['loads', 'restores state'], missing: 'loads[29]' },
    { methods: ['loads', 'loads[34]', 'restores state'], missing: 'loads[29]' },
    { methods: ['loads[29]', 'restores state'], missing: 'loads' }
  ])('rejects the reported methods $methods when $missing is missing', ({ methods, missing }) => {
    writeKotlinReport(methods);
    expect(() =>
      verifyNativeTestReports(reports, reportStart, nativeUnitTestCases(root, selected), { exactCases: true })
    ).toThrow(`${owner}#${missing} (`);
  });

  it('rejects a Gradle test filter with no matching declarations', () => {
    expect(() => nativeUnitTestCases(root, { ...plan, args: ['--tests', 'fixture.DeletedTest'] })).toThrow(
      'fixture.DeletedTest'
    );
  });
});

it('verifies every patched video method even when a partial instrumentation run reports success', () => {
  const methods = selectedAndroidInstrumentationCases(androidInstrumentationCases(videoSources), videoOwner);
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
