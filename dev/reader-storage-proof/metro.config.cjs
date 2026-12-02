const path = require('node:path');
const { existsSync, realpathSync } = require('node:fs');
const { getDefaultConfig } = require('expo/metro-config');
const config = getDefaultConfig(path.dirname(require.resolve('../../package.json')));
const nativeResolver = config.resolver.resolveRequest;
const wrapper = realpathSync(require.resolve('./sqlite.ts'));
config.resolver.resolveRequest = (context, name, platform) => {
  if (
    name === 'expo-sqlite' &&
    !(existsSync(context.originModulePath) && realpathSync(context.originModulePath) === wrapper)
  )
    return { type: 'sourceFile', filePath: wrapper };
  return (nativeResolver ?? context.resolveRequest)(context, name, platform);
};
module.exports = config;
