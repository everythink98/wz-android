import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import {
  androidInputs,
  assertSameInputs,
  checkoutIdentity,
  finishAndroidBuild,
  generateAndroidAssets
} from './android-artifact.mjs';
import { evidenceKey } from './verification-evidence.mjs';

const {
  values: { abi, dev }
} = parseArgs({ options: { abi: { type: 'string', default: 'x86_64' }, dev: { type: 'boolean' } } });
if (!['arm64-v8a', 'x86_64'].includes(abi)) throw new Error('Use --abi arm64-v8a or x86_64');
const root = path.resolve(import.meta.dirname, '..');
const android = path.join(root, 'android');
if (!existsSync(path.join(android, 'gradle/wrapper/gradle-wrapper.jar')))
  throw new Error('BLOCKED_BY_ENV 先在本地生成 Android 工程');
const destination = path.join(root, 'dist/android', dev ? 'dev' : 'local');
const scratch = dev ? path.join(root, '.build-cache/android-dev', abi) : path.join(root, '.codex-tmp');
mkdirSync(scratch, { recursive: true });
const fixture = dev ? scratch : mkdtempSync(path.join(scratch, 'local-app-'));
const lock = path.join(fixture, 'build.lock');
const build = path.join(fixture, 'build');
const id = randomUUID().replaceAll('-', '');
const env = unsignedReleaseChildEnv(process.env, { NODE_ENV: 'production' });
if (dev) {
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('开发包目录已锁定，请等待构建结束。若上次异常退出，确认没有在建任务后移除 ' + lock);
  }
}
try {
  generateAndroidAssets(root, env);
  const inputs = androidInputs(root, 'index.ts', 'local');
  const checkout = dev ? undefined : checkoutIdentity(root);
  const publicEnv = Object.keys(env)
    .filter((name) => /^EXPO_(PUBLIC_|NO_DOTENV$)/i.test(name))
    .sort()
    .map((name) => [name, env[name]]);
  const assemble = dev
    ? [
        '-I',
        path.join(root, 'scripts', 'android-dev-build.gradle'),
        '-PwzDevInputs=' + evidenceKey([inputs, publicEnv]),
        ':app:verifyDevApk'
      ]
    : [':app:assembleRelease'];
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
      ...assemble
    ],
    { cwd: android, env, stdio: 'inherit' }
  );
  mkdirSync(destination, { recursive: true });
  const output = path.join(build, 'outputs/apk/release/app-release.apk');
  if (dev) {
    assertSameInputs(inputs, androidInputs(root, 'index.ts', 'local'));
    const apk = path.join(destination, `app-${abi}-dev.apk`);
    const staged = apk + '.' + id;
    try {
      copyFileSync(output, staged);
      renameSync(staged, apk);
    } finally {
      rmSync(staged, { force: true });
    }
    console.log('[dev] 仅供开发预览，已校验主入口和 APK 构建标识，未安装。', path.relative(root, apk));
  } else {
    const apk = path.join(destination, `app-${abi}-${id}.apk`);
    copyFileSync(output, apk);
    finishAndroidBuild(root, apk, inputs, id, 'local', checkout);
    console.log('仅构建，未安装。验收命令为 npm run smoke:android --', path.relative(root, apk));
  }
} finally {
  if (dev) rmSync(lock);
  else if (path.dirname(fixture) === scratch) rmSync(fixture, { recursive: true, force: true });
}
