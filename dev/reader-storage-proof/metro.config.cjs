const path = require('node:path');
const { existsSync, realpathSync } = require('node:fs');
const { getDefaultConfig } = require('expo/metro-config');
const config = getDefaultConfig(path.dirname(require.resolve('../../package.json')));
const nativeResolver = config.resolver.resolveRequest;
// Metro caches bare imports per directory. Only this directory resolves the native module.
const wrapper = realpathSync(require.resolve('./sqlite/index.ts'));
const nativeDirectory = path.dirname(wrapper);
config.resolver.resolveRequest = (context, name, platform) => {
  if (
    name === 'expo-sqlite' &&
    !(existsSync(context.originModulePath) && path.dirname(realpathSync(context.originModulePath)) === nativeDirectory)
  )
    return { type: 'sourceFile', filePath: wrapper };
  return (nativeResolver ?? context.resolveRequest)(context, name, platform);
};
module.exports = config;
