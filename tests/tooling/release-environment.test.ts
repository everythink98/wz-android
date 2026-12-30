import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { nativeTestTasks } from '../../scripts/native-test-plan.mjs';
import {
  assertReleaseNodeVersion,
  parseJavaVersionOutput,
  releaseEnvironment,
  resolveReleaseKeystorePath,
  restorePackageJsonAfterPrebuild,
  runReleaseBuildStages,
  signingReleaseChildEnv,
  unsignedReleaseChildEnv
} from '../../scripts/release-environment.mjs';
import { expectExcludes, expectIncludes } from '../unit/checks';
import { temporaryDirectory } from './temporaryDirectory';

const nodeRequire = createRequire(import.meta.url);
const { singleApkSignerSha256 } = nodeRequire('../../scripts/apk-signing.cjs') as {
  singleApkSignerSha256: (output: string) => string;
};

const signing = {
  WZ_ANDROID_KEYSTORE_PATH: 'signing/release.jks',
  WZ_ANDROID_KEYSTORE_PASSWORD: 'store-secret',
  WZ_ANDROID_KEY_ALIAS: 'release-key',
  WZ_ANDROID_KEY_PASSWORD: 'key-secret'
};

const owner = 'example.AppTest';
function writeAppTestSources(root: string) {
  const directory = path.join(root, 'tests/native');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'AppTest.kt'),
    'package example\nclass AppTest { @Test fun behavior() {} @Test fun recovery() {} }'
  );
}

function writeAppTestReports(androidDir: string) {
  const directory = path.resolve(androidDir, '..', nativeTestTasks[':app:testReleaseUnitTest'].reports);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, `TEST-${owner}.xml`),
    `<testsuite name="${owner}" tests="2"><testcase classname="${owner}" name="behavior"/><testcase classname="${owner}" name="recovery"/></testsuite>`
  );
  return directory;
}

function releaseBuildFixture(
  prefix: string,
  ordinaryEnv: Record<string, string | undefined>,
  alterReports?: (directory: string) => void
) {
  const directory = temporaryDirectory(prefix);
  const androidDir = path.join(directory, 'android');
  const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  writeAppTestSources(directory);
  const build = () =>
    runReleaseBuildStages({
      androidDir,
      appBuildDir: path.join(directory, 'isolated-app'),
      buildId: 'a'.repeat(32),
      builtAbis: ['arm64-v8a', 'x86_64'],
      ordinaryEnv,
      releaseEnv: signing,
      run: (_command: string, args: string[], { env }: { env: NodeJS.ProcessEnv }) => {
        calls.push({ args, env });
        if (args.includes(':app:testReleaseUnitTest')) {
          const reports = writeAppTestReports(androidDir);
          alterReports?.(reports);
        }
      }
    });
  return { build, calls, directory };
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
  });
});

