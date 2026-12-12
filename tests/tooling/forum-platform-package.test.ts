import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';

const nodeRequire = createRequire(import.meta.url);
const native = (file: string) => readFileSync(`modules/forum-platform/android/${file}`, 'utf8');
const xml = (file: string) => new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '' }).parse(native(file));

describe('forum platform Android packaging', () => {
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

  it('enables the Fresco animated WebP decoder during Expo prebuild', async () => {
    const withForumPlatform = require('../../plugins/withForumPlatform');
    const config = withForumPlatform({ name: 'test', slug: 'test' });
    const templateProperties = [{ type: 'property', key: 'expo.webp.animated', value: 'false' }];
    const result = await config.mods.android.gradleProperties?.({ ...config, modResults: templateProperties });

    expect(result?.modResults ?? templateProperties).toContainEqual({
      type: 'property',
      key: 'expo.webp.animated',
      value: 'true'
    });
  });

  it.each([undefined, '-Xmx2048m'])(
    'sets the prebuild JVM limits from %s without losing other properties',
    async (value) => {
      const app = nodeRequire('../../app.json').expo;
      expect(app.plugins).toContain('./plugins/withForumPlatform');
      expect(app.plugins).not.toContain('./plugins/withAndroidGradleJvmMemory');
      const withForumPlatform = nodeRequire('../../plugins/withForumPlatform');
      const preserved = { type: 'property', key: 'android.useAndroidX', value: 'true' };
      const properties = [preserved, ...(value ? [{ type: 'property', key: 'org.gradle.jvmargs', value }] : [])];
      const config = withForumPlatform({ name: 'test', slug: 'test' });
      const first = await config.mods.android.gradleProperties({ ...config, modResults: properties });
      const second = await config.mods.android.gradleProperties(first);

      const expected = [
        preserved,
        { type: 'property', key: 'org.gradle.jvmargs', value: '-Xmx4096m -XX:MaxMetaspaceSize=1024m' },
        { type: 'property', key: 'expo.webp.animated', value: 'true' },
        { type: 'property', key: 'expo.android.cmakeObjectPathMax', value: '0' }
      ];
      expect(second.modResults).toHaveLength(expected.length);
      expect(second.modResults).toEqual(expect.arrayContaining(expected));
    }
  );

  it('keeps Kotlin copies and test dependencies out of the generated app', async () => {
    const withDiagnostics = nodeRequire('../../plugins/withDiagnosticJournal');
    const withPlatform = nodeRequire('../../plugins/withForumPlatform');
    const config = withDiagnostics(withPlatform({ name: 'test', slug: 'test' }));
    const root = mkdtempSync(join(tmpdir(), 'wz-forum-platform-'));
    try {
      const modRequest = { projectRoot: root, platformProjectRoot: root };
      const modResults = { language: 'groovy', contents: 'android { defaultConfig {} }\ndependencies {}' };
      const gradle = await config.mods.android.appBuildGradle({ ...config, modRequest, modResults });
      expect(gradle.modResults.contents).not.toMatch(/^\s*(?:androidTestImplementation|testImplementation)\b/m);
      await config.mods.android.dangerous({ ...config, modRequest, modResults: {} });
      const files = readdirSync(root, { recursive: true, encoding: 'utf8' });
      expect(files.filter((file) => file.endsWith('.kt'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('limits consumer warning exclusions to the optional Android APIs', () => {
    const rules = native('consumer-rules.pro')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('-'));
    expect(rules.sort()).toEqual([
      '-dontwarn android.app.privatecompute.PccSandboxManager',
      '-dontwarn android.net.http.Proxy',
      '-dontwarn android.net.http.Proxy$HttpConnectCallback',
      '-dontwarn android.net.http.ProxyOptions'
    ]);
  });

  it('declares the Custom Tabs query and its direct AndroidX dependency in the library', () => {
    const manifest = xml('src/main/AndroidManifest.xml').manifest;
    expect(manifest.queries.intent.action).toEqual({
      'android:name': 'android.support.customtabs.action.CustomTabsService'
    });
    const browser = /^\s*(?:implementation|api)\s*\(?\s*['"]androidx\.browser:browser:[^'"]+['"]/gm;
    expect(native('build.gradle').match(browser)).toHaveLength(1);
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
