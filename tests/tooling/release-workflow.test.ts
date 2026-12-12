import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { RELEASE_REQUIRED_TRACKED_INPUTS, RELEASE_SIGNING_ENV_NAMES } from '../../scripts/release-environment.mjs';
import { nativeTestTasks } from '../../scripts/native-test-plan.mjs';

const root = path.resolve(__dirname, '../..');
const signer = 'a'.repeat(64);
const revision = 'b'.repeat(40);
const enginesNode = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).engines.node as string;
const packageText = `${JSON.stringify({ name: 'release-fixture', engines: { node: enginesNode }, scripts: {} })}\n`;
const apkBytes = Buffer.from('synthetic release APK');
const lockBytes = Buffer.from('synthetic package lock');
const nestedPatch = 'patches/vendor/fixture+1.0.0.patch';

type Command = { command: string; args: string[]; env: Record<string, string> };
type Artifact = 'release' | 'built-smoke' | 'smoke';
type BadgingField = 'package' | 'versionCode' | 'versionName' | 'abi';
type Failure =
  | 'node'
  | 'checkout'
  | 'tracked-input'
  | 'untracked-patch'
  | 'keystore'
  | 'java'
  | 'baseline'
  | 'verify'
  | 'patch-verify'
  | 'build-composer'
  | 'prebuild'
  | 'compile'
  | 'assemble'
  | 'release-signer'
  | 'built-smoke-signer'
  | 'smoke-signer'
  | 'smoke';

