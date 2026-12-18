import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nativeTestTasks } from '../../scripts/native-test-plan.mjs';
import {
  RELEASE_REQUIRED_TRACKED_INPUTS,
  assertCleanReleaseCheckout,
  assertReleaseNodeVersion,
  assertTrackedReleaseInputs,
  parseJavaVersionOutput,
  releaseEnvironment,
  resolveReleaseKeystorePath,
  restorePackageJsonAfterPrebuild,
  runReleaseBuildStages,
  signingReleaseChildEnv,
  unsignedReleaseChildEnv
} from '../../scripts/release-environment.mjs';

const temporaryProjects: string[] = [];
const nodeRequire = createRequire(import.meta.url);
const { singleApkSignerSha256 } = nodeRequire('../../scripts/apk-signing.cjs') as {
  singleApkSignerSha256: (output: string) => string;
};

function createReleaseProject() {
  const project = mkdtempSync(path.join(tmpdir(), 'wz-release-signing-'));
  temporaryProjects.push(project);
  return project;
}

afterEach(() => {
  for (const project of temporaryProjects.splice(0)) {
    rmSync(project, { recursive: true, force: true });
  }
});

const signing = {
  WZ_ANDROID_KEYSTORE_PATH: 'signing/release.jks',
  WZ_ANDROID_KEYSTORE_PASSWORD: 'store-secret',
  WZ_ANDROID_KEY_ALIAS: 'release-key',
  WZ_ANDROID_KEY_PASSWORD: 'key-secret'
};

function writeAppTestSources(root: string) {
  const directory = path.join(root, 'tests/native');
  mkdirSync(directory, { recursive: true });
  for (const owner of nativeTestTasks[':app:testReleaseUnitTest'].classes) {
    const name = owner.split('.').at(-1)!;
    const pkg = owner.slice(0, -(name.length + 1));
    writeFileSync(
      path.join(directory, `${name}.kt`),
      `package ${pkg}\nclass ${name} {\n@Test fun behavior() {}\n@Test fun recovery() {}\n}`
    );
  }
}

function writeAppTestReports(androidDir: string) {
  const plan = nativeTestTasks[':app:testReleaseUnitTest'];
  const directory = path.resolve(androidDir, '..', plan.reports);
  mkdirSync(directory, { recursive: true });
  for (const name of plan.classes) {
    writeFileSync(
      path.join(directory, `TEST-${name}.xml`),
      `<testsuite name="${name}" tests="2"><testcase classname="${name}" name="behavior"/><testcase classname="${name}" name="recovery"/></testsuite>`
    );
  }
  return directory;
}

