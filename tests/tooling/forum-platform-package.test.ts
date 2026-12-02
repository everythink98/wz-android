import { readFileSync } from 'node:fs';
import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it } from 'vitest';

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

  it('declares the Custom Tabs query and its direct AndroidX dependency in the library', () => {
    const manifest = xml('src/main/AndroidManifest.xml').manifest;
    expect(manifest.queries.intent.action).toEqual({
      'android:name': 'android.support.customtabs.action.CustomTabsService'
    });
    expect(native('build.gradle').match(/androidx\.browser:browser:1\.10\.0/g)).toHaveLength(1);
  });

  it('limits APK URI grants to the private cache and files roots with an application-specific authority', () => {
    const manifest = xml('src/main/AndroidManifest.xml').manifest;
    expect(manifest['uses-permission']).toEqual([
      { 'android:name': 'android.permission.REQUEST_INSTALL_PACKAGES' },
      { 'android:name': 'android.permission.ACCESS_NETWORK_STATE' },
      { 'android:name': 'android.permission.USE_BIOMETRIC' }
    ]);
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
