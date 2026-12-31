import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generateAndroidAssets } from '../../scripts/android-artifact.mjs';
import { unsignedReleaseChildEnv } from '../../scripts/release-environment.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const scratch = path.resolve(process.argv[2]);
if (!scratch.startsWith(path.join(root, '.codex-tmp') + path.sep))
  throw new Error('Expected private scratch directory');
const env = unsignedReleaseChildEnv(process.env, {});
generateAndroidAssets(root, env);
mkdirSync(path.join(scratch, 'src/main/java/com/wz/reader/trustprobe'), { recursive: true });
copyFileSync(
  path.join(import.meta.dirname, 'MainActivity.java'),
  path.join(scratch, 'src/main/java/com/wz/reader/trustprobe/MainActivity.java')
);
for (const file of ['GatewayCertificateIdentity.java', 'WebViewCertificateTrust.java'])
  copyFileSync(
    path.join(root, 'modules/forum-platform/android/src/main/java/com/wz/reader/network', file),
    path.join(scratch, 'src/main/java/com/wz/reader', file)
  );
writeFileSync(
  path.join(scratch, 'src/main/AndroidManifest.xml'),
  `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <uses-permission android:name="android.permission.INTERNET"/>
  <application android:label="阅坛证书验证" android:allowBackup="false" android:theme="@android:style/Theme.Material.Light.NoActionBar">
    <activity android:name=".MainActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity>
  </application>
</manifest>`
);
writeFileSync(
  path.join(scratch, 'build.gradle'),
  `apply plugin: 'com.android.application'
// Use the repository and artifact verification configured by :forum-platform.
// Depending on that Android library itself would also merge its services and permissions.
def transport = new groovy.json.JsonSlurper().parse(project(':forum-platform').file('transport-lock.json'))
android {
  namespace 'com.wz.reader.trustprobe'
  compileSdk rootProject.ext.compileSdkVersion
  defaultConfig { applicationId 'com.wz.reader.trustprobe'; minSdk 29; targetSdk 36; versionCode 1; versionName '1' }
  packagingOptions { resources { merges += ['META-INF/LICENSE.md', 'META-INF/NOTICE.md'] } }
}
dependencies {
  implementation(transport.group + ':' + transport.artifact) {
    version { strictly(transport.version) }
  }
  implementation 'org.bouncycastle:bcpkix-jdk18on:1.87'
  implementation 'androidx.annotation:annotation:1.9.1'
}
`
);
const init = path.join(scratch, 'init.gradle');
writeFileSync(
  init,
  `settingsEvaluated { settings ->
  if (settings.gradle.parent == null) {
    settings.include(':certificate-trust-proof')
    settings.project(':certificate-trust-proof').projectDir = new File('${scratch.replaceAll('\\', '/')}')
  }
}
`
);
execFileSync(
  'java',
  [
    '-jar',
    'gradle/wrapper/gradle-wrapper.jar',
    '--no-daemon',
    '--max-workers=2',
    '-I',
    init,
    ':certificate-trust-proof:assembleDebug'
  ],
  {
    cwd: path.join(root, 'android'),
    env,
    windowsHide: true,
    stdio: 'inherit'
  }
);
console.log(path.join(scratch, 'build/outputs/apk/debug/certificate-trust-proof-debug.apk'));
