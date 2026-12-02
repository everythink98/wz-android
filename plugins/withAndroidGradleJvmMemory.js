const { AndroidConfig, withGradleProperties } = require('expo/config-plugins');

const GRADLE_JVM_ARGS = '-Xmx4096m -XX:MaxMetaspaceSize=1024m';

module.exports = function withAndroidGradleJvmMemory(config) {
  return withGradleProperties(config, (gradleConfig) => {
    AndroidConfig.BuildProperties.updateAndroidBuildProperty(
      gradleConfig.modResults,
      'org.gradle.jvmargs',
      GRADLE_JVM_ARGS
    );
    return gradleConfig;
  });
};
