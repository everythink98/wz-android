import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporaryDirectory';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { XMLParser } from 'fast-xml-parser';
import { parse as parseYaml } from 'yaml';

const rootDir = path.resolve(__dirname, '../..');

function readProjectFile(...parts: string[]) {
  return readFileSync(path.join(rootDir, ...parts), 'utf8');
}

describe('Android release packaging guards', () => {
  const app = JSON.parse(readProjectFile('app.json'));
  const pkg = JSON.parse(readProjectFile('package.json'));
  const pluginOptions = (name: string) =>
    app.expo.plugins.find((plugin: unknown) => Array.isArray(plugin) && plugin[0] === name)?.[1];
  const buildProperties = pluginOptions('expo-build-properties')?.android;

  // Only count simple commands. With bash -e, a failed nonfinal && list can be hidden by the next line.
  const commands = (run = '') =>
    run
      .trim()
      .split('\n')
      .flatMap((line, index, lines) => {
        if (/[|;#]/.test(line) || (line.includes('&&') && index < lines.length - 1)) return [];
        return line.split('&&').map((part) => part.trim().replace(/\s+/g, ' '));
      });
  const invokes = (script: string) => (command: string) =>
    command === `npm run ${script}` || command === `npm run-script ${script}` || command === pkg.scripts[script];

  it('provides one native lossless WebP for the splash and React placeholder', () => {
    const splash = pluginOptions('expo-splash-screen');
    expect(splash.image).toBeUndefined();
    const drawable = new XMLParser({ ignoreAttributes: false }).parse(readProjectFile(splash.drawable.icon)).inset;
    expect(drawable['@_android:drawable']).toBe('@drawable/reader_app_icon');
    // Fixed dp child sizes do not follow Android 12+ system icon bounds and crop the artwork.
    expect(drawable['@_android:inset']).toMatch(/%$/);
    expect(parseFloat(drawable['@_android:inset']) / 100).toBeCloseTo((288 - 200) / 2 / 288, 7);
    const resources = path.join(rootDir, 'modules/forum-platform/android/src/main/res');
    const icons = readdirSync(resources, { recursive: true, encoding: 'utf8' }).filter(
      (file) => path.parse(file).name === 'reader_app_icon'
    );
    expect(icons).toEqual([path.join('drawable-xxxhdpi', 'reader_app_icon.webp')]);
    expect(readFileSync(path.join(resources, icons[0])).toString('ascii', 8, 16)).toBe('WEBPVP8L');
  });

  it('runs strict project checks before accepting a release', () => {
    const args = (script: string, tool: string) => {
      const [executable, ...flags] = script.trim().split(/\s+/);
      expect(executable).toBe(tool);
      return flags;
    };
    const [verify, ...flags] = args(pkg.scripts.verify, 'node');
    expect(path.resolve(rootDir, verify)).toBe(path.join(rootDir, 'scripts/run-verify.mjs'));
    expect(flags).toEqual([]);
    const beforeUi = [...commands(pkg.scripts['pretest:ui']), commands(pkg.scripts['test:ui'])[0]];
    expect(beforeUi.some(invokes('build:composer'))).toBe(true);
    const typecheck = ts.parseCommandLine(args(pkg.scripts.typecheck, 'tsc'));
    expect(typecheck.errors).toEqual([]);
    expect(typecheck.fileNames).toEqual([]);
    expect(typecheck.options).toMatchObject({
      noEmit: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      allowUnreachableCode: false,
      allowUnusedLabels: false
    });
    const lint = parseArgs({
      args: args(pkg.scripts.lint, 'eslint'),
      allowPositionals: true,
      allowNegative: true,
      options: {
        'max-warnings': { type: 'string' },
        cache: { type: 'boolean', default: false },
        concurrency: { type: 'string' }
      }
    });
    expect(lint.positionals).toEqual(['.']);
    expect(lint.values).toMatchObject({ 'max-warnings': '0', cache: false });
  });

  it('requires full history before verification and keeps the other CI checks mandatory', () => {
    const ciWorkflow = parseYaml(readProjectFile('.github', 'workflows', 'ci.yml'));
    type Step = {
      if?: unknown;
      'continue-on-error'?: unknown;
      uses?: string;
      with?: Record<string, unknown>;
      run?: string;
    };
    const required = (step: Step) => step.if === undefined && !(step['continue-on-error'] ?? false);
    const lines = (step: Step) => (step.run && required(step) ? commands(step.run) : []);
    const gatingCommands = (job: Step & { steps: Step[] }) => {
      expect(required(job)).toBe(true);
      return job.steps.flatMap(lines);
    };
    const test = ciWorkflow.jobs.test;
    expect(required(test)).toBe(true);
    const verify = test.steps.findIndex((step: Step) => lines(step).some(invokes('verify')));
    expect(verify).toBeGreaterThan(0);
    const checkout = test.steps.slice(0, verify).findLast((step: Step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout).toBeDefined();
    expect(required(checkout)).toBe(true);
    expect(String(checkout.with?.['fetch-depth'])).toBe('0');
    const transport = gatingCommands(ciWorkflow.jobs.transport);
    expect(
      transport.some((line) => {
        const args = line.split(' ');
        const command = args[0] === '&' ? args[1] : args[0];
        return command?.includes('ctest') && args.includes('--no-tests=error');
      })
    ).toBe(true);
    const android = gatingCommands(ciWorkflow.jobs.android).map((line) => line.split(' '));
    expect(
      android.some(
        (args) =>
          args[0] === 'node' &&
          args[1] === 'scripts/run-related-native-tests.mjs' &&
          !args.includes('--plan') &&
          (args.includes('--base') || args.includes('--all'))
      )
    ).toBe(true);
    expect(
      android.some(
        (args) =>
          args[0] === './gradlew' &&
          args.includes(':app:checkReleasePackaging') &&
          args.some(
            (arg, i) =>
              (arg === '-I' || arg === '--init-script') && args[i + 1] === '../tests/tooling/release-packaging.gradle'
          )
      )
    ).toBe(true);
    const node = gatingCommands(ciWorkflow.jobs['node-compat']);
    for (const script of ['check:architecture', 'test:scripts', 'check:docs'])
      expect(node.some(invokes(script)), script).toBe(true);
    expect(node).toEqual(
      expect.arrayContaining([
        'npm ci --engine-strict',
        'node scripts/check-version.mjs',
        'npx vitest run tests/tooling'
      ])
    );
    const python = gatingCommands(ciWorkflow.jobs.python);
    const run = python.indexOf('python -B scripts/run-python-tests.py tests/tooling');
    expect(run).toBeGreaterThan(0);
    const installs = python
      .slice(0, run)
      .filter((line) => line.startsWith('python -m pip install '))
      .join(' ');
    expect(installs).toMatch(/\bnumpy\b/);
    expect(installs).toMatch(/\bopencv-python-headless\b/);
  });

  it('requires both Node directories, discovers nested tests and rejects incomplete execution', () => {
    const fixture = temporaryDirectory('wz-node-tests-');
    const run = () => spawnSync(pkg.scripts['test:scripts'], { cwd: fixture, encoding: 'utf8', shell: true });
    const test = "import { test } from 'node:test'; test('runs', () => {});";
    const dirs = ['scripts', 'tests/tooling'];
    for (const dir of dirs) mkdirSync(path.join(fixture, dir, 'nested'), { recursive: true });
    copyFileSync(path.join(rootDir, 'scripts/run-node-tests.mjs'), path.join(fixture, 'scripts/run-node-tests.mjs'));
    const file = (dir: string) => path.join(fixture, dir, 'first.test.mjs');
    for (const dir of dirs) {
      writeFileSync(file(dir), test);
      expect(run().status).not.toBe(0);
      unlinkSync(file(dir));
    }
    for (const dir of dirs) writeFileSync(file(dir), test);
    for (const dir of dirs) {
      const added = path.join(fixture, dir, 'nested/added.test.mjs');
      writeFileSync(added, test + "test('fails', () => { throw new Error('added case ran') });");
      const failure = run();
      expect(failure.status).toBe(1);
      expect(failure.stdout).toContain('added case ran');
      writeFileSync(added, test);
    }
    expect(run().status).toBe(0);
    for (const source of ['export {};', test + "test.skip('disabled');", test + "test.todo('unfinished');"]) {
      writeFileSync(path.join(fixture, 'scripts/nested/added.test.mjs'), source);
      const invalid = run();
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain('added.test.mjs');
    }
  });

  it('backs the Android appearance setting with Expo SystemUI', () => {
    expect(app.expo.userInterfaceStyle).toBe('light');
    expect(pkg.dependencies['expo-system-ui']).toBeDefined();
  });

  it('pins the installed application signer used by release verification', () => {
    expect(app.expo.extra.releaseSignerSha256).toBe('6cb2f2a6034e18b7b82315e46e515b909817b9a211ee0f02c3c39224ef5bdd66');
  });

  it('enables release optimization, compresses native libraries and leaves the JS bundle uncompressed', () => {
    expect(buildProperties).toMatchObject({
      enableMinifyInReleaseBuilds: true,
      enableShrinkResourcesInReleaseBuilds: true,
      enableBundleCompression: false,
      useLegacyPackaging: true
    });
    const rules = buildProperties.extraProguardRules.split('\n').map((rule: string) => rule.trim());
    expect(rules).not.toContain('-dontoptimize');
    expect(rules).not.toContain('-ignorewarnings');
    expect(rules).not.toContain('-dontwarn android.**');
  });

  it('keeps the RN fetch implementation and reviewed Expo version exceptions explicit', () => {
    expect(readProjectFile('.env').trim()).toBe('EXPO_PUBLIC_USE_RN_FETCH=1');
    expect(pkg.expo.install.exclude).toEqual(['@react-native-async-storage/async-storage']);
  });

  it('packages the patched React Android implementation from source', () => {
    expect(buildProperties?.buildReactNativeFromSource).toBe(true);
    expect(pkg.expo.autolinking.android.buildFromSource).toEqual(
      expect.arrayContaining([
        'expo-blur',
        'expo-document-picker',
        'expo-file-system',
        'expo-image',
        'expo-video',
        'expo-sharing'
      ])
    );
  });

  it('limits media library permissions to photos', () => {
    expect(pluginOptions('expo-media-library')?.granularPermissions).toEqual(['photo']);
    expect(app.expo.android.blockedPermissions).toEqual(['android.permission.SYSTEM_ALERT_WINDOW']);
  });

  it('applies the private-store exclusion and Reader database backup rules to each Android backup path', async () => {
    expect(app.expo.plugins).toContainEqual(['expo-secure-store', { configureAndroidBackup: false }]);
    expect(app.expo.plugins).toContain('./plugins/withReaderDataBackup');
    expect(app.expo.plugins.some((plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-video')).toBe(false);
    const config = require('../../plugins/withReaderDataBackup')({ name: 'test', slug: 'test' });
    const projectRoot = temporaryDirectory('wz-reader-backup-rules-');
    const modRequest = { platformProjectRoot: projectRoot };
    const manifest = await config.mods.android.manifest({
      ...config,
      modRequest,
      modResults: { manifest: { application: [{ $: {} }] } }
    });
    await config.mods.android.dangerous({ ...config, modRequest, modResults: {} });
    const appAttributes = manifest.modResults.manifest.application[0].$;
    const xml = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '',
      isArray: (name) => name === 'include' || name === 'exclude'
    });
    const readRules = (reference: string) => {
      expect(reference).toMatch(/^@xml\/\w+$/);
      const file = path.join(projectRoot, 'app/src/main/res/xml', reference.slice('@xml/'.length) + '.xml');
      return xml.parse(readFileSync(file, 'utf8'));
    };
    const legacy = readRules(appAttributes['android:fullBackupContent'])['full-backup-content'];
    const modern = readRules(appAttributes['android:dataExtractionRules'])['data-extraction-rules'];
    const includes = [
      { domain: 'sharedpref', path: '.' },
      { domain: 'file', path: 'SQLite/reader-data.db' },
      { domain: 'file', path: 'SQLite/reader-data.db-wal' },
      { domain: 'file', path: 'SQLite/reader-data.db-shm' }
    ];
    for (const [name, section] of Object.entries({
      'full-backup-content': legacy,
      'cloud-backup': modern['cloud-backup'],
      'device-transfer': modern['device-transfer']
    })) {
      expect(section, name).toEqual(
        expect.objectContaining({
          include: expect.arrayContaining(includes),
          exclude: expect.arrayContaining(
            ['SecureStore', 'yuetan.transport.provider', 'wz_linuxdo_otp_key_meta'].flatMap((key) => [
              { domain: 'sharedpref', path: key },
              { domain: 'sharedpref', path: key + '.xml.bak' }
            ])
          )
        })
      );
      expect(section.include, name).toHaveLength(includes.length);
    }
  });

  it('keeps the development tools button out of product hit testing', () => {
    expect(app.expo.plugins).toContainEqual(['expo-dev-client', { toolsButton: false }]);
  });

  it('includes application entries in the Android startup profile', () => {
    const profile = readProjectFile('dev/android-baseline-profile/profile/baseline-prof.txt');
    expect(profile).toMatch(/^[HSP]*Lcom\/wz\/reader\/[\w/$]+;/mu);
  });
});
