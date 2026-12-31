import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  RELEASE_REQUIRED_PATCH_PACKAGES,
  RELEASE_REQUIRED_TRACKED_INPUTS,
  RELEASE_SIGNING_ENV_NAMES
} from '../../scripts/release-environment.mjs';
import { nativeTestTasks } from '../../scripts/native-test-plan.mjs';
import { expectExcludes, expectIncludes } from '../unit/checks';

const root = path.resolve(__dirname, '../..');
const signer = 'a'.repeat(64);
const revision = 'b'.repeat(40);
const enginesNode = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).engines.node as string;
const packageText = `${JSON.stringify({ name: 'release-fixture', engines: { node: enginesNode }, scripts: {} })}\n`;
const apkBytes = Buffer.from('synthetic release APK');
const x86Bytes = Buffer.from('synthetic x86 APK');
const lockedPackages = Object.fromEntries(
  [...RELEASE_REQUIRED_PATCH_PACKAGES, 'fixture'].map((name) => [
    `node_modules/${name}`,
    { name, version: name === 'fixture' ? '1.0.0' : '3.0.0-beta.1' }
  ])
);
const lockBytes = Buffer.from(JSON.stringify({ packages: lockedPackages }));
const nestedPatch = 'patches/vendor/fixture+1.0.0.patch';

type Command = { command: string; args: string[]; env: Record<string, string> };
type Artifact = 'release' | 'built-smoke' | 'smoke';
type BadgingField = 'package' | 'versionCode' | 'versionName' | 'abi';
const preflightFailures = [
  ['node', '正式发布要求 Node'],
  ['checkout', 'clean Git checkout'],
  ['tracked-input', '缺少已跟踪输入'],
  ['missing-patch', '@shopify/flash-list'],
  ['stale-patch', 'package-lock.json'],
  ['stale-install', 'expo-image'],
  ['keystore', 'keystore 不是普通文件'],
  ['java', '无法读取可信的 Java 版本']
] as const;
const buildFailures = [
  'baseline',
  'verify',
  'prebuild',
  'compile',
  'assemble',
  'release-signer',
  'built-smoke-signer',
  'smoke-signer',
  'smoke'
] as const;
const reducedFailures = ['patch-verify', 'build-composer'] as const;
type Failure =
  | (typeof preflightFailures)[number][0]
  | (typeof buildFailures)[number]
  | (typeof reducedFailures)[number]
  | 'untracked-patch';

const concurrentBuilds = ['before-first', 'between-abis'] as const;
const outputReplacements = ['final-read', 'manifest-write', 'publish'] as const;
const apkReplacements = ['release-signer', 'smoke', 'archive', 'snapshot', 'staged-apk', 'smoke-dev'] as const;

function artifactKind(apk: string): Artifact {
  if (apk.endsWith('smoke-dev.apk')) return 'smoke';
  return apk.endsWith('app-arm64-v8a-release.apk') ? 'release' : 'built-smoke';
}

const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

// Only the compiled source is shared. Each release gets fresh module exports, globals and files.
const compiled = new Map<string, string>();
function compiledSource(filename: string) {
  const cached = compiled.get(filename);
  if (cached !== undefined) return cached;
  const source = readFileSync(filename, 'utf8').replaceAll(
    'import.meta.url',
    JSON.stringify(pathToFileURL(filename).href)
  );
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText;
  compiled.set(filename, code);
  return code;
}

