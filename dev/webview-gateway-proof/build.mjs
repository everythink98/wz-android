import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  apkDigest,
  checkoutIdentity,
  finishAndroidBuild,
  generateAndroidAssets
} from '../../scripts/android-artifact.mjs';
import { deviceProofFixture, prepareProofInputs, proofManifest } from '../../scripts/device-proof-build.mjs';
import { unsignedReleaseChildEnv } from '../../scripts/release-environment.mjs';
import { routeDTrials } from './cases.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const android = path.join(root, 'android');
const [directory, mode, option, ...rest] = process.argv.slice(2);
if (mode === '--sites-h1')
  throw new Error('正式 Yuetan AAR 不支持强制 HTTP/1.1。可用 --route-d 在自有回环服务端限定协议。');
const compileOnly = option === '--compile-only';
if (
  !directory ||
  !['--route-d', '--sites', '--resolvers'].includes(mode) ||
  (option !== undefined && !compileOnly) ||
  rest.length
)
  throw new Error('Usage: build.mjs <scratch> (--route-d | --sites | --resolvers) [--compile-only]');
const scratch = path.resolve(directory);
if (!scratch.startsWith(path.join(root, '.codex-tmp') + path.sep))
  throw new Error('Expected a private scratch directory');
const fixture = path.join(scratch, 'gateway');
const compare = mode === '--resolvers';
const sites = mode !== '--route-d';
const entry = compare
  ? 'dev/webview-gateway-proof/resolvers.tsx'
  : sites
    ? 'dev/webview-gateway-proof/sites.tsx'
    : 'dev/webview-gateway-proof/index.tsx';
if (existsSync(fixture) || existsSync(path.join(scratch, 'mock_server.pk8')))
  throw new Error('Use a fresh scratch directory');
if (!compileOnly) {
  for (const leaf of ['leaf1.der', 'leaf2.der', 'leaf3.der']) {
    if (existsSync(path.join(scratch, leaf)) === sites)
      throw new Error('Run the local peer only for controlled checks');
  }
}
const env = unsignedReleaseChildEnv(process.env, { NODE_ENV: 'production' });
// Capture inputs before copying the production module, not after assembling a private snapshot.
const build = compileOnly ? null : { inputs: prepareProofInputs(root, entry, env), checkout: checkoutIdentity(root) };
if (!build) generateAndroidAssets(root, env);
if (!sites && !compileOnly) {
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
  let matches = 0;
  const changed = source.replaceAll(before, (...args) => {
    matches++;
    return typeof after === 'function' ? after(...args) : after;
  });
  if (matches !== 1) throw new Error(`Expected one fixture binding in ${file}, found ${matches}: ${before}`);
  writeFileSync(path.join(network, file), changed);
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
  // Keep the current route arguments, including the caller's null handling.
  inject(
    'NetworkProxyModule.kt',
    /\bgateway\s*=\s*WebViewTlsGateway\.forRoute\(/g,
    'socketConnector = ProbeSockets::connect, gateway = ProbeSockets.gateway('
  );
  // Only accept simple references. The rest of the constructor (including both timeouts)
  // stays in production code, even when more request options are added.
  inject(
    'YuetanExchange.kt',
    /\bTransport\.Request\(\s*(\w+)\s*,\s*([\w.]+)\s*,\s*(\w+)\s*,/g,
    (_, host, port, addresses) =>
      `Transport.Request(${host}, ProbeSockets.port(${host}, ${port}), ProbeSockets.addresses(${addresses}),`
  );
  inject(
    'NetworkProxyModule.kt',
    'putBoolean("ok", ok)',
    `putBoolean("ok", ok)
    putString("features", listOf(WebViewFeature.PROXY_OVERRIDE, WebViewFeature.COOKIE_INTERCEPT,
      WebViewFeature.DOCUMENT_START_SCRIPT, WebViewFeature.WEB_MESSAGE_LISTENER, WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)
      .joinToString("") { if (WebViewFeature.isFeatureSupported(it)) "1" else "0" })`
  );
}
const write = (file, s) => writeFileSync(path.join(fixture, file), s);
const platformInit = `
beforeProject { p ->
  if (p.gradle.parent != null || p.path != ':forum-platform') return
  p.layout.buildDirectory.set(new File('${fixture.replaceAll('\\', '/')}/lib/build'))
  p.plugins.withId('com.android.library') {
    p.extensions.getByName('androidComponents').finalizeDsl { dsl ->
      dsl.sourceSets.main.java.setSrcDirs([new File('${sources.replaceAll('\\', '/')}')])
    }
  }
}
`;

function gradle(init, ...tasks) {
  write('init.gradle', init + platformInit);
  execFileSync(
    'java',
    [
      '-jar',
      'gradle/wrapper/gradle-wrapper.jar',
      '--no-daemon',
      '--max-workers=2',
      sites ? '-PreactNativeArchitectures=arm64-v8a' : '-PreactNativeArchitectures=x86_64,arm64-v8a',
      '-I',
      path.join(fixture, 'init.gradle'),
      ...tasks
    ],
    { cwd: android, stdio: 'inherit', windowsHide: true, env }
  );
}

if (!build) {
  // Compile the same private source set without creating a trust configuration or a runnable app.
  gradle('', ':forum-platform:compileReleaseKotlin', ':forum-platform:compileReleaseJavaWithJavac');
} else {
  const { init, buildId } = deviceProofFixture(android, fixture, { entryFile: entry, allowLoopbackCleartext: !sites });
  const manifest = proofManifest({ debuggable: false, networkConfig: sites ? '' : 'gateway_peer' });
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
      .replace('阅坛专项验收', sites ? '阅坛只读回归' : '阅坛网络验证')
  );
  const output = path.join(fixture, 'build');
  gradle(
    init +
      `
beforeProject { p ->
  if (p.gradle.parent != null) return
  p.plugins.withId('com.android.application') {
    p.extensions.getByName('androidComponents').finalizeDsl { it.defaultConfig.applicationId = 'com.wz.reader.gatewayprobe.dual' }
  }
}
`,
    '-PwzProofBuildDir=' + output,
    '-I',
    path.join(root, 'scripts/android-test-build.gradle'),
    ':app:assembleRelease'
  );
  const apk = path.join(fixture, 'probe.apk');
  copyFileSync(path.join(output, 'outputs/apk/release/app-release.apk'), apk);
  finishAndroidBuild(root, apk, build.inputs, buildId, 'proof', build.checkout);
  console.log('Probe', apkDigest(apk).slice(0, 12));
}