// Execute the production entry and helpers. All files, processes and archive I/O stay inside this fixture.
function release(
  options: {
    args?: string[];
    failure?: Failure;
    platform?: string;
    nodeVersion?: string;
    badgingMismatch?: { artifact: Artifact; field: BadgingField };
  } = {}
) {
  const files = new Map<string, Buffer>();
  const put = (name: string, value: string | Buffer) => files.set(path.resolve(root, name), Buffer.from(value));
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
  for (const file of RELEASE_REQUIRED_TRACKED_INPUTS.filter((name) => name.startsWith('patches/'))) {
    put(file, 'synthetic dependency patch');
  }
  put(nestedPatch, 'synthetic dependency patch');
  put('patches/vendor/README.md', 'synthetic patch notes');
  put('fixture-release.keystore', 'synthetic keystore');
  put('android/app/debug.keystore', 'synthetic debug keystore');
  put('fixture-sdk/build-tools/36.0.0/lib/apksigner.jar', 'synthetic signer');
  const appTests = nativeTestTasks[':app:testReleaseUnitTest'];
  for (const owner of appTests.classes) {
    const name = owner.slice(owner.lastIndexOf('.') + 1);
    const pkg = owner.slice(0, owner.lastIndexOf('.'));
    put(`tests/native/${name}.kt`, `package ${pkg}\nclass ${name} { @Test fun behavior() {} }`);
  }
  put(
    'android/gradle/wrapper/gradle-wrapper.properties',
    'distributionUrl=https://example.invalid/gradle-9.1.0-bin.zip'
  );
  put(
    '.env.release.local',
    [
      `WZ_ANDROID_KEYSTORE_PATH=${options.failure === 'keystore' ? 'missing.keystore' : 'fixture-release.keystore'}`,
      'WZ_ANDROID_KEYSTORE_PASSWORD=fixture-store-password',
      'WZ_ANDROID_KEY_ALIAS=fixture-release',
      'WZ_ANDROID_KEY_PASSWORD=fixture-key-password',
      'WZ_ANDROID_SMOKE_DEVICE=fixture-device',
      'WZ_ANDROID_SMOKE_ABI=x86_64'
    ].join('\n')
  );
  const commands: Command[] = [];
  const events: string[] = [];
  const output: string[] = [];
  const exitListeners = new Set<() => void>();
  let exitCode = 0;
  const stopped = new Error('fixture process exited');
  const patchDir = path.join(root, 'patches');
  const children = (name: string) => [...files.keys()].filter((file) => file.startsWith(`${name}${path.sep}`));
  const fs = {
    mkdirSync() {},
    mkdtempSync: (prefix: string) => prefix + 'fixture',
    rmdirSync() {},
    readFileSync(name: string, encoding?: string) {
      const data = files.get(name);
      if (!data) throw new Error(`Unexpected fixture read: ${name}`);
      return encoding ? data.toString('utf8') : data;
    },
    writeFileSync(name: string, value: string) {
      files.set(name, Buffer.from(value));
      if (name.endsWith('release-manifest.json')) events.push('manifest');
    },
    existsSync: (name: string) => files.has(name) || children(name).length > 0,
    statSync: (name: string) => ({
      isFile: () => files.has(name),
      isDirectory: () => children(name).length > 0,
      mtimeMs: Date.now()
    }),
    readdirSync: (name: string) => {
      if (name === patchDir || name.startsWith(`${patchDir}${path.sep}`)) {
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
      const tracked = options.failure === 'tracked-input' ? [] : [...RELEASE_REQUIRED_TRACKED_INPUTS];
      if (options.failure !== 'untracked-patch') tracked.push(nestedPatch);
      stdout =
        args[0] === 'ls-files'
          ? tracked.join(args.includes('-z') ? '\0' : '\n')
          : args[0] === 'rev-parse'
            ? revision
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
      put(
        'package.json',
        JSON.stringify({ name: 'release-fixture', engines: { node: enginesNode }, scripts: { ios: 'expo run:ios' } })
      );
    } else if (args.includes(':app:testReleaseUnitTest')) {
      stage = 'compile';
      for (const name of appTests.classes)
        put(
          `${appTests.reports}/TEST-${name}.xml`,
          `<testsuite name="${name}" tests="1"><testcase classname="${name}" name="behavior"/></testsuite>`
        );
    } else if (args.includes(':app:assembleRelease')) {
      stage = 'assemble';
      for (const abi of ['arm64-v8a', 'x86_64'])
        put(`android/app/build/outputs/apk/release/app-${abi}-release.apk`, apkBytes);
    } else if (/^aapt2(?:\.exe)?$/.test(path.basename(command))) {
      const apk = args[2]!;
      const artifact: Artifact = apk.endsWith('smoke-dev.apk')
        ? 'smoke'
        : apk.endsWith('app-arm64-v8a-release.apk')
          ? 'release'
          : 'built-smoke';
      stage = `${artifact}-apk-identity`;
      const badging = options.badgingMismatch?.artifact === artifact ? options.badgingMismatch.field : undefined;
      const packageName = badging === 'package' ? 'fixture.old.reader' : 'fixture.reader';
      const code = badging === 'versionCode' ? 41 : 42;
      const version = badging === 'versionName' ? '1.2.2' : '1.2.3';
      const abi = badging === 'abi' ? 'armeabi-v7a' : artifact === 'release' ? 'arm64-v8a' : 'x86_64';
      stdout = `package: name='${packageName}' versionCode='${code}' versionName='${version}'\nnative-code: '${abi}'`;
    } else if (args.includes('sign')) {
      stage = 'sign-smoke';
      fs.writeFileSync(args[args.indexOf('--out') + 1]!, 'synthetic smoke APK');
    } else if (args.includes('--print-certs')) {
      const smoke = args.at(-1)!.endsWith('smoke-dev.apk');
      stage = smoke
        ? 'smoke-signer'
        : args.at(-1)!.endsWith('app-arm64-v8a-release.apk')
          ? 'release-signer'
          : 'built-smoke-signer';
      const digest = options.failure === stage ? (smoke ? signer : 'c'.repeat(64)) : smoke ? 'd'.repeat(64) : signer;
      stdout = `Signer #1 certificate SHA-256 digest: ${digest}`;
    } else if (args.includes('smoke:android')) stage = 'smoke';
    else throw new Error(`Unexpected fixture command: ${command} ${args.join(' ')}`);
    if (stage) events.push(stage);
    return { status: options.failure === stage && !stage.endsWith('signer') ? 1 : 0, stdout, stderr: '' };
  };
  const modules = new Map<string, { exports: unknown }>();
  const load = (filename: string): unknown => {
    const cached = modules.get(filename);
    if (cached) return cached.exports;
    const module = { exports: {} };
    modules.set(filename, module);
    const source = readFileSync(filename, 'utf8').replaceAll(
      'import.meta.url',
      JSON.stringify(pathToFileURL(filename).href)
    );
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    }).outputText;
    runInNewContext(code, {
      module,
      exports: module.exports,
      console: { log: (value: string) => output.push(value), error: (value: string) => output.push(value) },
      process: {
        platform: options.platform || 'win32',
        execPath: path.join(root, 'fixture-node/node.exe'),
        versions: { node: options.failure === 'node' ? '25.2.1' : options.nodeVersion || '22.23.2' },
        env: { ANDROID_HOME: path.join(root, 'fixture-sdk'), WZ_ANDROID_KEY_PASSWORD: 'inherited-fixture-password' },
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
        if (['node:path', 'node:url', 'node:crypto', 'fast-xml-parser'].includes(name)) return require(name);
        if (name === './diagnostic-symbols.mjs') return { archiveDiagnosticSymbols: () => events.push('archive') };
        if (
          [
            './release-environment.mjs',
            './android-sdk.mjs',
            './apk-signing.cjs',
            './device-apk-signer.mjs',
            './native-test-plan.mjs'
          ].includes(name)
        )
          return load(path.resolve(path.dirname(filename), name));
        throw new Error(`Unexpected fixture import: ${name}`);
      }
    });
    return module.exports;
  };
  try {
    load(path.join(root, 'scripts/release-android.mjs'));
  } catch (error) {
    if (error !== stopped) throw error;
  } finally {
    exitListeners.forEach((listener) => listener());
  }
  const manifestPath = path.join(root, 'android/app/build/outputs/apk/release/release-manifest.json');
  const manifest: unknown = files.has(manifestPath) ? JSON.parse(files.get(manifestPath)!.toString()) : undefined;
  return {
    commands,
    events,
    output,
    exitCode,
    packageText: files.get(path.join(root, 'package.json'))!.toString(),
    manifest
  };
}

