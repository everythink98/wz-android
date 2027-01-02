const {
  AndroidConfig,
  withAndroidManifest,
  withAppBuildGradle,
  withGradleProperties,
  withMainActivity,
  withMainApplication
} = require('@expo/config-plugins');
const { injectKotlinLine, injectMainApplicationPackage, kotlinCode } = require('./androidPackageRegistration');

const GRADLE_JVM_ARGS = '-Xmx4096m -XX:MaxMetaspaceSize=1024m';

function injectForumMainApplication(contents) {
  // Previously generated projects registered these modules in two separate packages.
  const code = kotlinCode(contents);
  const migrated = contents.replace(
    /^[ \t]*add\(com\.wz\.reader\.(?:NetworkProxyPackage|SvgRendererPackage)\(\)\)[ \t]*\r?\n/gm,
    (line, offset) => (code.startsWith(line, offset) ? '' : line)
  );
  const registered = injectMainApplicationPackage(migrated, 'com.wz.reader.ForumPlatformPackage');
  return injectKotlinLine(registered, 'com.wz.reader.NetworkProxyRuntime.install(applicationContext)', {
    before: /^([ \t]*)loadReactNative\(this\)/m,
    error: '无法注入 NetworkProxyRuntime：MainApplication 模板不匹配。'
  });
}

module.exports = function withForumPlatform(config) {
  config = withAndroidManifest(config, (mod) => {
    // Recreating the React host unmounts the editor that owns the pending picker result.
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults).$;
    const changes = new Set((activity['android:configChanges'] ?? '').split('|').filter(Boolean));
    for (const change of ['locale', 'layoutDirection', 'fontScale', 'fontWeightAdjustment']) changes.add(change);
    activity['android:configChanges'] = [...changes].join('|');
    return mod;
  });
  config = withAppBuildGradle(config, (mod) => {
    const rules = [
      "android.androidResources.noCompress.add('ttf')",
      "android.packagingOptions.resources.merges.addAll(['META-INF/LICENSE.md', 'META-INF/NOTICE.md'])",
      'androidComponents.onVariants(androidComponents.selector().all()) { it.compileConfiguration.shouldResolveConsistentlyWith(it.runtimeConfiguration) }'
    ];
    for (const rule of rules) {
      if (!mod.modResults.contents.includes(rule)) mod.modResults.contents += `\n${rule}\n`;
    }
    return mod;
  });
  config = withGradleProperties(config, (config) => {
    AndroidConfig.BuildProperties.updateAndroidBuildProperty(config.modResults, 'org.gradle.jvmargs', GRADLE_JVM_ARGS);
    AndroidConfig.BuildProperties.updateAndroidBuildProperty(config.modResults, 'expo.webp.animated', 'true');
    // Let CMake shorten object paths for the host's Ninja on Windows.
    AndroidConfig.BuildProperties.updateAndroidBuildProperty(config.modResults, 'expo.android.cmakeObjectPathMax', '0');
    return config;
  });
  config = withMainApplication(config, (config) => {
    config.modResults.contents = injectForumMainApplication(config.modResults.contents);
    return config;
  });
  return withMainActivity(config, (config) => {
    const hooks = [
      'com.wz.reader.ReaderTypeface.register(resources)',
      'com.wz.reader.startForumWebView(applicationContext)'
    ];
    let { contents } = config.modResults;
    for (const hook of hooks) {
      contents = injectKotlinLine(contents, hook, {
        before: /^([ \t]*)super\.onCreate\(null\)/m,
        error: '无法初始化阅坛：MainActivity 模板不匹配。'
      });
    }
    config.modResults.contents = contents;
    return config;
  });
};

module.exports.injectForumMainApplication = injectForumMainApplication;
