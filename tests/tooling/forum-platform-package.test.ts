import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { temporaryDirectory } from './temporaryDirectory';
import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';

const nodeRequire = createRequire(import.meta.url);
const native = (file: string) => readFileSync(`modules/forum-platform/android/${file}`, 'utf8');
const xml = (file: string) => new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(native(file));

describe('forum platform Android packaging', () => {
  it('keeps the React host alive for language and text settings without changing other activities', async () => {
    const { withAndroidManifest } = nodeRequire('@expo/config-plugins');
    const base = withAndroidManifest({ name: 'test', slug: 'test' }, (mod: unknown) => mod);
    const config = nodeRequire('../../plugins/withForumPlatform')(base);
    const changes = 'android:configChanges';
    const host = { $: { 'android:name': '.MainActivity', [changes]: 'orientation|mcc' } };
    const other = { $: { 'android:name': '.OtherActivity', [changes]: 'orientation' } };
    const modResults = { manifest: { application: [{ activity: [other, host] }] } };
    const apply = config.mods.android.manifest;
    const first = await apply({ ...config, modResults });
    const settings = host.$[changes].split('|');
    expect(settings).toEqual(
      expect.arrayContaining(['orientation', 'mcc', 'locale', 'layoutDirection', 'fontScale', 'fontWeightAdjustment'])
    );
    await apply(first);
    expect(host.$[changes].split('|')).toEqual(settings);
    expect(other.$[changes]).toBe('orientation');
  });

  it('registers the terminal text module for Android through Expo autolinking', () => {
    const config = nodeRequire('../../modules/forum-platform/expo-module.config.json');
    expect(config.platforms).toContain('android');
    expect(config.android.modules).toContain('com.wz.reader.ForumTerminalTextModule');
  });

  it('keeps TTF resources mappable after release path shortening without replacing other packaging rules', async () => {
    const config = require('../../plugins/withForumPlatform')({ name: 'test', slug: 'test' });
    const template = `android { androidResources { noCompress.add('existing.bin') } }\n`;
    const input = { ...config, modResults: { language: 'groovy', contents: template } };
    const apply = config.mods.android.appBuildGradle;
    const first = await apply(input);

    const generated = first.modResults.contents;
    expect(generated).toContain(template);
    expect(generated).toContain("android.androidResources.noCompress.add('ttf')");
    expect((await apply(first)).modResults.contents).toBe(generated);
  });

  it.each([undefined, '-Xmx2048m'])(
    'sets the prebuild JVM limits from %s and enables animated WebP without losing other properties',
    async (value) => {
      const app = nodeRequire('../../app.json').expo;
      expect(app.plugins).toContain('./plugins/withForumPlatform');
      const withForumPlatform = nodeRequire('../../plugins/withForumPlatform');
      const preserved = { type: 'property', key: 'android.useAndroidX', value: 'true' };
      const properties = [{ ...preserved }];
      if (value) {
        properties.push(
          { type: 'property', key: 'org.gradle.jvmargs', value },
          { type: 'property', key: 'expo.webp.animated', value: 'false' }
        );
      }
      const config = withForumPlatform({ name: 'test', slug: 'test' });
      const first = await config.mods.android.gradleProperties({ ...config, modResults: properties });

      const expected = [
        preserved,
        { type: 'property', key: 'org.gradle.jvmargs', value: '-Xmx4096m -XX:MaxMetaspaceSize=1024m' },
        { type: 'property', key: 'expo.webp.animated', value: 'true' },
        { type: 'property', key: 'expo.android.cmakeObjectPathMax', value: '0' }
      ];
      const generated = structuredClone(first.modResults);
      expect(generated).toHaveLength(expected.length);
      expect(generated).toEqual(expect.arrayContaining(expected));
      expect((await config.mods.android.gradleProperties(first)).modResults).toEqual(generated);
    }
  );

  it('keeps Kotlin copies and test dependencies out of the generated app', async () => {
    const withDiagnostics = nodeRequire('../../plugins/withDiagnosticJournal');
    const withPlatform = nodeRequire('../../plugins/withForumPlatform');
    const config = withDiagnostics(withPlatform({ name: 'test', slug: 'test' }));
    const root = temporaryDirectory('wz-forum-platform-');
    const modRequest = { projectRoot: root, platformProjectRoot: root };
    const modResults = { language: 'groovy', contents: 'android { defaultConfig {} }\ndependencies {}' };
    const gradle = await config.mods.android.appBuildGradle({ ...config, modRequest, modResults });
    expect(gradle.modResults.contents).not.toMatch(/^\s*(?:androidTestImplementation|testImplementation)\b/m);
    await config.mods.android.dangerous({ ...config, modRequest, modResults: {} });
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' });
    expect(files.filter((file) => file.endsWith('.kt'))).toEqual([]);
  });

  it('keeps missing class warnings visible to the app shrinker', () => {
    const suppressions = native('consumer-rules.pro')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('-dontwarn') || line === '-ignorewarnings');
    expect(suppressions).toEqual([]);
  });

  it('makes Custom Tabs and the system embedded photo provider discoverable to the app', () => {
    const manifest = xml('src/main/AndroidManifest.xml').manifest;
    expect([manifest.queries.intent].flat()).toEqual(
      expect.arrayContaining([
        { action: { 'android:name': 'android.support.customtabs.action.CustomTabsService' } },
        { action: { 'android:name': 'com.android.photopicker.core.embedded.EmbeddedService.BIND' } }
      ])
    );
  });

  it('limits APK URI grants to the private cache and files roots with an application-specific authority', () => {
    const manifest = xml('src/main/AndroidManifest.xml').manifest;
    const permissions = [
      { 'android:name': 'android.permission.REQUEST_INSTALL_PACKAGES' },
      { 'android:name': 'android.permission.ACCESS_NETWORK_STATE' },
      { 'android:name': 'android.permission.USE_BIOMETRIC' }
    ];
    expect(manifest['uses-permission']).toHaveLength(permissions.length);
    expect(manifest['uses-permission']).toEqual(expect.arrayContaining(permissions));
    expect(manifest.application.provider).toEqual({
      'android:name': 'androidx.core.content.FileProvider',
      'android:authorities': '${applicationId}.apk_installer_provider',
      'android:exported': 'false',
      'android:grantUriPermissions': 'true',
      'meta-data': {
        'android:name': 'android.support.FILE_PROVIDER_PATHS',
        'android:resource': '@xml/apk_installer_paths'
      }
    });
    expect(xml('src/main/res/xml/apk_installer_paths.xml').paths).toEqual({
      'xmlns:android': 'http://schemas.android.com/apk/res/android',
      'cache-path': { name: 'cache', path: '.' },
      'files-path': { name: 'files', path: '.' }
    });
  });
});
