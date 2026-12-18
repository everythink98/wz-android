// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeTestTasks } from '../../scripts/native-test-plan.mjs';

const serial = 'emulator-5594';
const legacy = 'WZ_ForumSelection_Test_API35';
const shared = 'WZ_Performance_Isolated_20261201';
const fixture = 'expo.modules.forumcontentselection.test';
const reader = 'com.wz.reader';
const apk = Buffer.from('new signed instrumentation build');
const hash = createHash('sha256').update(apk).digest('hex');
const unitOwners = nativeTestTasks[':forum-content-selection:testDebugUnitTest'].classes;
const originalArgv = process.argv;

interface Scenario {
  mode?: 'unit' | 'instrumented' | 'related';
  avd?: string;
  sdk?: string;
  missingBefore?: boolean;
  lostAfter?: boolean;
  changedUid?: boolean;
  changedInstallTime?: boolean;
  wrongApk?: boolean;
  readerAbsent?: boolean;
  readerChanged?: boolean;
  gradleFails?: boolean;
  incompleteXml?: boolean;
}

function runFixture(options: Scenario = {}) {
  const related = options.mode === 'related';
  const unit = options.mode === 'unit' || related;
  const owners = unit ? unitOwners : ['example.SelectionTest'];
  let built = false;
  const exec = vi.fn((command: string, args: string[], _options: { env?: NodeJS.ProcessEnv }) => {
    if (related && command === 'git') return 'modules/forum-content-selection/android/src/main/renamed.kt';
    if (command !== 'adb') throw Error('Unexpected process');
    if (args[0] === 'devices') return `List of devices attached\nemulator-5556\tdevice\n${serial}\tdevice\n`;
    if (args[0] !== '-s' || args[1] !== serial) throw Error('Unexpected device');
    const requested = args.slice(2).join(' ');
    if (requested === 'emu avd name') return `${options.avd ?? legacy}\nOK`;
    if (requested === 'shell getprop ro.build.version.sdk') return options.sdk ?? '35';
    if (requested === 'shell pm list packages -u') {
      return `package:android\npackage:${fixture}\n` + (options.readerAbsent ? '' : `package:${reader}\n`);
    }
    const testPackage = requested.includes(fixture);
    if (requested.startsWith('shell dumpsys package ')) {
      if (testPackage && ((!built && options.missingBefore) || (built && options.lostAfter))) return '';
      const uid = built && testPackage && options.changedUid ? '10999' : testPackage ? '10123' : '10456';
      const installed = built && testPackage && options.changedInstallTime ? 'new install' : 'first install';
      return `appId=${uid}\nfirstInstallTime=${installed}\nUser 0: installed=true\n`;
    }
    if (requested.startsWith('shell pm path ')) return `package:/data/app/${testPackage ? fixture : reader}/base.apk`;
    if (requested.startsWith('shell sha256sum ')) {
      if (testPackage) return !built ? 'a'.repeat(64) : options.wrongApk ? 'b'.repeat(64) : hash;
      return built && options.readerChanged ? 'e'.repeat(64) : 'd'.repeat(64);
    }
    throw Error(`Unexpected device command: ${requested}`);
  });
  const gradle = vi.fn((_file: string, _args: string[], _options: { env: Record<string, string> }) => {
    built = true;
    return options.gradleFails ? { status: null, error: Error('fixture Gradle failure') } : { status: 0 };
  });
  const rows = owners.map((name) => `<testcase classname="${name}" name="retainsRange"/>`);
  if (options.incompleteXml) rows[0] = '<testcase classname="other.Selection" name="unrelated"/>';
  const xml = `<testsuite name="Selection" tests="${rows.length}">${rows.join('')}</testsuite>`;
  const source = owners.map((name) => `class ${name.split('.').at(-1)} { @Test fun retainsRange() {} }`).join('\n');
  vi.resetModules();
  vi.doMock('node:child_process', () => ({ execFileSync: exec, spawnSync: gradle }));
  vi.doMock('node:fs', async (importOriginal) => ({
    ...(await importOriginal<typeof import('node:fs')>()),
    mkdirSync: vi.fn(),
    mkdtempSync: (prefix: string) => prefix + 'fixture',
    rmdirSync: vi.fn(),
    existsSync: () => true,
    statSync: () => ({ mtimeMs: Date.now() }),
    readdirSync: (directory: string) =>
      directory.replaceAll('\\', '/').endsWith('/java')
        ? ['Selection.kt']
        : gradle.mock.calls.length
          ? ['TEST.xml']
          : [],
    readFileSync: (name: string) => {
      if (name.endsWith('Selection.kt')) return `package ${owners[0].slice(0, owners[0].lastIndexOf('.'))}\n${source}`;
      if (name.endsWith('TEST.xml')) return xml;
      if (name.endsWith('forum-content-selection-debug-androidTest.apk')) return apk;
      throw Error(`Unexpected fixture read: ${name}`);
    }
  }));
  vi.stubEnv('ANDROID_SERIAL', serial);
  process.argv = related
    ? [process.execPath, 'scripts/run-related-native-tests.mjs', '--base', 'fixture']
    : [process.execPath, 'scripts/run-forum-selection-native-tests.mjs', options.mode ?? 'instrumented'];
  const completed = related
    ? import('../../scripts/run-related-native-tests.mjs')
    : import('../../scripts/run-forum-selection-native-tests.mjs');
  return { exec, gradle, completed };
}

