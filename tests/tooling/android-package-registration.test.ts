import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { injectMainApplicationPackage, kotlinCode } = require('../../plugins/androidPackageRegistration') as {
  injectMainApplicationPackage: (contents: string, packageClass: string) => string;
  kotlinCode: (contents: string) => string;
};
const mainApplication = `class MainApplication : Application(), ReactApplication {
  override val reactNativeHost: ReactNativeHost = ReactNativeHostWrapper(
    this,
    object : DefaultReactNativeHost(this) {
      override fun getPackages(): List<ReactPackage> =
        PackageList(this).packages.apply {
          // Packages that cannot be autolinked yet can be added manually here.
        }
    }
  )
  override fun onCreate() {
    super.onCreate()
    loadReactNative(this)
  }
}`;

// The mod's output is Kotlin. Ignore layout and unrelated statements, retaining
// the actual package list and the order and arguments of the startup calls.
function packages(contents: string) {
  const body = kotlinCode(contents).match(/PackageList\(this\)\.packages\.apply\s*\{([^}]*)\}/u)?.[1];
  if (!body) throw new Error('Missing package list');
  return Array.from(body.replace(/\s/g, '').matchAll(/add\(([\w.]+)\(\)\)/gu), ([, name]) => name).sort();
}

function expectStartup(contents: string, expected: string[]) {
  const names = new Set(expected.map((call) => call.split('(')[0]));
  const calls =
    kotlinCode(contents)
      .replace(/\s/g, '')
      .match(/[\w.]+\([^()]*\)/gu) ?? [];
  expect(calls.filter((call) => names.has(call.split('(')[0]))).toEqual(expected);
}

function expectApplication(contents: string, retained: string[] = []) {
  expect(packages(contents)).toEqual([
    'com.wz.reader.DiagnosticsPackage',
    'com.wz.reader.ForumPlatformPackage',
    ...retained
  ]);
  const body = contents.split(/override fun onCreate\(\)\s*\{/u)[1].split('}')[0];
  expectStartup(body, [
    'super.onCreate()',
    'com.wz.reader.DiagnosticJournal.install(this,BuildConfig.DIAGNOSTIC_BUILD_ID,BuildConfig.VERSION_NAME,BuildConfig.VERSION_CODE)',
    'com.wz.reader.NetworkProxyRuntime.install(applicationContext)',
    'loadReactNative(this)'
  ]);
}

function registrationMods() {
  return require('../../app.json')
    .expo.plugins.filter(
      (plugin: unknown) => plugin === './plugins/withForumPlatform' || plugin === './plugins/withDiagnosticJournal'
    )
    .reduce((value: object, plugin: string) => require(`../../${plugin}`)(value), { name: 'test', slug: 'test' });
}

async function applyApplication(contents: string): Promise<string> {
  const config = registrationMods();
  const first = await config.mods.android.mainApplication({ ...config, modResults: { language: 'kt', contents } });
  const generated = first.modResults.contents;
  expect((await config.mods.android.mainApplication(first)).modResults.contents).toBe(generated);
  return generated;
}

describe('Android package registration owner', () => {
  it('registers a package once across repeated injection', () => {
    const injected = injectMainApplicationPackage(mainApplication, 'NetworkProxyPackage');

    expect(packages(injected)).toEqual(['NetworkProxyPackage']);
    expect(injectMainApplicationPackage(injected, 'NetworkProxyPackage')).toBe(injected);
  });

  it('fails closed with the concrete package name when the template drifts', () => {
    expect(() => injectMainApplicationPackage('class MainApplication', 'SvgRendererPackage')).toThrow(
      '无法注入 SvgRendererPackage：MainApplication 模板不匹配。'
    );
  });

  it('registers native packages once and installs diagnostics before the network and React through Expo mods', async () => {
    expectApplication(await applyApplication(mainApplication));
  });

  it('migrates an existing prebuild and preserves unrelated registrations, comments and CRLF', async () => {
    const comments =
      '// add(com.wz.reader.SvgRendererPackage())\r\n/*\r\nadd(com.wz.reader.NetworkProxyPackage())\r\n*/';
    const legacy = mainApplication
      .replace(
        '    loadReactNative',
        '    com.wz.reader.NetworkProxyRuntime.install(applicationContext)\n    loadReactNative'
      )
      .replaceAll('\n', '\r\n')
      .replace(
        '// Packages',
        [
          'add(com.wz.reader.SvgRendererPackage())',
          'add(com.wz.reader.NetworkProxyPackage())',
          'add(com.wz.reader.ForumPlatformPackage())',
          'add(com.wz.reader.DiagnosticsPackage())',
          'add(other.NetworkProxyPackage())',
          comments,
          '// Packages'
        ].join('\r\n')
      );
    const migrated = await applyApplication(legacy);
    expectApplication(migrated, ['other.NetworkProxyPackage']);
    expect(migrated).toContain(comments);
    expect(migrated).not.toMatch(/(?<!\r)\n/u);
  });

  it('ignores commented and quoted registrations and startup calls when applying the mods', async () => {
    const comments = `// add(com.wz.reader.ForumPlatformPackage())
/* add(com.wz.reader.DiagnosticsPackage())
   com.wz.reader.DiagnosticJournal.install(this, BuildConfig.DIAGNOSTIC_BUILD_ID, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE)
   loadReactNative(this)
*/
// super.onCreate()
// com.wz.reader.NetworkProxyRuntime.install(applicationContext)
val hint = "add(com.wz.reader.ForumPlatformPackage())"
`;
    const generated = await applyApplication(comments + mainApplication);
    expect(generated.startsWith(comments)).toBe(true);
    expectApplication(generated);
    const activity = '    super.onCreate(null)\n';
    const activityComments =
      '// com.wz.reader.ReaderTypeface.register(resources)\n/* com.wz.reader.startForumWebView(applicationContext) */\n';
    const config = registrationMods();
    const result = await config.mods.android.mainActivity({
      ...config,
      modResults: { language: 'kt', contents: activityComments + activity }
    });
    const output = result.modResults.contents;
    expect(output.startsWith(activityComments)).toBe(true);
    expectStartup(output, [
      'com.wz.reader.ReaderTypeface.register(resources)',
      'com.wz.reader.startForumWebView(applicationContext)',
      'super.onCreate(null)'
    ]);
  });

  it('fails closed when the network startup template drifts', async () => {
    const config = require('../../plugins/withForumPlatform')({ name: 'test', slug: 'test' });
    await expect(
      config.mods.android.mainApplication({
        ...config,
        modResults: {
          language: 'kt',
          contents: mainApplication.replace('loadReactNative(this)', '// loadReactNative(this)')
        }
      })
    ).rejects.toThrow('无法注入 NetworkProxyRuntime：MainApplication 模板不匹配。');
  });
});