// Execute the production entry and helpers. All files, processes and archive I/O stay inside this fixture.
function release(
  options: {
    args?: string[];
    failure?: Failure;
    checkoutChange?: 'tests' | 'revision' | 'after-smoke';
    platform?: string;
    badgingMismatch?: { artifact: Artifact; field: BadgingField };
    invalidManifest?: { artifact: Artifact; cause: 'proof' | 'empty' };
    smokeAbi?: 'arm64-v8a' | 'x86_64';
    publicationFailure?: 'manifest' | 'symbols' | 'package' | 'smoke';
    overwrite?:
      (typeof concurrentBuilds)[number] | (typeof outputReplacements)[number] | (typeof apkReplacements)[number];
  } = {}
) {
  const files = new Map<string, Buffer>();
  const put = (name: string, value: string | Buffer) => files.set(path.resolve(root, name), Buffer.from(value));
  const outputDir = path.join(root, 'android/app/build/outputs/apk/release');
  const smokeAbi = options.smokeAbi || 'x86_64';
  const sharedSmoke = path.join(root, 'dist/android/smoke', `app-${smokeAbi}-smoke-dev.apk`);
  const symbolsRoot = path.join(root, 'diagnostic-symbols');
  put(sharedSmoke, 'previous smoke');
  let assemblyDir = outputDir;
  let assemblyId: string | undefined;
  let smokeInput: string | undefined;
  const replaceOutput = (dir = outputDir) => put(path.join(dir, 'app-arm64-v8a-release.apk'), 'concurrent build');
  put(
    'app.json',
    JSON.stringify({
      expo: {
        version: '1.2.3',
        android: { package: 'fixture.reader', versionCode: 42 },
        extra: { releaseSignerSha256: signer }
      }
    })
  );
  put('package.json', packageText);
  put('package-lock.json', lockBytes);
  const trackedPatches: string[] = [];
  for (const [directory, pkg] of Object.entries(lockedPackages)) {
    const { name, version } = pkg;
    const stale = options.failure === 'stale-install' && name === 'expo-image';
    put(`${directory}/package.json`, JSON.stringify(stale ? { name, version: '2.0.0' } : pkg));
    if (options.failure === 'missing-patch' && name === '@shopify/flash-list') continue;
    const patchVersion = options.failure === 'stale-patch' && name === 'react-native' ? '2.0.0' : version;
    const file = name === 'fixture' ? nestedPatch : `patches/${name.replace('/', '+')}+${patchVersion}.patch`;
    put(file, 'synthetic dependency patch');
    if (options.failure !== 'untracked-patch' || file !== nestedPatch) trackedPatches.push(file);
  }
  put('patches/vendor/README.md', 'synthetic patch notes');
  put('fixture-release.keystore', 'synthetic keystore');
  put('fixture-sdk/build-tools/36.0.0/lib/apksigner.jar', 'synthetic signer');
  const appTests = nativeTestTasks[':app:testReleaseUnitTest'];
  put('tests/native/AppTest.kt', 'package example\nclass AppTest { @Test fun behavior() {} }');
  put(
    '.env.release.local',
    [
      `WZ_ANDROID_KEYSTORE_PATH=${options.failure === 'keystore' ? 'missing.keystore' : 'fixture-release.keystore'}`,
      'WZ_ANDROID_KEYSTORE_PASSWORD=fixture-store-password',
      'WZ_ANDROID_KEY_ALIAS=fixture-release',
      'WZ_ANDROID_KEY_PASSWORD=fixture-key-password',
      'WZ_ANDROID_SMOKE_DEVICE=fixture-device',
      `WZ_ANDROID_SMOKE_ABI=${smokeAbi}`
    ].join('\n')
  );
  const commands: Command[] = [];
  const events: string[] = [];
  const output: string[] = [];
  const exitListeners = new Set<() => void>();
  let exitCode = 0;
  const stopped = new Error('fixture process exited');
  const writeFailure = new Error('injected release write failure');
  const patchDir = path.join(root, 'patches');
  const children = (name: string) => [...files.keys()].filter((file) => file.startsWith(`${name}${path.sep}`));
  const fs = {
    mkdirSync() {},
    mkdtempSync: (prefix: string) => prefix + 'fixture',
    copyFileSync(source: string, destination: string) {
      if (destination === sharedSmoke && options.publicationFailure === 'smoke') throw writeFailure;
      if (options.overwrite === 'before-first' && source.endsWith('app-arm64-v8a-release.apk')) replaceOutput();
      if (options.overwrite === 'between-abis' && source.endsWith('app-x86_64-release.apk'))
        put(path.join(outputDir, 'app-x86_64-release.apk'), 'concurrent smoke');
      put(destination, fs.readFileSync(source));
    },
    renameSync(source: string, destination: string) {
      if (path.dirname(destination) === path.join(root, 'dist/android')) {
        if (options.overwrite === 'publish') replaceOutput();
        if (options.publicationFailure === 'package') throw writeFailure;
      }
      if (path.dirname(destination) === symbolsRoot && options.publicationFailure === 'symbols') throw writeFailure;
      if (destination === sharedSmoke && options.publicationFailure === 'smoke') throw writeFailure;
      const moving = files.has(source) ? [source] : children(source);
      if (!moving.length) throw new Error(`Missing source: ${source}`);
      for (const file of moving) {
        put(path.join(destination, path.relative(source, file)), files.get(file)!);
        files.delete(file);
      }
    },
    rmSync(directory: string) {
      for (const file of children(directory)) files.delete(file);
    },
    rmdirSync() {},
    readFileSync(name: string, encoding?: string) {
      const data = files.get(name);
      if (!data) throw new Error(`Unexpected fixture read: ${name}`);
      if (
        options.overwrite === 'final-read' &&
        name === path.join(assemblyDir, 'app-x86_64-release.apk') &&
        events.includes('archive')
      )
        replaceOutput();
      return encoding ? data.toString('utf8') : data;
    },
    writeFileSync(name: string, value: string) {
      if (name.endsWith('release-manifest.json') && options.publicationFailure === 'manifest') throw writeFailure;
      files.set(name, Buffer.from(value));
      if (path.basename(name) === 'manifest.json') {
        if (options.overwrite === 'archive') replaceOutput(assemblyDir);
        events.push('archive');
      }
      if (name.endsWith('release-manifest.json')) {
        if (options.overwrite === 'manifest-write') replaceOutput();
        if (options.overwrite === 'staged-apk')
          put(path.join(path.dirname(name), 'app-arm64-v8a-release.apk'), 'changed');
        events.push('manifest');
      }
    },
    existsSync: (name: string) => files.has(name) || children(name).length > 0,
    statSync: (name: string) => ({
      isFile: () => files.has(name),
      isDirectory: () => children(name).length > 0,
      mtimeMs: Date.now()
    }),
    readdirSync: (name: string) => {
      if (name === path.join(root, 'tests/device') || name === path.join(root, 'fixture-replays'))
        return [{ name: 'entry.ad', isFile: () => true }];
      if (
        name === patchDir ||
        name.startsWith(`${patchDir}${path.sep}`) ||
        ['src', 'modules', 'plugins', 'assets'].some((folder) => name.startsWith(path.join(root, folder)))
      ) {
        return [...new Set(children(name).map((file) => path.relative(name, file).split(path.sep)[0]))];
      }
      return name === path.join(root, 'tests/native') || name.endsWith('testReleaseUnitTest')
        ? [...files.keys()].filter((file) => path.dirname(file) === name).map((file) => path.basename(file))
        : [{ name: '36.0.0', isDirectory: () => true }];
    }
  };
  const spawnSync = (command: string, argv: string[], config: { env: Record<string, string> }) => {
    const args = [...argv];
    if (/^(npm|npx)-cli\.js$/.test(path.basename(args[0] || ''))) {
      command = path.basename(args.shift()!).split('-')[0]!;
    }
    commands.push({ command, args, env: config.env });
    let stage = '';
    let stdout = '';
    if (command === 'git') {
      const verified = events.includes('verify') || events.includes('build-composer');
      const editedTests =
        (verified && options.checkoutChange === 'tests') ||
        (events.includes('smoke') && options.checkoutChange === 'after-smoke');
      const tracked = RELEASE_REQUIRED_TRACKED_INPUTS.filter(
        (name) => options.failure !== 'tracked-input' || name !== '.env'
      );
      tracked.push(...trackedPatches);
      stdout =
        args[0] === 'ls-files'
          ? tracked.join(args.includes('-z') ? '\0' : '\n')
          : args[0] === 'rev-parse'
            ? verified && options.checkoutChange === 'revision'
              ? 'c'.repeat(40)
              : revision
            : editedTests
              ? ' M tests/unit/edited.test.ts'
              : options.failure === 'checkout'
                ? ' M package.json'
                : '';
    } else if (args.includes('--require-previous-release')) stage = 'baseline';
    else if (command === 'npm' && args[0] === '--version') stdout = '10.9.3';
    else if (command === 'java' && args[0] === '-version')
      stdout =
        options.failure === 'java'
          ? 'Picked up JAVA_TOOL_OPTIONS: fixture'
          : 'Picked up JAVA_TOOL_OPTIONS: fixture\nopenjdk version "17.0.12"';
    else if (args.includes('verify') && command === 'npm') stage = 'verify';
    else if (command === 'npm' && args.includes('tests/tooling/patch-artifacts.test.ts')) stage = 'patch-verify';
    else if (command === 'npm' && args[0] === 'run' && args[1] === 'build:composer') stage = 'build-composer';
    else if (args.includes('prebuild')) {
      stage = 'prebuild';
      if (args.includes('--clean')) fs.rmSync(path.join(root, 'android'));
      put('android/app/debug.keystore', 'synthetic debug keystore');
      put(
        'android/gradle/wrapper/gradle-wrapper.properties',
        'distributionUrl=https://example.invalid/gradle-9.1.0-bin.zip'
      );
      put(
        'package.json',
        JSON.stringify({ name: 'release-fixture', engines: { node: enginesNode }, scripts: { ios: 'expo run:ios' } })
      );
    } else if (args.includes(':app:testReleaseUnitTest')) {
      stage = 'compile';
      put(
        `${appTests.reports}/TEST-example.AppTest.xml`,
        '<testsuite name="example.AppTest" tests="1"><testcase classname="example.AppTest" name="behavior"/></testsuite>'
      );
    } else if (args.includes(':app:assembleRelease')) {
      stage = 'assemble';
      const property = (prefix: string) => args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
      assemblyId = property('-PwzReleaseBuildId=');
      const buildDir = property('-PwzReleaseBuildDir=');
      if (buildDir) assemblyDir = path.join(buildDir, 'outputs/apk/release');
      const abis = property('-PreleaseApkAbis=')!.split(',');
      for (const abi of abis)
        put(path.join(assemblyDir, `app-${abi}-release.apk`), abi === 'arm64-v8a' ? apkBytes : x86Bytes);
      put(path.join(buildDir!, 'generated/sourcemaps/react/release/index.android.bundle.map'), 'fixture source map');
      put(path.join(buildDir!, 'outputs/mapping/release/mapping.txt'), 'fixture R8 mapping');
    } else if (/^aapt2(?:\.exe)?$/.test(path.basename(command)) && args[1] === 'xmltree') {
      const target = artifactKind(args[2]!);
      expect(args.slice(3)).toEqual(['--file', 'AndroidManifest.xml']);
      stage = `${target}-manifest-check`;
      const cause = options.invalidManifest?.artifact === target ? options.invalidManifest.cause : undefined;
      const marker = cause === 'proof' ? 'com.wz.reader.PRIVATE_STORAGE_PROOF' : 'androidx.startup';
      stdout =
        cause === 'empty'
          ? ''
          : `E: manifest (line=1)\n  E: application (line=2)\n    E: meta-data (line=3)\n      A: android:name(0x01010003)="${marker}"`;
    } else if (/^aapt2(?:\.exe)?$/.test(path.basename(command))) {
      const target = artifactKind(args[2]!);
      stage = `${target}-apk-identity`;
      const badging = options.badgingMismatch?.artifact === target ? options.badgingMismatch.field : undefined;
      const packageName = badging === 'package' ? 'fixture.old.reader' : 'fixture.reader';
      const code = badging === 'versionCode' ? 41 : 42;
      const version = badging === 'versionName' ? '1.2.2' : '1.2.3';
      const abi = badging === 'abi' ? 'armeabi-v7a' : target === 'release' ? 'arm64-v8a' : smokeAbi;
      stdout = `package: name='${packageName}' versionCode='${code}' versionName='${version}'\nnative-code: '${abi}'`;
    } else if (args.includes('sign')) {
      stage = 'sign-smoke';
      smokeInput = files.get(args.at(-1)!)?.toString();
      fs.writeFileSync(args[args.indexOf('--out') + 1]!, 'synthetic smoke APK');
    } else if (args.includes('--print-certs')) {
      const target = artifactKind(args.at(-1)!);
      const smoke = target === 'smoke';
      stage = `${target}-signer`;
      const digest = options.failure === stage ? (smoke ? signer : 'c'.repeat(64)) : smoke ? 'd'.repeat(64) : signer;
      stdout = `Signer #1 certificate SHA-256 digest: ${digest}`;
    } else if (args.includes('smoke:android')) {
      stage = 'smoke';
      if (options.overwrite === 'smoke-dev') put(args[args.indexOf('--') + 1]!, 'changed after smoke');
      put('android/diagnostic-build.json', JSON.stringify({ buildId: 'b'.repeat(32) }));
    } else throw new Error(`Unexpected fixture command: ${command} ${args.join(' ')}`);
    if (stage) events.push(stage);
    if (options.overwrite === stage) replaceOutput(assemblyDir);
    if (options.overwrite === 'snapshot' && stage === 'release-signer')
      put(args.at(-1)!, 'changed during verification');
    return { status: options.failure === stage && !stage.endsWith('signer') ? 1 : 0, stdout, stderr: '' };
  };
  const modules = new Map<string, { exports: unknown }>();
  const load = (filename: string): unknown => {
    const cached = modules.get(filename);
    if (cached) return cached.exports;
    const module = { exports: {} };
    modules.set(filename, module);
    runInNewContext(compiledSource(filename), {
      module,
      exports: module.exports,
      console: { log: (value: string) => output.push(value), error: (value: string) => output.push(value) },
      process: {
        platform: options.platform || 'win32',
        execPath: path.join(root, 'fixture-node/node.exe'),
        versions: { node: options.failure === 'node' ? '0.0.0' : process.versions.node },
        env: {
          ANDROID_HOME: path.join(root, 'fixture-sdk'),
          WZ_ANDROID_KEY_PASSWORD: 'inherited-fixture-password',
          JAVA_TOOL_OPTIONS: '-Dorg.gradle.project.WZ_ANDROID_KEY_ALIAS=fixture',
          JAVA_OPTS: '-Xmx1g'
        },
        once: (_event: string, listener: () => void) => exitListeners.add(listener),
        removeListener: (_event: string, listener: () => void) => exitListeners.delete(listener),
        exit: (code: number) => {
          exitCode = code;
          throw stopped;
        },
        stdout: { write: (value: string) => output.push(value) },
        stderr: { write: (value: string) => output.push(value) }
      },
      require(name: string) {
        if (name === 'node:fs') return fs;
        if (name === 'node:child_process') return { spawnSync };
        if (name === 'node:util')
          return {
            ...require('node:util'),
            parseArgs: (config: Parameters<typeof parseArgs>[0]) => parseArgs({ ...config, args: options.args || [] })
          };
        if (['node:path', 'node:url', 'node:crypto', 'node:module', 'fast-xml-parser'].includes(name))
          return require(name);
        // Run extracted local helpers in this same fixture. External modules still need explicit handling above.
        if (name.startsWith('./') || name.startsWith('../')) {
          const script = path.resolve(path.dirname(filename), name);
          if (
            ['scripts', 'plugins'].some((directory) => script.startsWith(path.join(root, directory) + path.sep)) &&
            ['.mjs', '.cjs', '.js'].includes(path.extname(script))
          )
            return load(script);
        }
        throw new Error(`Unexpected fixture import: ${name}`);
      }
    });
    return module.exports;
  };
  try {
    load(path.join(root, 'scripts/release-android.mjs'));
  } catch (error) {
    if (error === writeFailure) exitCode = 1;
    else if (error !== stopped) throw error;
  } finally {
    exitListeners.forEach((listener) => listener());
  }
  const manifestPath = [...files.keys()].find((file) => path.basename(file) === 'release-manifest.json');
  const manifest = manifestPath && JSON.parse(files.get(manifestPath)!.toString());
  const published = manifestPath && path.dirname(manifestPath);
  const delivery = path.join(root, 'dist/android', `42-${assemblyId}`);
  const apk = published && files.get(path.join(published, manifest.apkName));
  const archive = files.get(path.join(symbolsRoot, assemblyId ?? '', 'manifest.json'));
  const symbolManifest = archive && JSON.parse(archive.toString());
  return {
    commands,
    events,
    output,
    exitCode,
    remainingStagedFiles: [...files.keys()].filter((file) => file.includes(path.sep + '.verify-')),
    published,
    deliveredNames: children(delivery)
      .map((file) => path.relative(delivery, file))
      .sort(),
    deliveredDigest: apk && sha256(apk),
    gradleApk: files.get(path.join(outputDir, 'app-arm64-v8a-release.apk'))?.toString(),
    gradleSmoke: files.get(path.join(outputDir, 'app-x86_64-release.apk'))?.toString(),
    smokeInput,
    archivedId: symbolManifest?.buildId,
    archivedApks: symbolManifest?.apks,
    symbolFiles: children(symbolsRoot),
    sharedSmoke: files.get(sharedSmoke)?.toString(),
    assemblyId,
    packageText: files.get(path.join(root, 'package.json'))!.toString(),
    manifest
  };
}

