import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { XMLParser } from 'fast-xml-parser';
import { parse as parseYaml } from 'yaml';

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
  it('provides one native lossless WebP for the splash and React placeholder', () => {
    const app = JSON.parse(readProjectFile('app.json')).expo;
    const splash = app.plugins.find(
      (plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-splash-screen'
    )[1];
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
    const pkg = JSON.parse(readProjectFile('package.json'));
    const ciWorkflow = parseYaml(readProjectFile('.github', 'workflows', 'ci.yml'));
    const verifySteps = String(pkg.scripts.verify).split(/\s*&&\s*/);

    expect(verifySteps).toEqual(
      expect.arrayContaining([
        'npm run lint',
        'npm run format:check',
        'npm run check:architecture',
        'npm run test:architecture',
        'npm test',
        'npm run test:ui',
        'npm run test:docs',
        'npm run check:docs',
        'npm run typecheck',
        'node scripts/check-version.mjs'
      ])
    );
    expect(pkg.scripts['check:unused']).toBeUndefined();
    expect(pkg.scripts['check:react']).toBeUndefined();
    expect(pkg.scripts['pretest:ui']).toBe('npm run build:composer');
    expect(pkg.scripts.typecheck).toBe(
      'tsc --noEmit --noUnusedLocals --noUnusedParameters --allowUnreachableCode false --allowUnusedLabels false'
    );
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
        'npm run test:architecture',
        'npm run test:docs',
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
    ['test:architecture', 'tests/tooling'],
    ['test:docs', 'scripts']
  ])('%s runs every Node test file and rejects an empty suite', (script, directory) => {
    const command = JSON.parse(readProjectFile('package.json')).scripts[script];
    const fixture = mkdtempSync(path.join(tmpdir(), 'wz-node-tests-'));
    try {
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
      writeFileSync(added, 'export {};');
      const empty = run();
      expect(empty.status).toBe(1);
      expect(empty.stderr).toContain('added.test.mjs');
      writeFileSync(added, "import { test } from 'node:test'; test.skip('disabled');");
      const skipped = run();
      expect(skipped.status).toBe(1);
      expect(skipped.stderr).toContain('added.test.mjs');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('backs the Android appearance setting with Expo SystemUI', () => {
    const pkg = JSON.parse(readProjectFile('package.json'));
    const appConfig = JSON.parse(readProjectFile('app.json'));

    expect(appConfig.expo.userInterfaceStyle).toBe('light');
    expect(pkg.dependencies['expo-system-ui']).toBeDefined();
  });

  it('defaults Gradle APK splits to arm64 and accepts the requested release ABIs', () => {
    const gradle = readProjectFile('scripts', 'android-release-apk.gradle');
    expect(gradle).toContain('project.findProperty("releaseApkAbis") ?: "arm64-v8a"');
    expect(gradle).toContain('include(*requestedReleaseAbis)');
    expect(gradle).not.toContain('armeabi-v7a');
  });

  it('pins the installed application signer used by release verification', () => {
    const app = JSON.parse(readProjectFile('app.json'));

    expect(app.expo.extra.releaseSignerSha256).toBe('6cb2f2a6034e18b7b82315e46e515b909817b9a211ee0f02c3c39224ef5bdd66');
  });

  it('compresses release native libraries without compressing the bundle or enabling the optimizer plugin', () => {
    const app = JSON.parse(readProjectFile('app.json'));
    const buildProperties = app.expo.plugins.find(
      (plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-build-properties'
    );

    expect(buildProperties?.[1]?.android).toMatchObject({
      enableMinifyInReleaseBuilds: true,
      enableShrinkResourcesInReleaseBuilds: true,
      enableBundleCompression: false,
      useLegacyPackaging: true
    });
    expect(buildProperties?.[1]?.android?.extraProguardRules.split('\n')).toContain('-dontoptimize');
    expect(app.expo.plugins).not.toContain('./plugins/withAndroidReleaseOptimization');
  });

  it('keeps the RN fetch implementation and reviewed Expo version exceptions explicit', () => {
    const pkg = JSON.parse(readProjectFile('package.json'));

    expect(readProjectFile('.env').trim()).toBe('EXPO_PUBLIC_USE_RN_FETCH=1');
    expect(pkg.expo.install.exclude).toEqual(['@react-native-async-storage/async-storage']);
  });

  it('packages the patched React Android implementation from source', () => {
    const app = JSON.parse(readProjectFile('app.json'));
    const pkg = JSON.parse(readProjectFile('package.json'));
    const buildProperties = app.expo.plugins.find(
      (plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-build-properties'
    );

    expect(buildProperties?.[1]?.android?.buildReactNativeFromSource).toBe(true);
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

  it.each([
    ['network', 'NetworkProxy'],
    ['svg', 'SvgRenderer']
  ])('packages %s with the React Native lazy package API', (directory, owner) => {
    const plugin = readNativePlugin(directory);

    expect(plugin).toContain(`class ${owner}Package : BaseReactPackage()`);
    expect(plugin).toContain(
      'override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule?'
    );
    expect(plugin).toContain('override fun getReactModuleInfoProvider(): ReactModuleInfoProvider');
    expect(plugin).not.toContain('override fun createNativeModules(');
  });

  it('keeps the Android network proxy and narrow managed-Cookie boundary enabled', () => {
    const app = JSON.parse(readProjectFile('app.json'));
    const packageJson = JSON.parse(readProjectFile('package.json'));
    const plugin = readNativePlugin('network');

    expect(app.expo.plugins).toContain('./plugins/withForumPlatform');
    for (const required of [
      'NetworkProxyModule',
      'NetworkProxyPackage',
      'OkHttpClientProvider.setOkHttpClientFactory',
      'NetworkingModule.setCustomClientBuilder',
      'fun readManagedCookieHeader(exactUrl: String, promise: Promise)',
      'fun clearManagedLoginCookies(source: String, diagnostics: ReadableMap, promise: Promise)'
    ]) {
      expect(plugin).toContain(required);
    }
    for (const forbidden of [
      'debugAnonymousAvailable',
      'setManagedAnonymousMode',
      'anonymousCookieSources',
      'filterAnonymousCookieHeader'
    ]) {
      expect(plugin).not.toContain(forbidden);
    }
    expect(app.expo.plugins).not.toContain('./plugins/withLinuxDoCookieModule');
    expect(
      plugin.slice(
        plugin.indexOf('fun readManagedCookieHeader(exactUrl: String, promise: Promise)'),
        plugin.indexOf('fun clearManagedLoginCookies(source: String, diagnostics: ReadableMap, promise: Promise)')
      )
    ).not.toContain('flush()');
    const clearCookieFlow = plugin.slice(
      plugin.indexOf(
        'internal fun clearManagedLoginCookies(source: String, diagnostics: Map<String, Any> = emptyMap()): Boolean'
      ),
      plugin.indexOf('fun currentLocalProxy(): Proxy?')
    );
    expect(clearCookieFlow).toContain('await(5, TimeUnit.SECONDS)');
    expect(packageJson.expo?.autolinking?.android?.buildFromSource).toContain('expo-video');
    for (const required of [
      'OkHttpClientProvider.setOkHttpClientFactory { currentGeneration.mediaClient }',
      'NetworkingModule.setCustomClientBuilder { builder ->',
      'FrescoModule.setNetworkFetcherFactory(frescoCallFactory, imageCancellationExecutor)',
      'GlideUrlWrapperLoader.Factory(callFactory)',
      'org.chromium.net:cronet-bundled:500.0.2',
      'com.google.net.cronet:cronet-okhttp:0.1.1',
      "exclude group: 'com.squareup.okhttp3', module: 'okhttp'",
      "exclude group: 'com.squareup.okio', module: 'okio'",
      "exclude group: 'org.chromium.net', module: 'cronet-api'",
      'RedirectStrategy.withoutRedirects()',
      'CronetProxyOptions.ALL_PROXIES_FAILED_BEHAVIOR_DISALLOW_DIRECT',
      'androidx.webkit:webkit:1.17.0',
      "testImplementation('junit:junit:4.13.2')"
    ]) {
      expect(plugin).toContain(required);
    }
    for (const forbidden of ['-ignorewarnings', '-dontwarn android.**']) {
      expect(plugin).not.toContain(forbidden);
    }
  });

  it('keeps preview region decoding independent from the network proxy', () => {
    const app = JSON.parse(readProjectFile('app.json'));
    const networkPlugin = readNativePlugin('network');
    const previewPlugin = readProjectFile(
      'modules/forum-platform/android/src/main/java/com/wz/reader/media/PreviewRegionImageView.kt'
    );

    expect(app.expo.plugins).toContain('./plugins/withForumPlatform');
    expect(networkPlugin).not.toContain('PreviewRegionImage');
    expect(previewPlugin).not.toMatch(/\b(?:NetworkProxyRuntime|NetworkProxyModule|okhttp3)\b/);
    for (const required of [
      'BitmapRegionDecoder',
      'Build.VERSION.SDK_INT >= Build.VERSION_CODES.S',
      'UIManagerHelper.getEventDispatcher(reactContext)',
      'SourceSizeEvent(UIManagerHelper.getSurfaceId(this), id, size)'
    ]) {
      expect(previewPlugin).toContain(required);
    }
    expect(previewPlugin).not.toContain('RCTEventEmitter');
    expect(previewPlugin).not.toContain('override fun createNativeModules(');
  });

  it('packages the SVG bridge with the image transport and excludes privileged WebView APIs', () => {
    const app = JSON.parse(readProjectFile('app.json'));
    const plugin = readNativePlugin('svg');

    expect(app.expo.plugins).toContain('./plugins/withForumPlatform');
    for (const required of [
      'class SvgRendererModule',
      'fun renderPoster(svgBase64: String, cacheKey: String?, timeoutMs: Double, promise: Promise)',
      'fun fetchSvgDocument(url: String, headers: ReadableMap, timeoutMs: Double, promise: Promise)',
      'fun fetchAvatarSvgDocument(url: String, headers: ReadableMap, timeoutMs: Double, promise: Promise)',
      'boundedSvgBytes(body.source(), maxBytes)',
      'val call = NetworkProxyRuntime.imageCallFactory.newCall(',
      'ImageRequestPurpose.SVG_PROBE'
    ]) {
      expect(plugin).toContain(required);
    }
    for (const forbidden of [
      'private val client by lazy { NetworkProxyRuntime.forumImageClient() }',
      'addJavascriptInterface',
      'allowFileAccessFromFileURLs',
      'allowUniversalAccessFromFileURLs',
      'databaseEnabled',
      'shouldOverrideUrlLoading(view: WebView, url: String)'
    ]) {
      expect(plugin).not.toContain(forbidden);
    }
  });

  it('keeps native proxy lifecycle logs free of destinations and upstream addresses', () => {
    const plugin = readNativePlugin('network');

    expect(plugin).toContain('Log.i(LOG_TAG, "local proxy started")');
    expect(plugin).not.toContain('select proxy for ');
    expect(plugin).not.toContain('tunnel CONNECT ');
    expect(plugin).not.toContain('upstream=');
    expect(plugin).not.toContain(' via " + upstream');
    expect(plugin).not.toContain('enabled app proxy on 127.0.0.1:');
  });

  it('limits media library permissions to photos', () => {
    const app = JSON.parse(readProjectFile('app.json'));
    const mediaPlugin = app.expo.plugins.find(
      (plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-media-library'
    );

    expect(mediaPlugin?.[1]?.granularPermissions).toEqual(['photo']);
    expect(app.expo.android.blockedPermissions).toEqual(['android.permission.SYSTEM_ALERT_WINDOW']);
  });

  it('applies the private-store exclusion and Reader database backup rules to each Android backup path', async () => {
    const app = JSON.parse(readProjectFile('app.json'));

    expect(app.expo.plugins).toContainEqual(['expo-secure-store', { configureAndroidBackup: false }]);
    expect(app.expo.plugins).toContain('./plugins/withReaderDataBackup');
    expect(app.expo.plugins.some((plugin: unknown) => Array.isArray(plugin) && plugin[0] === 'expo-video')).toBe(false);
    const config = require('../../plugins/withReaderDataBackup')({ name: 'test', slug: 'test' });
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'wz-reader-backup-rules-'));
    try {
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
            exclude: [{ domain: 'sharedpref', path: 'SecureStore' }]
          })
        );
        expect(section.include, name).toHaveLength(includes.length);
      }
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('keeps the development tools button out of product hit testing', () => {
    const app = JSON.parse(readProjectFile('app.json'));

    expect(app.expo.plugins).toContainEqual(['expo-dev-client', { toolsButton: false }]);
  });

  it('rejects largeHeap, GeckoView, and JS-level Cronet dependencies across app config, plugins, and manifests', () => {
    const pkg = JSON.parse(readProjectFile('package.json'));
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
