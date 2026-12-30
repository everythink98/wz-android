import { execFileSync } from 'node:child_process';
import { androidInputs, checkoutIdentity, finishAndroidBuild, generateAndroidAssets } from './android-artifact.mjs';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { unsignedReleaseChildEnv } from './release-environment.mjs';

export const offlineEntry = 'dev/e2e/index.tsx';
export const offlinePackage = 'com.wz.reader.e2e';

// Keep the Android namespace (native classes) but never claim the reader's login callbacks.
const offlineManifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">
  <uses-permission android:name="android.permission.INTERNET" tools:node="remove"/>
  <application android:label="阅坛离线验收" android:allowBackup="false" tools:replace="android:label,android:allowBackup">
    <activity android:name="com.wz.reader.MainActivity" tools:node="replace" android:exported="true"
      android:configChanges="keyboard|keyboardHidden|orientation|screenSize|screenLayout|uiMode|smallestScreenSize|assetsPaths"
      android:launchMode="singleTask" android:windowSoftInputMode="adjustResize"
      android:theme="@style/Theme.App.SplashScreen" android:screenOrientation="portrait">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
    </activity>
  </application>
</manifest>`;

export function deviceProofFixture(
  android,
  fixture,
  { entryFile, scheme, javaFault = false, allowLoopbackCleartext = false }
) {
  const relative = path.relative(android, fixture).replaceAll('\\', '/').replaceAll("'", "\\'");
  const buildId = randomUUID().replaceAll('-', '');
  const offline = entryFile === offlineEntry;
  if (offline && (javaFault || allowLoopbackCleartext || scheme))
    throw new Error('Offline tests cannot register external entry points or network access');
  const privateStorage = [
    'dev/reader-storage-proof/index.tsx',
    'dev/review-remediation-proof/index.tsx',
    'dev/visual-gallery/index.ts'
  ].includes(entryFile);
  return {
    buildId,
    privateStorage,
    networkSecurityConfig: allowLoopbackCleartext
      ? '<?xml version="1.0" encoding="utf-8"?>\n' +
        '<network-security-config>\n' +
        '  <base-config cleartextTrafficPermitted="false" />\n' +
        '  <domain-config cleartextTrafficPermitted="true">\n' +
        '    <domain includeSubdomains="false">127.0.0.1</domain>\n' +
        '    <domain includeSubdomains="false">localhost</domain>\n' +
        '    <domain includeSubdomains="false">10.0.2.2</domain>\n' +
        // Only the update fixture addresses its local test proxy through a reserved host.
        (entryFile === 'dev/app-update-proof/index.tsx'
          ? '    <domain includeSubdomains="false">update-proof.invalid</domain>\n'
          : '') +
        '  </domain-config>\n' +
        '</network-security-config>\n'
      : undefined,
    manifest: offline
      ? offlineManifest
      : '<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:tools="http://schemas.android.com/tools">' +
        '<application android:debuggable="true" tools:replace="android:debuggable" tools:ignore="HardcodedDebugMode"' +
        (allowLoopbackCleartext ? ' android:networkSecurityConfig="@xml/wz_loopback_proof_network_security"' : '') +
        '>' +
        (privateStorage ? '<meta-data android:name="com.wz.reader.PRIVATE_STORAGE_PROOF" android:value="true"/>' : '') +
        (javaFault
          ? '<activity android:name="com.wz.reader.DiagnosticsProofFaultActivity" android:exported="true"/>'
          : '') +
        '<activity android:name="com.wz.reader.MainActivity"><intent-filter>' +
        '<action android:name="android.intent.action.VIEW"/><category android:name="android.intent.category.DEFAULT"/>' +
        `<category android:name="android.intent.category.BROWSABLE"/><data android:scheme="${scheme}"/>` +
        '</intent-filter></activity></application></manifest>',
    java: javaFault
      ? `package com.wz.reader;