describe('Java version provenance', () => {
  it.each([
    [
      'OpenJDK',
      'Picked up JAVA_TOOL_OPTIONS: -DwzReviewMarker=manifest-probe\nopenjdk version "17.0.12" 2024-07-16 LTS\nOpenJDK Runtime Environment',
      'openjdk version "17.0.12" 2024-07-16 LTS'
    ],
    [
      'Oracle',
      'JDK_JAVA_OPTIONS: -DwzReviewMarker=manifest-probe\njava version "21.0.4" 2024-07-16 LTS\nPicked up JAVA_TOOL_OPTIONS: -Dafter=true',
      'java version "21.0.4" 2024-07-16 LTS'
    ]
  ])('accepts one complete %s version line regardless of surrounding output', (_name, output, expected) => {
    expect(parseJavaVersionOutput(output)).toBe(expected);
  });

  it.each([
    ['no version line', 'Picked up JAVA_TOOL_OPTIONS: -DwzReviewMarker=manifest-probe'],
    [
      'conflicting versions',
      'openjdk version "17.0.12" 2024-07-16 LTS\njava version "21.0.4" 2024-07-16 LTS\nwzReviewMarker=manifest-probe'
    ]
  ])('rejects %s without echoing raw output', (_condition, output) => {
    let message = '';
    try {
      parseJavaVersionOutput(output);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toBe('无法读取可信的 Java 版本。');
    expect(message).not.toContain('wzReviewMarker');
    expect(message).not.toContain('manifest-probe');
  });
});

describe('release environment boundary', () => {
  it.each(['JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'GRADLE_OPTS', 'JAVA_OPTS', 'DEFAULT_JVM_OPTS'])(
    'removes inherited signing overrides from %s without changing ordinary JVM options (RELEASE-01)',
    (option) => {
      const ordinary = { [option]: '-Xms128m -Dfile.encoding=UTF-8 -Dorg.gradle.project.unrelated=true' };
      expect(unsignedReleaseChildEnv(ordinary, {})).toEqual(ordinary);
      for (const key of Object.keys(signing)) {
        for (const value of [
          `-Dorg.gradle.project.${key}=fixture`,
          `-Xmx1g "-Dorg.gradle.project.${key}=mixed fixture"`,
          `-Dorg.gradle.jvmargs="-Dorg.gradle.project.${key}=nested"`
        ]) {
          const injected = { [option]: value, [option.toLowerCase()]: value };
          expect(unsignedReleaseChildEnv(injected, {})).toEqual({});
          expect(signingReleaseChildEnv(injected, signing)).toEqual(signing);
        }
      }
    }
  );

  it('removes Gradle project-property aliases of all signing inputs before every child (RELEASE-01)', () => {
    const overrides = Object.fromEntries(
      Object.keys(signing).flatMap((key) => {
        const property = `ORG_GRADLE_PROJECT_${key}`;
        return [
          [property, 'fixture'],
          [property.toLowerCase(), 'fixture']
        ];
      })
    );
    const keep = { PATH: 'tools', ORG_GRADLE_PROJECT_unrelated: 'ok' };
    const inherited = { ...keep, ...overrides, ...signing };
    expect(unsignedReleaseChildEnv(inherited, {})).toEqual(keep);
    expect(signingReleaseChildEnv(inherited, signing)).toEqual({ ...keep, ...signing });
  });

  it('loads only release allowlist values without mutating the inherited environment', () => {
    const inherited = {
      PATH: 'tools',
      ...signing,
      WZ_ANDROID_SMOKE_DEVICE: 'emulator-5554',
      UNRELATED_SECRET: 'must-not-load'
    };
    const file = [
      'WZ_ANDROID_KEYSTORE_PASSWORD=file-store-secret',
      'WZ_ANDROID_SMOKE_ABI=x86_64',
      'PATH=malicious-tools',
      'AWS_SECRET_ACCESS_KEY=must-not-load'
    ].join('\n');

    expect(releaseEnvironment(inherited, file)).toEqual({
      ...signing,
      WZ_ANDROID_KEYSTORE_PASSWORD: 'file-store-secret',
      WZ_ANDROID_SMOKE_DEVICE: 'emulator-5554',
      WZ_ANDROID_SMOKE_ABI: 'x86_64'
    });
    expect(inherited.PATH).toBe('tools');
    expect(inherited.WZ_ANDROID_KEYSTORE_PASSWORD).toBe('store-secret');
  });

  it('removes signing values from ordinary children and restores them only for signing', () => {
    const inherited = {
      PATH: 'tools',
      ...signing,
      WZ_ANDROID_SMOKE_DEVICE: 'emulator-5554'
    };
    const configured = releaseEnvironment(inherited, '');
    const ordinary = unsignedReleaseChildEnv(inherited, configured);
    const signingChild = signingReleaseChildEnv(ordinary, configured);

    expect(ordinary).toMatchObject({
      PATH: 'tools',
      WZ_ANDROID_SMOKE_DEVICE: 'emulator-5554'
    });
    for (const name of Object.keys(signing)) {
      expect(ordinary).not.toHaveProperty(name);
      expect(signingChild[name]).toBe(signing[name as keyof typeof signing]);
    }
  });

  it('removes mixed-case signing names from ordinary Windows child environments', () => {
    const ordinary = unsignedReleaseChildEnv(
      {
        PATH: 'tools',
        Wz_Android_KeyStore_Path: 'signing/release.jks',
        wz_android_keystore_password: 'store-secret',
        WZ_ANDROID_KEY_ALIAS: 'release-key',
        wZ_aNdRoId_KeY_pAsSwOrD: 'key-secret'
      },
      {}
    );

    const ordinaryNames = Object.keys(ordinary).map((name) => name.toUpperCase());
    for (const name of Object.keys(signing)) {
      expect(ordinaryNames).not.toContain(name);
    }
  });

  it.each([
    {
      name: 'default Expo ios addition',
      original: '{\r\n  "scripts": {\r\n    "android": "expo run:android"\r\n  }\r\n}\r\n',
      prebuilt: '{"scripts":{"android":"expo run:android","ios":"expo run:ios"}}',
      rejected: false
    },
    {
      name: 'unexpected ios addition',
      original: '{"scripts":{"android":"expo run:android"}}\n',
      prebuilt: '{"scripts":{"android":"expo run:android","ios":"custom ios command"}}',
      rejected: true
    },
    {
      name: 'unchanged existing ios script',
      original: '{"scripts":{"ios":"custom ios command"}}\n',
      prebuilt: '{"scripts":{"ios":"custom ios command"}}\n',
      rejected: false
    },
    {
      name: 'overwritten existing ios script',
      original: '{"scripts":{"ios":"custom ios command"}}\n',
      prebuilt: '{"scripts":{"ios":"expo run:ios"}}\n',
      rejected: true
    }
  ])('restores exact package bytes and validates $name', ({ original, prebuilt, rejected }) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'wz-release-package-'));
    const packageJsonPath = path.join(directory, 'package.json');
    writeFileSync(packageJsonPath, prebuilt);
    try {
      const restore = () => restorePackageJsonAfterPrebuild(packageJsonPath, original);
      if (rejected) expect(restore).toThrow('package.json');
      else expect(restore).not.toThrow();
      expect(readFileSync(packageJsonPath, 'utf8')).toBe(original);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it.each(['22.22.2', '22.23.0', '24.15.0', '24.22.1', '26.0.0', '26.12.1'])(
    'accepts supported stable Node %s for release',
    (version) => {
      expect(() => assertReleaseNodeVersion(version)).not.toThrow();
    }
  );

  it.each([
    '',
    '22',
    '22.22',
    'v24.22.1',
    '24.01.0',
    '24.0.0-rc.1',
    '26.12.1+custom',
    '24.0.0\n',
    '22.22.1',
    '22.21.99',
    '20.99.99',
    '21.99.99',
    '23.0.0',
    '24.0.0',
    '24.14.99',
    '25.2.1',
    '27.0.0'
  ])('rejects unsupported or malformed Node %j before release', (version) => {
    expect(() => assertReleaseNodeVersion(version)).toThrow('Node');
  });

  it('derives the allowed release Node range from engines.node rather than hardcoded versions', () => {
    expect(() => assertReleaseNodeVersion('28.1.0', '>=28.0.0 <29')).not.toThrow();
    expect(() => assertReleaseNodeVersion('24.15.0', '>=28.0.0 <29')).toThrow('>=28.0.0 <29');
    expect(() => assertReleaseNodeVersion('24.15.0', '')).toThrow('engines.node');
  });

  it('requires a clean checkout before release work', () => {
    expect(() => assertCleanReleaseCheckout('')).not.toThrow();
    expect(() => assertCleanReleaseCheckout(' M scripts/release-android.mjs')).toThrow('未提交改动');
  });

  it('fails when a required build or verification input is not tracked', () => {
    expect(() =>
      assertTrackedReleaseInputs(RELEASE_REQUIRED_TRACKED_INPUTS.join('\0'), RELEASE_REQUIRED_TRACKED_INPUTS)
    ).not.toThrow();
    expect(() =>
      assertTrackedReleaseInputs(
        RELEASE_REQUIRED_TRACKED_INPUTS.filter((file) => file !== '.env').join('\0'),
        RELEASE_REQUIRED_TRACKED_INPUTS
      )
    ).toThrow('.env');
  });

  it.each([
    { ENTRY_FILE: 'dev/forum-selection-proof/index.tsx' },
    { ENTRY_FILE: '' },
    { Entry_File: 'dev/visual-gallery/index.tsx' },
    { EXPO_OVERRIDE_METRO_CONFIG: 'dev/reader-storage-proof/metro.config.cjs' },
    { Expo_Override_Metro_Config: 'other-config.cjs' }
  ])(
    'runs unsigned validation and signed production builds without inherited development entries: %j',
    (entryOverride) => {
      const inherited = { PATH: 'tools', ...signing, ...entryOverride };
      const ordinary = unsignedReleaseChildEnv(inherited, {});
      const calls: { command: string; args: string[]; options: { cwd: string; env: Record<string, string> } }[] = [];
      const directory = mkdtempSync(path.join(tmpdir(), 'wz-release-stages-'));
      const androidDir = path.join(directory, 'android');
      try {
        writeAppTestSources(directory);
        runReleaseBuildStages({
          androidDir,
          appBuildDir: path.join(directory, 'isolated-app'),
          buildId: 'a'.repeat(32),
          builtAbis: ['arm64-v8a', 'x86_64'],
          ordinaryEnv: ordinary,
          releaseEnv: signing,
          run: (command: string, args: string[], options: { cwd: string; env: Record<string, string> }) => {
            calls.push({ command, args, options });
            if (args.includes(':app:testReleaseUnitTest')) writeAppTestReports(androidDir);
          }
        });

        expect(calls).toHaveLength(2);
        expect(calls[0]?.args).toContain(':app:testReleaseUnitTest');
        expect(calls[0]?.args).not.toContain(':app:clean');
        expect(calls[0]?.args).not.toContain(':app:compileReleaseKotlin');
        expect(calls[0]?.args).not.toContain(':app:assembleRelease');
        expect(calls[0]?.args).toEqual(expect.arrayContaining(['-I', '../tests/native/composer-keyboard.gradle']));
        expect(calls[0]?.args.filter((arg) => arg.startsWith('-PreactNativeArchitectures='))).toEqual([
          '-PreactNativeArchitectures=arm64-v8a,x86_64'
        ]);
        expect(calls[1]?.args).toContain(':app:assembleRelease');
        expect(calls[1]?.args).toContain(`-PwzReleaseBuildDir=${path.join(directory, 'isolated-app')}`);
        expect(calls[1]?.args).toContain(`-PwzReleaseBuildId=${'a'.repeat(32)}`);
        expect(calls[0]?.args.some((arg) => arg.startsWith('-PwzReleaseBuildDir='))).toBe(false);
        for (const call of calls) {
          expect(call.args).toContain('-PEX_DEV_CLIENT_NETWORK_INSPECTOR=false');
          expect(call.args).not.toContain('-PnewArchEnabled=true');
          expect(call.options.env.NODE_ENV).toBe('production');
          const names = Object.keys(call.options.env).map((name) => name.toUpperCase());
          expect(names).not.toContain('ENTRY_FILE');
          expect(names).not.toContain('EXPO_OVERRIDE_METRO_CONFIG');
        }
        for (const name of Object.keys(signing)) {
          expect(calls[0]?.options.env).not.toHaveProperty(name);
          expect(calls[1]?.options.env[name]).toBe(signing[name as keyof typeof signing]);
        }
        expect(inherited).toMatchObject(entryOverride);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    ['stale', 'behavior'],
    ['skipped', 'behavior'],
    ['missing method', 'recovery'],
    ['unexpected method', 'outsideThisRun']
  ])('rejects %s App Native evidence before signed assembly even when Gradle exits successfully', (failure, method) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'wz-release-evidence-'));
    const androidDir = path.join(directory, 'android');
    const calls: string[][] = [];
    const owner = nativeTestTasks[':app:testReleaseUnitTest'].classes[0];
    try {
      writeAppTestSources(directory);
      expect(() =>
        runReleaseBuildStages({
          androidDir,
          appBuildDir: path.join(directory, 'isolated-app'),
          buildId: 'a'.repeat(32),
          builtAbis: ['arm64-v8a', 'x86_64'],
          ordinaryEnv: {},
          releaseEnv: signing,
          run: (_command: string, args: string[]) => {
            calls.push(args);
            if (!args.includes(':app:testReleaseUnitTest')) return;
            const reports = writeAppTestReports(androidDir);
            const file = path.join(reports, `TEST-${owner}.xml`);
            if (failure === 'stale') utimesSync(file, new Date(0), new Date(0));
            else if (failure === 'unexpected method')
              writeFileSync(
                path.join(reports, 'TEST-extra.xml'),
                `<testsuite name="${owner}" tests="1"><testcase classname="${owner}" name="outsideThisRun"/></testsuite>`
              );
            else if (failure === 'missing method')
              writeFileSync(
                file,
                `<testsuite name="${owner}" tests="1"><testcase classname="${owner}" name="behavior"/></testsuite>`
              );
            else
              writeFileSync(
                file,
                `<testsuite name="${owner}" tests="1" skipped="1"><testcase classname="${owner}" name="behavior"><skipped/></testcase></testsuite>`
              );
          }
        })
      ).toThrow(`${owner}#${method}`);
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toContain(':app:assembleRelease');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('Android release signing preflight', () => {
  it('accepts exactly one current signer and rejects a second signer', () => {
    const official = 'ab'.repeat(32);
    const other = 'cd'.repeat(32);

    expect(singleApkSignerSha256(`Signer #1 certificate SHA-256 digest: ${official}`)).toBe(official);
    expect(
      singleApkSignerSha256(
        [`Signer #1 certificate SHA-256 digest: ${official}`, `Signer #2 certificate SHA-256 digest: ${other}`].join(
          '\n'
        )
      )
    ).toBe('');
  });

  it('rejects a missing repository-relative keystore', () => {
    const project = createReleaseProject();

    expect(() => resolveReleaseKeystorePath(project, 'signing/release.jks')).toThrow(
      `keystore 不存在：${path.join(project, 'signing', 'release.jks')}`
    );
  });

  it('rejects a directory used as the release keystore', () => {
    const project = createReleaseProject();
    mkdirSync(path.join(project, 'signing'));

    expect(() => resolveReleaseKeystorePath(project, 'signing')).toThrow('keystore 不是普通文件');
  });
});
