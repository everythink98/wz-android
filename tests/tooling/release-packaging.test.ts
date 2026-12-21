import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporaryDirectory';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { XMLParser } from 'fast-xml-parser';
import { parse as parseYaml } from 'yaml';
import { expectExcludes, expectIncludes } from '../unit/checks';

const rootDir = path.resolve(__dirname, '../..');

function readProjectFile(...parts: string[]) {
  return readFileSync(path.join(rootDir, ...parts), 'utf8');
}

function readNativePlugin(directory: string) {
  const sources = ['modules', 'forum-platform', 'android', 'src', 'main', 'java', 'com', 'wz', 'reader', directory];
  return [
    readProjectFile('plugins', 'withForumPlatform.js'),
    readProjectFile('modules', 'forum-platform', 'android', 'build.gradle'),
    ...readdirSync(path.join(rootDir, ...sources))
      .filter((name) => name.endsWith('.kt'))
      .map((name) => readProjectFile(...sources, name))
  ].join('\n');
}

describe('Android release packaging guards', () => {
  const app = JSON.parse(readProjectFile('app.json'));
  const pkg = JSON.parse(readProjectFile('package.json'));
  const pluginOptions = (name: string) =>
    app.expo.plugins.find((plugin: unknown) => Array.isArray(plugin) && plugin[0] === name)?.[1];
  const buildProperties = pluginOptions('expo-build-properties')?.android;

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

  it('keeps the complete verification entrypoint in CI', () => {
    const ciWorkflow = parseYaml(readProjectFile('.github', 'workflows', 'ci.yml'));
    expect(pkg.scripts.verify).toBe('node scripts/run-verify.mjs');
    expect(pkg.scripts['pretest:ui']).toBe('npm run build:composer');
    expect(pkg.scripts.typecheck).toMatch(/^tsc\b/);
    for (const flag of [
      '--noEmit',
      '--noUnusedLocals',
      '--noUnusedParameters',
      '--allowUnreachableCode false',
      '--allowUnusedLabels false'
    ]) {
      expect(pkg.scripts.typecheck).toContain(flag);
    }
    expect(pkg.scripts.lint).toContain('--max-warnings=0');
    expect(pkg.scripts.lint).not.toContain('--cache');
    expect(pkg.scripts.test).toMatch(/^vitest run\b/);
    expect(pkg.scripts.test).toContain('--sequence.shuffle');
    expect(pkg.scripts['test:ui']).toMatch(/^jest\b/);
    expect(pkg.scripts['test:ui']).toContain('--randomize');
    expect(pkg.scripts['test:ui']).toContain('--showSeed');
    type WorkflowJob = {
      if?: unknown;
      'continue-on-error'?: unknown;
      steps: { if?: unknown; 'continue-on-error'?: unknown; run?: string }[];
    };
    const gatingCommands = (job: WorkflowJob) => {
      expect(job.if).toBeUndefined();
      expect(job['continue-on-error'] ?? false).toBe(false);
      return job.steps.flatMap((step) =>
        step.run && step.if === undefined && !step['continue-on-error'] ? [step.run] : []
      );
    };
    expect(gatingCommands(ciWorkflow.jobs.test)).toContain('npm run verify');
    expect(gatingCommands(ciWorkflow.jobs['node-compat'])).toEqual(
      expect.arrayContaining([
        'npm ci --engine-strict',
        'npm run check:architecture',
        'npm run test:tooling:node',
        'npm run test:scripts',
        'npm run check:docs',
        'node scripts/check-version.mjs',
        'npx vitest run tests/tooling'
      ])
    );
    const python = gatingCommands(ciWorkflow.jobs.python);
    const install = python.findIndex(
      (command) =>
        command.startsWith('python -m pip install ') &&
        /\bnumpy\b/.test(command) &&
        /\bopencv-python-headless\b/.test(command)
    );
    expect(install).toBeGreaterThanOrEqual(0);
    expect(python.indexOf('python -B scripts/run-python-tests.py tests/tooling')).toBeGreaterThan(install);
  });

  it.each([
    ['test:tooling:node', 'tests/tooling'],
    ['test:scripts', 'scripts']
  ])('%s runs every Node test file and rejects an empty suite', (script, directory) => {
    const command = pkg.scripts[script];
    const fixture = temporaryDirectory('wz-node-tests-');
    mkdirSync(path.join(fixture, 'scripts'));
    copyFileSync(path.join(rootDir, 'scripts/run-node-tests.mjs'), path.join(fixture, 'scripts/run-node-tests.mjs'));
    const nested = path.join(fixture, directory, 'nested');
    mkdirSync(nested, { recursive: true });
    const run = () => spawnSync(command, { cwd: fixture, encoding: 'utf8', shell: true });
    expect(run().status).not.toBe(0);

    writeFileSync(
      path.join(fixture, directory, 'first.test.mjs'),
      "import { test } from 'node:test'; import { writeFileSync } from 'node:fs'; test('first', () => writeFileSync('visited', 'first'));"
    );
    expect(run().status).toBe(0);
    expect(readFileSync(path.join(fixture, 'visited'), 'utf8')).toBe('first');
    const added = path.join(nested, 'added.test.mjs');
    writeFileSync(
      added,
      "import { test } from 'node:test'; test('added', () => { throw new Error('added case ran') });"
    );
    const failure = run();
    expect(failure.status).toBe(1);
    expect(failure.stdout).toContain('added case ran');
    for (const source of ['export {};', "import { test } from 'node:test'; test.skip('disabled');"]) {
      writeFileSync(added, source);
      const invalid = run();
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain('added.test.mjs');
    }
  });

  it('backs the Android appearance setting with Expo SystemUI', () => {
    expect(app.expo.userInterfaceStyle).toBe('light');
    expect(pkg.dependencies['expo-system-ui']).toBeDefined();
  });

  it('defaults Gradle APK splits to arm64 and accepts the requested release ABIs', () => {
    const gradle = readProjectFile('scripts', 'android-release-apk.gradle');
    expect(gradle).toContain('project.findProperty("releaseApkAbis") ?: "arm64-v8a"');
    expect(gradle).toContain('include(*requestedReleaseAbis)');
    expect(gradle).not.toContain('armeabi-v7a');
  });

  it('pins the installed application signer used by release verification', () => {
    expect(app.expo.extra.releaseSignerSha256).toBe('6cb2f2a6034e18b7b82315e46e515b909817b9a211ee0f02c3c39224ef5bdd66');
  });

  it('compresses release native libraries and leaves the JS bundle uncompressed', () => {
    expect(buildProperties).toMatchObject({
      enableMinifyInReleaseBuilds: true,
      enableShrinkResourcesInReleaseBuilds: true,
      enableBundleCompression: false,
      useLegacyPackaging: true
    });
    expect(buildProperties?.extraProguardRules.split('\n')).toContain('-dontoptimize');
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

  it('registers the Android network transports and disallows direct fallback', () => {
    const plugin = readNativePlugin('network');

    expect(app.expo.plugins).toContain('./plugins/withForumPlatform');
    expectExcludes(plugin, '-ignorewarnings', '-dontwarn android.**');
    expectIncludes(
      plugin,
      'OkHttpClientProvider.setOkHttpClientFactory',
      'NetworkingModule.setCustomClientBuilder',
      'FrescoModule.setNetworkFetcherFactory',
      'CloseSafeGlideUrlWrapperLoader.Factory',
      'org.chromium.net:cronet-bundled:500.0.2',
      'com.google.net.cronet:cronet-okhttp:0.1.1',
      "exclude group: 'com.squareup.okhttp3', module: 'okhttp'",
      "exclude group: 'com.squareup.okio', module: 'okio'",
      "exclude group: 'org.chromium.net', module: 'cronet-api'",
      'RedirectStrategy.withoutRedirects()',
      'CronetProxyOptions.ALL_PROXIES_FAILED_BEHAVIOR_DISALLOW_DIRECT',
      'androidx.webkit:webkit:1.17.0',
      "testImplementation('junit:junit:4.13.2')"
    );
  });

  it('keeps preview region decoding independent from the network proxy', () => {
    const networkPlugin = readNativePlugin('network');
    const previewPlugin = readProjectFile(
      'modules/forum-platform/android/src/main/java/com/wz/reader/media/PreviewRegionImageView.kt'
    );

    expect(networkPlugin).not.toContain('PreviewRegionImage');
    expect(previewPlugin).not.toMatch(/\b(?:NetworkProxyRuntime|NetworkProxyModule|okhttp3)\b/);
    // The device test observes the dispatched size and pixels. Keep the region-only decoder boundary here.
    expect(previewPlugin).toContain('BitmapRegionDecoder');
  });

  it('packages the SVG bridge with the image transport and excludes privileged WebView APIs', () => {
    const plugin = readNativePlugin('svg');

    // The real chunked responses and request purpose are verified in SvgRendererInstrumentedTest.
    expect(plugin).toContain('NetworkProxyRuntime.imageCallFactory');
    expectExcludes(
      plugin,
      'addJavascriptInterface',
      'allowFileAccessFromFileURLs',
      'allowUniversalAccessFromFileURLs',
      'databaseEnabled'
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
          exclude: [
            { domain: 'sharedpref', path: 'SecureStore' },
            { domain: 'sharedpref', path: 'SecureStore.xml.bak' }
          ]
        })
      );
      expect(section.include, name).toHaveLength(includes.length);
    }
  });

  it('keeps the development tools button out of product hit testing', () => {
    expect(app.expo.plugins).toContainEqual(['expo-dev-client', { toolsButton: false }]);
  });

  it('rejects largeHeap, GeckoView, and JS-level Cronet dependencies across app config, plugins, and manifests', () => {
    const allJsDependencies = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})];
    expect(allJsDependencies.filter((name) => /geckoview|cronet/iu.test(name))).toEqual([]);

    const appJsonText = readProjectFile('app.json');
    expect(appJsonText).not.toMatch(/largeHeap|geckoview/iu);

    const pluginFiles = readdirSync(path.join(rootDir, 'plugins'), { recursive: true, encoding: 'utf8' }).filter(
      (entry) => /\.(?:js|cjs|mjs)$/u.test(entry)
    );
    for (const file of pluginFiles) {
      expect(readProjectFile('plugins', file), `plugins/${file}`).not.toMatch(/largeHeap|geckoview/iu);
    }

    const moduleDirs = readdirSync(path.join(rootDir, 'modules'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    for (const moduleName of moduleDirs) {
      const manifest = path.join('modules', moduleName, 'android', 'src', 'main', 'AndroidManifest.xml');
      expect(readProjectFile(manifest), manifest).not.toMatch(/largeHeap|geckoview/iu);
      const gradle = path.join('modules', moduleName, 'android', 'build.gradle');
      expect(readProjectFile(gradle), gradle).not.toMatch(/geckoview/iu);
    }
  });
});
