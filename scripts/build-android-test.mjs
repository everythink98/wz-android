import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { androidInputs, checkoutIdentity, finishAndroidBuild } from './android-artifact.mjs';

const {
  values: { abi }
} = parseArgs({ options: { abi: { type: 'string', default: 'x86_64' } } });
if (!['arm64-v8a', 'x86_64'].includes(abi)) throw new Error('Use --abi arm64-v8a or x86_64');
const root = path.resolve(import.meta.dirname, '..');
const android = path.join(root, 'android');
if (!existsSync(path.join(android, 'gradle/wrapper/gradle-wrapper.jar')))
  throw new Error('BLOCKED_BY_ENV 先在本地生成 Android 工程');
const destination = path.join(root, 'dist/android/local');
const scratch = path.join(root, '.codex-tmp');
mkdirSync(scratch, { recursive: true });
const fixture = mkdtempSync(path.join(scratch, 'local-app-'));
const build = path.join(fixture, 'build');
const id = randomUUID().replaceAll('-', '');
const env = unsignedReleaseChildEnv(process.env, { NODE_ENV: 'production' });
try {
  execFileSync(process.execPath, ['scripts/build-composer-editor.mjs'], { cwd: root, env, stdio: 'inherit' });
  const inputs = androidInputs(root);
  const checkout = checkoutIdentity(root);
  execFileSync(
    'java',
    [
      '-jar',
      'gradle/wrapper/gradle-wrapper.jar',
      '--no-daemon',
      '--max-workers=2',
      `-PreactNativeArchitectures=${abi}`,
      `-PwzProofBuildDir=${build}`,
      `-PwzLocalBuildId=${id}`,
      '-I',
      path.join(root, 'scripts', 'android-test-build.gradle'),
      ':app:assembleRelease'
    ],
    { cwd: android, env, stdio: 'inherit' }
  );
  mkdirSync(destination, { recursive: true });
  const apk = path.join(destination, `app-${abi}-${id}.apk`);
  copyFileSync(path.join(build, 'outputs/apk/release/app-release.apk'), apk);
  finishAndroidBuild(root, apk, inputs, id, 'local', checkout);
  console.log('仅构建，未安装。验收命令为 npm run smoke:android --', path.relative(root, apk));
} finally {
  if (path.dirname(fixture) === scratch) rmSync(fixture, { recursive: true, force: true });
}
