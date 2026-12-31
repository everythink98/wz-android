import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function writeAndroidStartupFixture(root) {
  const directory = path.join(root, 'android/app/src/main/java/example/fixture');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(root, 'app.json'), JSON.stringify({ expo: { android: { package: 'example.fixture' } } }));
  for (const name of ['MainApplication', 'MainActivity']) {
    writeFileSync(path.join(directory, name + '.kt'), `package example.fixture\nclass ${name}\n`);
  }
  const main = path.join(root, 'android/app/src/main');
  const xml = path.join(main, 'res/xml');
  mkdirSync(xml, { recursive: true });
  writeFileSync(
    path.join(main, 'AndroidManifest.xml'),
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application ' +
      'android:fullBackupContent="@xml/reader_backup_rules" ' +
      'android:dataExtractionRules="@xml/reader_data_extraction_rules" /></manifest>'
  );
  // Equivalent prebuild with a different XML layout and reversed include order.
  const includes = ['-shm', '-wal', '']
    .map((suffix) => `<include path="SQLite/reader-data.db${suffix}" domain="file"/>`)
    .join('');
  writeFileSync(path.join(xml, 'reader_backup_rules.xml'), `<full-backup-content>${includes}</full-backup-content>`);
  writeFileSync(
    path.join(xml, 'reader_data_extraction_rules.xml'),
    `<data-extraction-rules><device-transfer>${includes}</device-transfer><cloud-backup>${includes}</cloud-backup></data-extraction-rules>`
  );
  return directory;
}