describe('release environment boundary', () => {
  const fetchPolicy = { EXPO_PUBLIC_USE_RN_FETCH: '1' };

  it('pins the transport for both build stages regardless of Windows case aliases (RELEASE-01)', () => {
    const inherited = { EXPO_PUBLIC_USE_RN_FETCH: '0', Expo_Public_Use_Rn_Fetch: '0', PATH: 'tools' };
    const child = unsignedReleaseChildEnv(inherited, { expo_public_use_rn_fetch: '' });
    expect(child).toEqual({ ...fetchPolicy, PATH: 'tools' });
    expect(signingReleaseChildEnv(inherited, signing)).toEqual({ ...fetchPolicy, PATH: 'tools', ...signing });
  });

  it.each(['JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'GRADLE_OPTS', 'JAVA_OPTS', 'DEFAULT_JVM_OPTS'])(
    'removes inherited signing overrides from %s without changing ordinary JVM options (RELEASE-01)',
    (option) => {
      const ordinary = { [option]: '-Xms128m -Dfile.encoding=UTF-8 -Dorg.gradle.project.unrelated=true' };
      expect(unsignedReleaseChildEnv(ordinary, {})).toEqual({ ...ordinary, ...fetchPolicy });
      for (const key of Object.keys(signing)) {
        for (const value of [
          `-Dorg.gradle.project.${key}=fixture`,
          `-Xmx1g "-Dorg.gradle.project.${key}=mixed fixture"`,
          `-Dorg.gradle.jvmargs="-Dorg.gradle.project.${key}=nested"`
        ]) {
          const injected = { [option]: value, [option.toLowerCase()]: value };
          expect(unsignedReleaseChildEnv(injected, {})).toEqual(fetchPolicy);
          expect(signingReleaseChildEnv(injected, signing)).toEqual({ ...signing, ...fetchPolicy });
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
    expect(unsignedReleaseChildEnv(inherited, {})).toEqual({ ...keep, ...fetchPolicy });
    expect(signingReleaseChildEnv(inherited, signing)).toEqual({ ...keep, ...signing, ...fetchPolicy });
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
    [undefined, { ios: 'expo run:ios' }, false],
    [undefined, { ios: 'expo run:ios', custom: 'node check.mjs' }, true],
    [undefined, { ios: 'unexpected' }, true],
    ['custom', { ios: 'expo run:ios' }, true]
  ] as const)('only reverts the known Expo addition after prebuild (%s to %j)', (ios, updated, rejected) => {
    const original = JSON.stringify({ scripts: { ios } }, null, 2) + '\r\n';
    const current = JSON.stringify({ scripts: updated });
    const file = path.join(temporaryDirectory('wz-release-package-'), 'package.json');
    writeFileSync(file, current);
    const restore = () => restorePackageJsonAfterPrebuild(file, original);
    if (rejected) expect(restore).toThrow('package.json');
    else restore();
    expect(readFileSync(file, 'utf8')).toBe(rejected ? current : original);
  });

  it('requires a stable Node version inside an allowed engines.node range', () => {
    const check = (version: string) => assertReleaseNodeVersion(version, '>=22.22.2 <23 || >=28.1.0 <29');
    for (const version of ['22.22.2', '22.23.0', '28.1.0']) check(version);
    for (const version of [
      '22.22.1',
      '23.0.0',
      '28.0.99',
      '29.0.0',
      '',
      '28.1',
      '28.01.0',
      'v28.1.0',
      '28.1.0-rc.1',
      '28.1.0+custom',
      '28.1.0\n'
    ])
      expect(() => check(version), version).toThrow('Node');
    expect(() => assertReleaseNodeVersion(process.versions.node)).not.toThrow();
    expect(() => assertReleaseNodeVersion(process.versions.node, '')).toThrow('engines.node');
  });

  it('isolates production builds from inherited development entry points, including case aliases', () => {
    const entryOverride = {
      ENTRY_FILE: 'dev/forum-selection-proof/index.tsx',
      Entry_File: 'dev/visual-gallery/index.tsx',
      EXPO_OVERRIDE_METRO_CONFIG: 'dev/reader-storage-proof/metro.config.cjs',
      Expo_Override_Metro_Config: 'other-config.cjs'
    };
    const inherited = { PATH: 'tools', ...signing, ...entryOverride, EXPO_PUBLIC_USE_RN_FETCH: '0' };
    const ordinary = unsignedReleaseChildEnv(inherited, {});
    const { build, calls, directory } = releaseBuildFixture('wz-release-stages-', ordinary);
    build();

    expect(calls).toHaveLength(2);
    const [validation, assembly] = calls;
    expectIncludes(validation.args, ':app:testReleaseUnitTest', '-I', '../tests/native/composer-keyboard.gradle');
    expectExcludes(validation.args, ':app:clean', ':app:compileReleaseKotlin', ':app:assembleRelease');
    expect(validation.args.filter((arg) => arg.startsWith('-PreactNativeArchitectures='))).toEqual([
      '-PreactNativeArchitectures=arm64-v8a,x86_64'
    ]);
    expect(validation.args.some((arg) => arg.startsWith('-PwzReleaseBuildDir='))).toBe(false);
    expectIncludes(
      assembly.args,
      ':app:assembleRelease',
      `-PwzReleaseBuildDir=${path.join(directory, 'isolated-app')}`,
      `-PwzReleaseBuildId=${'a'.repeat(32)}`
    );
    for (const { args, env } of calls) {
      expect(env.EXPO_PUBLIC_USE_RN_FETCH).toBe('1');
      expect(args).toContain('-PEX_DEV_CLIENT_NETWORK_INSPECTOR=false');
      expect(args).not.toContain('-PnewArchEnabled=true');
      expect(env.NODE_ENV).toBe('production');
      expectExcludes(
        Object.keys(env).map((name) => name.toUpperCase()),
        'ENTRY_FILE',
        'EXPO_OVERRIDE_METRO_CONFIG'
      );
    }
    for (const [name, value] of Object.entries(signing)) {
      expect(validation.env).not.toHaveProperty(name);
      expect(assembly.env[name]).toBe(value);
    }
    expect(inherited).toMatchObject(entryOverride);
  });

  it.each([
    ['stale', 'behavior'],
    ['skipped', 'behavior'],
    ['missing method', 'recovery'],
    ['unexpected method', 'outsideThisRun']
  ])('rejects %s App Native evidence before signed assembly even when Gradle exits successfully', (failure, method) => {
    const { build, calls } = releaseBuildFixture('wz-release-evidence-', {}, (reports) => {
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
    });
    expect(build).toThrow(`${owner}#${method}`);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).not.toContain(':app:assembleRelease');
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
    const project = temporaryDirectory('wz-release-signing-');

    expect(() => resolveReleaseKeystorePath(project, 'signing/release.jks')).toThrow(
      `keystore 不存在：${path.join(project, 'signing', 'release.jks')}`
    );
  });

  it('rejects a directory used as the release keystore', () => {
    const project = temporaryDirectory('wz-release-signing-');
    mkdirSync(path.join(project, 'signing'));

    expect(() => resolveReleaseKeystorePath(project, 'signing')).toThrow('keystore 不是普通文件');
  });
});