function failedRelease(options: Parameters<typeof release>[0]) {
  const result = release(options);
  expect(result.exitCode).toBe(1);
  expect(result.manifest).toBeUndefined();
  expect(result.deliveredNames).toEqual([]);
  expect(result.remainingStagedFiles).toEqual([]);
  expect({ symbols: result.symbolFiles, smoke: result.sharedSmoke }).toEqual({ symbols: [], smoke: 'previous smoke' });
  return result;
}

describe('release entry execution', () => {
  it.each(['tests', 'revision', 'after-smoke'] as const)(
    'stops publication on checkout changes in %s (RELEASE-01)',
    (checkoutChange) => {
      for (const args of [[], ['--skip-verify']]) {
        const result = failedRelease({ args, checkoutChange });
        if (checkoutChange === 'after-smoke') expect(result.events).toContain('smoke');
        else expect(result.events).not.toContain('prebuild');
      }
    }
  );

  it.each(['manifest', 'symbols', 'package', 'smoke'] as const)(
    'preserves the previous smoke and leaves no release or symbols after a failed %s publication (RELEASE-01)',
    (publicationFailure) => {
      failedRelease({ publicationFailure });
    }
  );

  it.each(['arm64-v8a', 'x86_64'] as const)(
    'uses one build identity and archives each distinct assembled ABI once for %s smoke (RELEASE-01)',
    (smokeAbi) => {
      const result = release({ smokeAbi });
      expect(result.exitCode).toBe(0);
      const abis = smokeAbi === 'arm64-v8a' ? ['arm64-v8a'] : ['arm64-v8a', 'x86_64'];
      const assembly = result.commands.find((command) => command.args.includes(':app:assembleRelease'))!;
      expect(assembly.args).toContain(`-PreleaseApkAbis=${abis.join(',')}`);
      expect(result.smokeInput).toBe((smokeAbi === 'arm64-v8a' ? apkBytes : x86Bytes).toString());
      expect(result.sharedSmoke).toBe('synthetic smoke APK');
      expect(result.archivedApks).toEqual(
        abis.map((abi) => ({
          name: `app-${abi}-release.apk`,
          sha256: sha256(abi === 'arm64-v8a' ? apkBytes : x86Bytes)
        }))
      );
      expect(result.assemblyId).toMatch(/^[a-f0-9]{32}$/);
      expect(result.archivedId).not.toBe('b'.repeat(32));
      expect(result.archivedId).toBe(result.assemblyId);
      expect(result.published).toBe(path.join(root, 'dist/android', `42-${result.assemblyId}`));
      expect(result.manifest).toMatchObject({ builtAbis: abis, buildId: result.assemblyId });
    }
  );

  it.each(concurrentBuilds)(
    'uses one build for release and smoke even if another build writes %s (RELEASE-01)',
    (overwrite) => {
      const result = release({ overwrite });
      expect(result.exitCode).toBe(0);
      if (overwrite === 'before-first') expect(result.gradleApk).toBe('concurrent build');
      else expect(result.gradleSmoke).toBe('concurrent smoke');
      expect(result.deliveredDigest).toBe(sha256(apkBytes));
      expect(result.smokeInput).toBe(x86Bytes.toString());
      expect(result.remainingStagedFiles).toEqual([]);
    }
  );

  it.each(outputReplacements)(
    'delivers the verified APK and its manifest together even when Gradle replaces its output at %s (RELEASE-01)',
    (overwrite) => {
      const result = release({ overwrite });
      expect(result.exitCode).toBe(0);
      expect(result.gradleApk).toBe('concurrent build');
      expect(result.deliveredDigest).toBe(sha256(apkBytes));
      expect(result.manifest).toMatchObject({ sha256: result.deliveredDigest });
      expect(path.dirname(result.published!)).toBe(path.join(root, 'dist/android'));
      expect(result.deliveredNames).toEqual(['app-arm64-v8a-release.apk', 'release-manifest.json']);
      expect(result.remainingStagedFiles).toEqual([]);
    }
  );

  it.each(apkReplacements)('refuses a concurrent APK replacement during %s', (overwrite) => {
    failedRelease({ overwrite });
  });

  it.each(preflightFailures)('rejects invalid %s before verification or build work', (failure, message) => {
    const result = failedRelease({ failure });
    expect(result.events).toEqual([]);
    expect(result.output.join('\n')).toContain(message);
  });

  it.each(['win32', 'linux'])(
    'isolates signing credentials and writes verified provenance after Smoke on %s',
    (platform) => {
      const result = release({ platform });
      expect(result.exitCode).toBe(0);
      const { events, commands } = result;
      const verify = commands.find(({ command, args }) => command === 'npm' && args.includes('verify'));
      expect(verify?.args).toEqual(['run', 'verify', '--', '--require-current']);
      const smoke = events.indexOf('smoke');
      expect(smoke).toBeGreaterThan(0);
      const beforeSmoke = events.slice(0, smoke);
      expectIncludes(beforeSmoke, 'baseline', 'verify', 'assemble', 'sign-smoke');
      for (const target of ['release', 'built-smoke', 'smoke'])
        expectIncludes(beforeSmoke, `${target}-apk-identity`, `${target}-manifest-check`, `${target}-signer`);
      expectIncludes(events.slice(smoke + 1), 'archive', 'manifest');
      expect(result.packageText).toBe(packageText);
      expect(result.remainingStagedFiles).toEqual([]);
      const assembly = result.commands.filter((command) => command.args.includes(':app:assembleRelease'));
      expect(assembly).toHaveLength(1);
      expect(assembly[0]!.args).toContain('-PreleaseApkAbis=arm64-v8a,x86_64');
      expect(assembly[0]!.env.WZ_ANDROID_KEYSTORE_PATH).toBe(path.join(root, 'fixture-release.keystore'));
      for (const command of result.commands) {
        expect(command.env.JAVA_TOOL_OPTIONS).toBeUndefined();
        expect(command.env.JAVA_OPTS).toBe('-Xmx1g');
        for (const key of RELEASE_SIGNING_ENV_NAMES) {
          if (command === assembly[0]) expect(command.env[key]).toBeTruthy();
          else expect(command.env).not.toHaveProperty(key);
        }
      }
      expect(result.manifest).toMatchObject({
        buildId: result.assemblyId,
        artifact: expect.objectContaining({
          entry: 'index.ts',
          revision,
          purpose: 'release',
          buildId: result.assemblyId,
          sha256: result.deliveredDigest,
          source: expect.stringMatching(/^[0-9a-f]{64}$/),
          dependencies: expect.stringMatching(/^[0-9a-f]{64}$/)
        }),
        smokeArtifact: expect.objectContaining({
          purpose: 'smoke',
          buildId: result.assemblyId,
          sha256: sha256('synthetic smoke APK')
        }),
        apkName: 'app-arm64-v8a-release.apk',
        sha256: sha256(apkBytes),
        packageName: 'fixture.reader',
        versionName: '1.2.3',
        versionCode: 42,
        signerSha256: signer,
        gitSha: revision,
        packageLockSha256: sha256(lockBytes),
        nodeVersion: process.versions.node,
        npmVersion: '10.9.3',
        javaVersion: 'openjdk version "17.0.12"',
        gradleVersion: '9.1.0',
        builtAbis: ['arm64-v8a', 'x86_64'],
        verificationScope: 'full',
        verification: {
          profile: 'release:android',
          offline: 'verify',
          native: ':app:testReleaseUnitTest',
          smoke: 'install + startup',
          replay: 'tests/device',
          agentLive: 'not-run',
          offlineDevice: 'not-run',
          visualBaseline: 'not-run'
        }
      });
      expect(result.output.join('\n')).not.toContain('certificate SHA-256 digest');
    }
  );

  it.each(buildFailures)('stops at failed %s without publishing a manifest', (failure) => {
    const result = failedRelease({ failure });
    expect(result.events.at(-1)).toBe(failure);
    expect(result.packageText).toBe(packageText);
  });

  it.each([
    ['release', 'package'],
    ['release', 'versionCode'],
    ['release', 'versionName'],
    ['release', 'abi'],
    ['built-smoke', 'versionCode'],
    ['smoke', 'abi']
  ] satisfies [Artifact, BadgingField][])(
    'stops before Smoke or manifest when the %s APK declares a different %s',
    (artifact, field) => {
      const result = failedRelease({ badgingMismatch: { artifact, field } });
      expect(result.events.at(-1)).toBe(`${artifact}-apk-identity`);
      expect(result.events).not.toContain('smoke');
      expect(result.output.join('\n')).toContain('APK 包名、版本或 ABI 与发布配置不一致');
    }
  );

  it.each(['release', 'built-smoke', 'smoke'] as const)(
    'rejects an unreadable or proof-only %s manifest before device access (RELEASE-01)',
    (artifact) => {
      for (const cause of ['proof', 'empty'] as const) {
        const result = failedRelease({ invalidManifest: { artifact, cause } });
        expect(result.events.at(-1)).toBe(`${artifact}-manifest-check`);
        expect(result.events).not.toContain('smoke');
        expect(result.output.join('\n')).toContain('APK 清单');
      }
    }
  );

  it.each([
    ['fixture-replays', 'targeted'],
    ['./tests/device/', 'full']
  ])('records the Replay scope for %s when the full JavaScript checks run', (directory, verificationScope) => {
    const result = release({ args: ['--replay-directory', directory] });
    expect(result.exitCode).toBe(0);
    expect(result.events).toContain('verify');
    expect(result.manifest).toMatchObject({ verificationScope });
  });

  it('forwards a targeted Replay directory and records the explicitly reduced verification scope', () => {
    const result = release({ args: ['--skip-verify', '--replay-directory', 'fixture-replays'] });
    expect(result.exitCode).toBe(0);
    expect(result.events).not.toContain('verify');
    expectIncludes(result.events, 'patch-verify', 'build-composer');
    expect(result.events.indexOf('patch-verify')).toBeLessThan(result.events.indexOf('build-composer'));
    expect(result.events.indexOf('build-composer')).toBeLessThan(result.events.indexOf('prebuild'));
    const tracked = result.commands.find((command) => command.command === 'git' && command.args[0] === 'ls-files');
    expect(tracked?.args).toContain(nestedPatch);
    expect(tracked?.args).not.toContain('patches/vendor/README.md');
    expect(result.events).toContain('baseline');
    expect(result.manifest).toMatchObject({
      verificationScope: 'targeted',
      verification: { offline: 'patch-artifacts + build:composer', replay: 'custom', agentLive: 'not-run' }
    });
    expect(result.commands.find((command) => command.args.includes('smoke:android'))?.args).toEqual([
      'run',
      'smoke:android',
      '--',
      path.join(root, 'dist/android/.verify-fixture/app-x86_64-smoke-dev.apk'),
      '--replay-directory',
      'fixture-replays'
    ]);
  });

  it.each([{ args: [] }, { args: ['--skip-verify'] }])(
    'rejects an untracked nested patch with args $args',
    ({ args }) => {
      const result = failedRelease({ args, failure: 'untracked-patch' });
      expect(result.output.join('\n')).toContain(nestedPatch);
      expectExcludes(result.events, 'prebuild', 'assemble');
    }
  );

  it.each(reducedFailures)('stops before prebuild if %s fails when skipping full verification', (failure) => {
    const result = failedRelease({ args: ['--skip-verify'], failure });
    expect(result.events.at(-1)).toBe(failure);
    expectExcludes(result.events, 'prebuild', 'assemble');
  });
});