afterEach(() => {
  process.argv = originalArgv;
  vi.unstubAllEnvs();
  vi.doUnmock('node:child_process');
  vi.doUnmock('node:fs');
  vi.resetModules();
});

describe('forum selection native CLI', () => {
  it.each(['unit', 'instrumented', 'related'] as const)(
    'keeps signing inputs out of every %s native test subprocess (RELEASE-01)',
    async (mode) => {
      vi.stubEnv('WZ_ANDROID_KEY_PASSWORD', 'fixture');
      vi.stubEnv('ORG_GRADLE_PROJECT_WZ_ANDROID_KEYSTORE_PATH', 'fixture');
      vi.stubEnv('JAVA_TOOL_OPTIONS', '-Dorg.gradle.project.WZ_ANDROID_KEY_ALIAS=fixture');
      vi.stubEnv('JAVA_OPTS', '-Xmx1g');
      const { exec, gradle, completed } = runFixture({ mode });
      await completed;
      expect(gradle).toHaveBeenCalledOnce();
      if (mode !== 'unit') expect(exec.mock.calls.length).toBeGreaterThan(0);
      for (const [, , options] of [...gradle.mock.calls, ...exec.mock.calls]) {
        const env = options.env ?? process.env;
        expect(env.WZ_ANDROID_KEY_PASSWORD).toBeUndefined();
        expect(env.ORG_GRADLE_PROJECT_WZ_ANDROID_KEYSTORE_PATH).toBeUndefined();
        expect(env.JAVA_TOOL_OPTIONS).toBeUndefined();
        expect(env.JAVA_OPTS).toBe('-Xmx1g');
      }
    }
  );
  it('pins Gradle to the selected emulator and disables both incompatible-package removal and final uninstall', async () => {
    const { gradle, completed } = runFixture({ readerAbsent: true });
    await completed;
    expect(gradle).toHaveBeenCalledOnce();
    expect(gradle.mock.calls[0][1]).toEqual(
      expect.arrayContaining([
        ':forum-content-selection:connectedDebugAndroidTest',
        '-Pandroid.experimental.testOptions.uninstallIncompatibleApks=false',
        '-Pandroid.injected.androidTest.leaveApksInstalledAfterRun=true'
      ])
    );
    expect(gradle.mock.calls[0][2].env.ANDROID_SERIAL).toBe(serial);
  });
  it.each([
    [{ sdk: '34', avd: legacy }, 'API 35'],
    [{ sdk: '34', avd: shared }, 'API 35'],
    [{ missingBefore: true }, 'firstInstallTime']
  ] as const)('stops before starting Gradle on an ineligible device %j', async (options, error) => {
    const { completed, gradle } = runFixture(options);
    await expect(completed).rejects.toThrow(error);
    expect(gradle).not.toHaveBeenCalled();
  });
  it.each([
    [{ lostAfter: true }, 'firstInstallTime'],
    [{ changedUid: true }, 'UID / firstInstallTime'],
    [{ changedInstallTime: true, gradleFails: true }, 'UID / firstInstallTime'],
    [{ wrongApk: true }, 'does not match the instrumentation APK'],
    [{ readerChanged: true }, 'com.wz.reader'],
    [{ incompleteXml: true }, 'example.SelectionTest#retainsRange'],
    [{ gradleFails: true }, 'fixture Gradle failure']
  ] as const)('reports post-run identity, Gradle and method failures %j', async (options, error) => {
    const { completed, gradle } = runFixture(options);
    await expect(completed).rejects.toThrow(error);
    expect(gradle).toHaveBeenCalledOnce();
  });
  it('runs the JVM unit entry with its own reports and no device access', async () => {
    const { completed, exec, gradle } = runFixture({ mode: 'unit' });
    await completed;
    expect(exec).not.toHaveBeenCalled();
    expect(gradle.mock.calls[0][1]).toEqual([':forum-content-selection:testDebugUnitTest', '--rerun', '--no-daemon']);
  });
});
