const {
  AndroidConfig,
  withAppBuildGradle,
  withGradleProperties,
  withMainActivity,
  withMainApplication
} = require('@expo/config-plugins');
const { injectMainApplicationPackage } = require('./androidPackageRegistration');

const GRADLE_JVM_ARGS = '-Xmx4096m -XX:MaxMetaspaceSize=1024m';

module.exports = function withForumPlatform(config) {
  config = withAppBuildGradle(config, (mod) => {
    const rules = [
      "android.androidResources.noCompress.add('ttf')",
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
    let contents = config.modResults.contents;
    for (const name of ['ForumPlatformPackage', 'NetworkProxyPackage', 'SvgRendererPackage'])
      contents = injectMainApplicationPackage(contents, `com.wz.reader.${name}`);
    if (!contents.includes('com.wz.reader.NetworkProxyRuntime.install(applicationContext)')) {
      const loadPattern = /(\n\s*)loadReactNative\(this\)/;
      if (!loadPattern.test(contents)) throw new Error('无法注入 NetworkProxyRuntime：MainApplication 模板不匹配。');
      contents = contents.replace(
        loadPattern,
        (match, indent) => `${indent}com.wz.reader.NetworkProxyRuntime.install(applicationContext)${match}`
      );
    }
    config.modResults.contents = contents;
    return config;
  });
  return withMainActivity(config, (config) => {
    const hooks = [
      'com.wz.reader.ReaderTypeface.register(resources)',
      'com.wz.reader.startForumWebView(applicationContext)'
    ];
    let { contents } = config.modResults;
    const superCall = /^([ \t]*)super\.onCreate\(null\)$/m;
    for (const hook of hooks) {
      if (contents.includes(hook)) continue;
      if (!superCall.test(contents)) throw new Error('无法初始化阅坛：MainActivity 模板不匹配。');
      contents = contents.replace(superCall, (match, indent) => indent + hook + '\n' + match);
    }
    config.modResults.contents = contents;
    return config;
  });
};
