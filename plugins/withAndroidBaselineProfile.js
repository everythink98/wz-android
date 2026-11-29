const { withAppBuildGradle, withProjectBuildGradle, withSettingsGradle } = require('@expo/config-plugins');

const modulePath = '../dev/android-baseline-profile';
const pluginClasspath = "classpath('androidx.benchmark:benchmark-baseline-profile-gradle-plugin:1.5.0')";
const dependencyBlock = /^(\s*)classpath\(['"]com\.android\.tools\.build:gradle['"]\)\s*$/m;

module.exports = function withAndroidBaselineProfile(config) {
  config = withSettingsGradle(config, (mod) => {
    if (!mod.modResults.contents.includes("include ':baselineprofile'")) {
      mod.modResults.contents += `
if (providers.gradleProperty('wzProfileTools').isPresent()) {
    include ':baselineprofile'
    project(':baselineprofile').projectDir = file('${modulePath}')
}
`;
    }
    return mod;
  });
  config = withProjectBuildGradle(config, (mod) => {
    if (!mod.modResults.contents.includes(pluginClasspath)) {
      if (!dependencyBlock.test(mod.modResults.contents)) throw new Error('未找到 Expo Android Gradle 依赖块。');
      mod.modResults.contents = mod.modResults.contents.replace(dependencyBlock, (line, indent) => {
        return `${line}\n${indent}if (project.providers.gradleProperty('wzProfileTools').isPresent()) {\n${indent}    ${pluginClasspath}\n${indent}}`;
      });
    }
    return mod;
  });
  return withAppBuildGradle(config, (mod) => {
    const applyScript = `apply from: rootProject.file('${modulePath}/app.gradle')`;
    if (!mod.modResults.contents.includes(applyScript)) mod.modResults.contents += `\n${applyScript}\n`;
    return mod;
  });
};
