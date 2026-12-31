const fs = require('node:fs');
const path = require('node:path');
const { withAndroidManifest, withDangerousMod } = require('@expo/config-plugins');

const backupRules = require('./readerBackupRules');

module.exports = function withReaderDataBackup(config) {
  config = withAndroidManifest(config, (config) => {
    const application = config.modResults.manifest.application[0].$;
    for (const { attribute, resource } of backupRules) application[attribute] = '@xml/' + resource;
    return config;
  });
  return withDangerousMod(config, [
    'android',
    async (config) => {
      const directory = path.join(config.modRequest.platformProjectRoot, 'app/src/main/res/xml');
      fs.mkdirSync(directory, { recursive: true });
      for (const { resource, xml } of backupRules) fs.writeFileSync(path.join(directory, resource + '.xml'), xml);
      return config;
    }
  ]);
};
