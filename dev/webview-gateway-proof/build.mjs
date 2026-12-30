import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkoutIdentity, finishAndroidBuild, apkDigest } from '../../scripts/android-artifact.mjs';
import { deviceProofFixture, offlineEntry, prepareProofInputs } from '../../scripts/device-proof-build.mjs';
import { unsignedReleaseChildEnv } from '../../scripts/release-environment.mjs';
import { routeDTrials } from './cases.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const android = path.join(root, 'android');
const scratch = path.resolve(process.argv[2]);
if (!scratch.startsWith(path.join(root, '.codex-tmp') + path.sep))
  throw new Error('Expected a private scratch directory');
const fixture = path.join(scratch, 'gateway');
const compare = process.argv[3] === '--resolvers';
if (process.argv[3] === '--sites-h1')
  throw new Error('正式 Yuetan AAR 不支持强制 HTTP/1.1。可用 --route-d 在自有回环服务端限定协议。');
const sites = compare || process.argv[3] === '--sites';
const entry = compare
  ? 'dev/webview-gateway-proof/resolvers.tsx'
  : sites
    ? 'dev/webview-gateway-proof/sites.tsx'
    : 'dev/webview-gateway-proof/index.tsx';
if (process.argv.length !== 4 || (!sites && process.argv[3] !== '--route-d'))
  throw new Error('Usage: build.mjs <scratch> --route-d | --sites | --resolvers');
if (existsSync(fixture) || existsSync(path.join(scratch, 'mock_server.pk8')))
  throw new Error('Use a fresh scratch directory');
for (const leaf of ['leaf1.der', 'leaf2.der', 'leaf3.der']) {
  if (existsSync(path.join(scratch, leaf)) === sites) throw new Error('Run the local peer only for controlled checks');
}
if (!sites) {
  copyFileSync(path.join(import.meta.dirname, 'page.html'), path.join(scratch, 'page.html'));
  writeFileSync(path.join(scratch, 'plan.json'), JSON.stringify(routeDTrials()));
}
// Only replace :forum-platform's Java/Kotlin source directory. The module still
// verifies transport-lock.json and resolves its production Yuetan AAR.
const sources = path.join(fixture, 'platform');
const original = path.join(root, 'modules/forum-platform/android/src/main/java');
cpSync(original, sources, { recursive: true });
const network = path.join(sources, 'com/wz/reader/network');
if (!sites) {
  for (const file of ['ProbeSockets.kt', 'ForeignClientActivity.java'])
    copyFileSync(path.join(import.meta.dirname, file), path.join(network, file));
}