describe('release entry execution', () => {
  it.each(['24.22.1', '26.12.1'])('runs the release workflow and records Node %s provenance', (nodeVersion) => {
    const result = release({ nodeVersion });
    expect(result.exitCode).toBe(0);
    expect(result.events).toContain('verify');
    expect(result.events).toContain('manifest');
    expect(result.manifest).toMatchObject({ nodeVersion });
  });

  it.each([
    ['node', '正式发布要求 Node'],
    ['checkout', 'clean Git checkout'],
    ['tracked-input', '缺少已跟踪输入'],
    ['keystore', 'keystore 不是普通文件'],
    ['java', '无法读取可信的 Java 版本']
  ] satisfies [Failure, string][])('rejects invalid %s before verification or build work', (failure, message) => {
    const result = release({ failure });
    expect(result.exitCode).toBe(1);
    expect(result.events).toEqual([]);
    expect(result.output.join('\n')).toContain(message);
    expect(result.manifest).toBeUndefined();
  });

  it.each(['win32', 'linux'])(
    'isolates signing credentials and writes verified provenance after Smoke on %s',
    (platform) => {
      const result = release({ platform });
      expect(result.exitCode).toBe(0);
      expect(result.events).toEqual([
        'baseline',
        'verify',
        'prebuild',
        'compile',
        'assemble',
        'release-apk-identity',
        'release-signer',
        'built-smoke-apk-identity',
        'built-smoke-signer',
        'sign-smoke',
        'smoke-apk-identity',
        'smoke-signer',
        'smoke',
        'archive',
        'manifest'
      ]);
      expect(result.packageText).toBe(packageText);
      const assembly = result.commands.filter((command) => command.args.includes(':app:assembleRelease'));
      expect(assembly).toHaveLength(1);
      expect(assembly[0]!.args).toContain('-PreleaseApkAbis=arm64-v8a,x86_64');
      expect(assembly[0]!.env.WZ_ANDROID_KEYSTORE_PATH).toBe(path.join(root, 'fixture-release.keystore'));
      for (const command of result.commands) {
        for (const key of RELEASE_SIGNING_ENV_NAMES) {
          if (command === assembly[0]) expect(command.env[key]).toBeTruthy();
          else expect(command.env).not.toHaveProperty(key);
        }
      }
      expect(result.manifest).toEqual({
        apkName: 'app-arm64-v8a-release.apk',
        sha256: createHash('sha256').update(apkBytes).digest('hex'),
        packageName: 'fixture.reader',
        versionName: '1.2.3',
        versionCode: 42,
        signerSha256: signer,
        gitSha: revision,
        packageLockSha256: createHash('sha256').update(lockBytes).digest('hex'),
        nodeVersion: '22.23.2',
        npmVersion: '10.9.3',
        javaVersion: 'openjdk version "17.0.12"',
        gradleVersion: '9.1.0',
        builtAbis: ['arm64-v8a', 'x86_64'],
        verificationScope: 'full'
      });
      expect(result.output.join('\n')).not.toContain('certificate SHA-256 digest');
    }
  );

  it.each<Failure>([
    'baseline',
    'verify',
    'prebuild',
    'compile',
    'assemble',
    'release-signer',
    'built-smoke-signer',
    'smoke-signer',
    'smoke'
  ])('stops at failed %s without publishing a manifest', (failure) => {
    const result = release({ failure });
    expect(result.exitCode).toBe(1);
    expect(result.events.at(-1)).toBe(failure);
    expect(result.manifest).toBeUndefined();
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
      const result = release({ badgingMismatch: { artifact, field } });
      expect(result.exitCode).toBe(1);
      expect(result.events.at(-1)).toBe(`${artifact}-apk-identity`);
      expect(result.events).not.toContain('smoke');
      expect(result.output.join('\n')).toContain('APK 包名、版本或 ABI 与发布配置不一致');
      expect(result.manifest).toBeUndefined();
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
    expect(result.events).toContain('patch-verify');
    expect(result.events).toContain('build-composer');
    expect(result.events.indexOf('patch-verify')).toBeLessThan(result.events.indexOf('build-composer'));
    expect(result.events.indexOf('build-composer')).toBeLessThan(result.events.indexOf('prebuild'));
    const tracked = result.commands.find((command) => command.command === 'git' && command.args[0] === 'ls-files');
    expect(tracked?.args).toContain(nestedPatch);
    expect(tracked?.args).not.toContain('patches/vendor/README.md');
    expect(result.events).toContain('baseline');
    expect(result.manifest).toMatchObject({ verificationScope: 'targeted' });
    expect(result.commands.find((command) => command.args.includes('smoke:android'))?.args).toEqual([
      'run',
      'smoke:android',
      '--',
      path.join(root, 'android/app/build/outputs/apk/release/app-x86_64-smoke-dev.apk'),
      '--replay-directory',
      'fixture-replays'
    ]);
  });

  it.each([{ args: [] }, { args: ['--skip-verify'] }])(
    'rejects an untracked nested patch with args $args',
    ({ args }) => {
      const result = release({ args, failure: 'untracked-patch' });
      expect(result.exitCode).toBe(1);
      expect(result.output.join('\n')).toContain(nestedPatch);
      expect(result.events).not.toContain('prebuild');
      expect(result.events).not.toContain('assemble');
    }
  );

  it.each<Failure>(['patch-verify', 'build-composer'])(
    'stops before prebuild if %s fails when skipping full verification',
    (failure) => {
      const result = release({ args: ['--skip-verify'], failure });
      expect(result.exitCode).toBe(1);
      expect(result.events.at(-1)).toBe(failure);
      expect(result.events).not.toContain('prebuild');
      expect(result.events).not.toContain('assemble');
    }
  );
});

function readProjectFile(...parts: string[]) {
  return readFileSync(path.join(root, ...parts), 'utf8');
}

describe('release workflow trust gates', () => {
  it('fetches the release history and tags in CI', () => {
    const { steps } = parseYaml(readProjectFile('.github', 'workflows', 'ci.yml')).jobs.test;
    const verify = steps.findIndex((step: { run?: string }) => step.run === 'npm run verify');
    expect(verify).toBeGreaterThan(0);
    const checkout = steps
      .slice(0, verify)
      .filter((step: { uses?: string }) => step.uses?.startsWith('actions/checkout@'))
      .at(-1);
    expect(String(checkout?.with?.['fetch-depth'])).toBe('0');
    expect(checkout.if).toBeUndefined();
    expect(checkout['continue-on-error'] ?? false).toBe(false);
  });
});