public final class DiagnosticsProofFaultActivity extends android.app.Activity {
  @Override public void onCreate(android.os.Bundle state) {
    super.onCreate(state);
    throw new IllegalStateException("PRIVATE_TEST_PAYLOAD");
  }
}
`
      : undefined,
    init: `beforeProject { p ->
  p.plugins.withId('com.android.application') {
    def config = p.extensions.getByName('android')
${offline ? `    p.extensions.getByName('androidComponents').finalizeDsl { it.defaultConfig.applicationId = '${offlinePackage}' }` : ''}
    def fixture = new File(p.rootDir, '${relative}')
    config.sourceSets.getByName('release').manifest.srcFile(new File(fixture, 'AndroidManifest.xml'))
    config.sourceSets.getByName('release').java.srcDir(new File(fixture, 'java'))
${allowLoopbackCleartext ? "    config.sourceSets.getByName('release').res.srcDir(new File(fixture, 'res'))\n" : ''}    p.afterEvaluate {
      p.extensions.getByName('react').entryFile.set(new File(p.rootDir.parentFile, '${entryFile}'))
      config.defaultConfig.buildConfigField('String', 'DIAGNOSTIC_BUILD_ID', '"${buildId}"')
    }
  }
}
`
  };
}

export function prepareProofInputs(root, entryFile, env) {
  generateAndroidAssets(root, env);
  return androidInputs(root, entryFile, 'proof');
}

export function buildDeviceProof(root, { name, entryFile, scheme, allowLoopbackCleartext = false }) {
  const android = path.join(root, 'android');
  const scratch = path.join(root, '.codex-tmp');
  mkdirSync(scratch, { recursive: true });
  const fixture = mkdtempSync(path.join(scratch, `${name}-build-`));
  const config = deviceProofFixture(android, fixture, { entryFile, scheme, allowLoopbackCleartext });
  writeFileSync(path.join(fixture, 'AndroidManifest.xml'), config.manifest);
  if (config.networkSecurityConfig) {
    mkdirSync(path.join(fixture, 'res', 'xml'), { recursive: true });
    writeFileSync(
      path.join(fixture, 'res', 'xml', 'wz_loopback_proof_network_security.xml'),
      config.networkSecurityConfig
    );
  }
  writeFileSync(path.join(fixture, 'init.gradle'), config.init);
  const offline = entryFile === offlineEntry;
  const env = unsignedReleaseChildEnv(process.env, { NODE_ENV: 'production' });
  const inputs = prepareProofInputs(root, entryFile, env);
  const checkout = checkoutIdentity(root);
  const appBuildDir = path.join(fixture, 'build');
  try {
    execFileSync(
      'java',
      [
        '-jar',
        'gradle/wrapper/gradle-wrapper.jar',
        '--no-daemon',
        '--max-workers=2',
        '-PreactNativeArchitectures=x86_64',
        `-PwzProofBuildDir=${appBuildDir}`,
        '-I',
        path.join(root, 'scripts', 'android-test-build.gradle'),
        '-I',
        path.join(fixture, 'init.gradle'),
        ':app:assembleRelease'
      ],
      {
        cwd: android,
        env: {
          ...env,
          ...(config.privateStorage
            ? { EXPO_OVERRIDE_METRO_CONFIG: path.join(root, 'dev/reader-storage-proof/metro.config.cjs') }
            : {})
        },
        stdio: 'inherit',
        windowsHide: true
      }
    );
    const apk = path.join(fixture, `${name}.apk`);
    copyFileSync(path.join(appBuildDir, 'outputs/apk/release/app-release.apk'), apk);
    const artifact = finishAndroidBuild(root, apk, inputs, config.buildId, 'proof', checkout);
    return { apk, buildId: artifact.buildId, artifact };
  } finally {
    if (offline && path.dirname(fixture) === scratch && path.dirname(appBuildDir) === fixture)
      rmSync(appBuildDir, { recursive: true, force: true });
  }
}