// Inject only in the private copy used by this APK. Neither production profile
// parsing nor the set of origins, request gateway or TLS checks are changed.
function inject(file, before, after) {
  const source = readFileSync(path.join(network, file), 'utf8').replaceAll('\r\n', '\n');
  if (source.split(before).length !== 2) throw new Error('Update the test fixture adapter for ' + file);
  writeFileSync(path.join(network, file), source.replace(before, after));
}
if (compare) {
  const { dohPresets } = await import('../../src/platform/network/dohSettings.ts');
  copyFileSync(path.join(import.meta.dirname, 'ResolverComparison.kt'), path.join(network, 'ResolverComparison.kt'));
  const anchor = '  @ReactMethod\n  fun getDefaultWebViewUserAgent';
  inject(
    'NetworkProxyModule.kt',
    anchor,
    `  @ReactMethod
  fun compareResolver(round: Int, index: Int, role: String, ua: String, promise: Promise) {
    runOnWorker(promise, "E_SITE_PROBE") {
      resolveCatching(promise, "E_SITE_PROBE", "公开站点读取失败") {
        require(round in 1..2 && index in 0 until ${dohPresets.length})
        com.wz.reader.compareResolver(role, ua).also { result ->
          android.util.Log.i("WzDohCompare", "sample $round $index $role $result")
        }
      }
    }
  }

` + anchor
  );
} else if (sites) {
  copyFileSync(path.join(import.meta.dirname, 'ReadOnlySites.kt'), path.join(network, 'ReadOnlySites.kt'));
  const { sourceCatalog } = await import('../../src/domain/forum/sourceCatalog.ts');
  const hosts = Object.values(sourceCatalog).map(({ baseUrl }) => {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' || url.origin !== baseUrl || !/^[a-z0-9.-]+$/.test(url.hostname))
      throw new Error('Unexpected public forum origin');
    return JSON.stringify(url.hostname);
  });
  inject('ReadOnlySites.kt', 'emptySet<String>()', 'setOf(' + hosts.join(', ') + ')');
  const anchor = '  @ReactMethod\n  fun getDefaultWebViewUserAgent';
  inject(
    'NetworkProxyModule.kt',
    anchor,
    `  @ReactMethod
  fun checkPublicSite(origin: String, ua: String, promise: Promise) {
    runOnWorker(promise, "E_SITE_PROBE") {
      resolveCatching(promise, "E_SITE_PROBE", "公开站点读取失败") { com.wz.reader.checkPublicSite(origin, ua) }
    }
  }

` + anchor
  );
} else {
  // Two synthetic origins only. This private source set never changes product grants.
  inject(
    'ForumNetworkSites.kt',
    'ForumNetworkSites(BuildConfig.FORUM_NETWORK_SITES)',
    'ForumNetworkSites(BuildConfig.FORUM_NETWORK_SITES + arrayOf(' +
      'arrayOf("fixture", "portal.probe.test", "portal.probe.test", "true", "files.peer.test", "")))'
  );
  // Compare the same page with the existing challenge tunnel in the isolated baseline only.
  const gateway =
    'if (parsed is EncryptedDnsProfile) WebViewTlsGateway(GatewayCertificateIdentity.load(reactContext), ' +
    'if (parsed.endpoint.encodedPath == "/dns/baseline") "portal.probe.test" else "files.peer.test") else null';
  inject(
    'NetworkProxyModule.kt',
    'gateway = WebViewTlsGateway.forRoute(reactContext, parsed))',
    'gateway = ' + gateway + ', socketConnector = ProbeSockets::connect)'
  );
  inject('YuetanExchange.kt', 'Transport.Request(', 'ProbeSockets.request(');
  inject(
    'NetworkProxyModule.kt',
    'putBoolean("ok", ok)',
    `putBoolean("ok", ok)
    putString("features", listOf(WebViewFeature.PROXY_OVERRIDE, WebViewFeature.COOKIE_INTERCEPT,
      WebViewFeature.DOCUMENT_START_SCRIPT, WebViewFeature.WEB_MESSAGE_LISTENER, WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)
      .joinToString("") { if (WebViewFeature.isFeatureSupported(it)) "1" else "0" })`
  );
}
const { init, buildId } = deviceProofFixture(android, fixture, { entryFile: entry, allowLoopbackCleartext: true });
const { manifest } = deviceProofFixture(android, fixture, { entryFile: offlineEntry });
const id = 'com.wz.reader.gatewayprobe.dual';
const write = (file, s) => writeFileSync(path.join(fixture, file), s);
if (!sites) {
  for (const dir of ['xml', 'raw']) mkdirSync(path.join(fixture, 'res', dir), { recursive: true });
  for (const f of ['leaf1.der', 'leaf2.der']) copyFileSync(path.join(scratch, f), path.join(fixture, 'res/raw', f));
  write(
    'res/xml/gateway_peer.xml',
    `<network-security-config>
  <base-config cleartextTrafficPermitted="false"/>
  <domain-config>
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">files.peer.test</domain>
    <domain includeSubdomains="false">sub.files.peer.test</domain>
    <domain includeSubdomains="false">public.probe.test</domain>
    <domain includeSubdomains="false">portal.probe.test</domain>
    <domain includeSubdomains="false">otherfiles.peer.test</domain>
    <domain includeSubdomains="false">files.peer.test.extra.test</domain>
    <trust-anchors><certificates src="@raw/leaf1"/><certificates src="@raw/leaf2"/></trust-anchors>
  </domain-config>
</network-security-config>`
  );
}
// Start with the isolated launcher so no login callback is registered.
write(
  'AndroidManifest.xml',
  manifest
    .replace(
      '</application>',
      sites
        ? '</application>'
        : '<activity android:name="com.wz.reader.ForeignClientActivity" android:exported="true"/></application>'
    )
    .replace(
      '<uses-permission android:name="android.permission.INTERNET" tools:node="remove"/>',
      '<uses-permission android:name="android.permission.INTERNET"/>'
    )
    .replace(
      'android:label="阅坛离线验收"',
      sites
        ? 'android:label="阅坛只读回归"'
        : 'android:networkSecurityConfig="@xml/gateway_peer" android:label="阅坛网络验证"'
    )
);
write(
  'init.gradle',
  init +
    `
beforeProject { p ->
  if (p.gradle.parent != null) return
  p.plugins.withId('com.android.application') {
    p.extensions.getByName('androidComponents').finalizeDsl { it.defaultConfig.applicationId = '${id}' }
  }
  if (p.path == ':forum-platform') {
    p.layout.buildDirectory.set(new File('${fixture.replaceAll('\\', '/')}/lib/build'))
    p.plugins.withId('com.android.library') {
      p.extensions.getByName('androidComponents').finalizeDsl { dsl ->
        dsl.sourceSets.main.java.setSrcDirs([new File('${sources.replaceAll('\\', '/')}')])
      }
    }
  }
}
`
);
const env = unsignedReleaseChildEnv(process.env, { NODE_ENV: 'production' });
const inputs = prepareProofInputs(root, entry, env);
const checkout = checkoutIdentity(root);
const output = path.join(fixture, 'build');
execFileSync(
  'java',
  [
    '-jar',
    'gradle/wrapper/gradle-wrapper.jar',
    '--no-daemon',
    '--max-workers=2',
    sites ? '-PreactNativeArchitectures=arm64-v8a' : '-PreactNativeArchitectures=x86_64,arm64-v8a',
    '-PwzProofBuildDir=' + output,
    '-I',
    path.join(root, 'scripts/android-test-build.gradle'),
    '-I',
    path.join(fixture, 'init.gradle'),
    ':app:assembleRelease'
  ],
  {
    cwd: android,
    stdio: 'inherit',
    windowsHide: true,
    env
  }
);
const apk = path.join(fixture, 'probe.apk');
copyFileSync(path.join(output, 'outputs/apk/release/app-release.apk'), apk);
finishAndroidBuild(root, apk, inputs, buildId, 'proof', checkout);
console.log('Probe', apkDigest(apk).slice(0, 12));
