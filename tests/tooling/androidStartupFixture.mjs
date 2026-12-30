import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function writeAndroidStartupFixture(root) {
  const directory = path.join(root, 'android/app/src/main/java/example/fixture');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(root, 'app.json'), JSON.stringify({ expo: { android: { package: 'example.fixture' } } }));
  for (const name of ['MainApplication', 'MainActivity']) {
    writeFileSync(path.join(directory, name + '.kt'), `package example.fixture\nclass ${name}\n`);
  }
  return directory;
}
