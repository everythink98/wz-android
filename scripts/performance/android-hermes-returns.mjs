import { execFileSync, spawnSync } from 'node:child_process';
import { unsignedReleaseChildEnv } from '../release-environment.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { originalPositionFor } from '@jridgewell/trace-mapping';
import { forumTopicIdentity } from '../../src/domain/forum/topicLinkIdentity.cjs';
import {
  assertSameInstalledApk,
  inspectDeviceApk,
  installCheckedDeviceApk,
  readIsolatedDeviceApk
} from '../device-apk-install.mjs';
import { androidAdbPath } from '../android-sdk.mjs';
import { readProofAvd, sharedApi35Avd } from '../isolated-proof-avd.mjs';
import {
  decodeHermesReports,
  fileSha256,
  loadFrozenMap,
  returnTraceConfig,
  summarizeReturn
} from './hermes-return-profile.mjs';

const READER = 'com.wz.reader',
  TEST = 'com.wz.reader.hermessamplingtest';
const { values } = parseArgs({
  options: {
    target: { type: 'string' },
    runner: { type: 'string' },
    audit: { type: 'string' },
    map: { type: 'string' },
    out: { type: 'string' },
    serial: { type: 'string' },
    avd: { type: 'string', default: sharedApi35Avd },
    perfetto: { type: 'boolean' },
    'perfetto-sched': { type: 'boolean' },
    'perfetto-gfx': { type: 'boolean' },
    transcript: { type: 'string' },
    rounds: { type: 'string', default: '3' },
    url: { type: 'string', default: 'https://www.nodeseek.com/post-863650-1' },
    title: { type: 'string', default: '整活帖' }
  }
});
if (!values.target || !values.runner || !values.audit || !values.map || (values.serial && values.transcript))
  throw new Error(
    'Supply --target APK --runner TEST_APK --audit FROZEN_APK_JSON --map HERMES_MAP. Optional capture: --serial EMULATOR --out DIR. Offline analysis: --transcript FILE --out DIR.'
  );
const adbTool = values.serial ? androidAdbPath() : undefined;
const audit = JSON.parse(readFileSync(values.audit));
const app = inspectDeviceApk(values.target),
  test = inspectDeviceApk(values.runner);
if (
  app.package !== READER ||
  test.package !== TEST ||
  app.apkSha256 !== audit.sha256 ||
  audit.debuggable !== false ||
  app.certificate !== audit.certificate ||
  app.certificate !== test.certificate
)
  throw new Error('Release target, runner or signing identity mismatch');
const map = loadFrozenMap(values.map, audit.sourceMapSha256);
const known = new Map();
for (const offset of map.ordered) {
  if (!map.functionEnd.has(offset)) continue;
  const source = originalPositionFor(map.trace, { line: 1, column: offset });
  if (source.source && /\/(AppNavigator|FeedScreen|TopicScreen)\.tsx$/.test(source.source))
    known.set(source.source, { offset, line: source.line, column: source.column });
  if (known.size === 3) break;
}
if (known.size !== 3) throw new Error('Frozen map lacks validated application function positions');
const input = {
  target: app.apkSha256,
  runner: test.apkSha256,
  certificate: app.certificate,
  map: audit.sourceMapSha256
};
const preflight = {
  ...input,
  functionCount: map.functionCount,
  distinctOffsets: map.ordered.length,
  sharedOffsets: map.sharedStarts,
  mapProbes: Object.fromEntries(known)
};
if (!values.serial && !values.transcript) {
  console.log(JSON.stringify(preflight, null, 2));
  process.exit(0);
}
if (!values.out) throw new Error('Capture and offline analysis require an output directory');
const url = new URL(values.url),
  topic = forumTopicIdentity(url);
const rounds = Number(values.rounds);
if (
  !topic ||
  url.protocol !== 'https:' ||
  url.username ||
  url.password ||
  !values.title ||
  !Number.isInteger(rounds) ||
  rounds < 1 ||
  rounds > 10
)
  throw new Error('Invalid public topic identity, title, or return count');
mkdirSync(values.out, { recursive: true });
const dest = mkdtempSync(path.join(values.out, 'hermes-capture-'));
let output;
let pairedTraceSha256;
if (values.serial) {
  if (!/^emulator-\d+$/.test(values.serial)) throw new Error('A dedicated emulator serial is required');
  const env = unsignedReleaseChildEnv(process.env, {});
  const adb = (...cmd) =>
    execFileSync(adbTool, ['-s', values.serial, ...cmd], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    }).replace(/\r/g, '');
  if (values.avd !== sharedApi35Avd || readProofAvd(adb) !== values.avd)
    throw new Error('Hermes capture requires the selected dedicated AVD');
  if (!audit.groups?.['native/' + adb('shell', 'getprop', 'ro.product.cpu.abi').trim()])
    throw new Error('Target APK does not contain the emulator ABI');
  const identities = [];
  const root = path.resolve(import.meta.dirname, '../..');
  for (const [pkg, apk, expected] of [
    [READER, values.target, app.apkSha256],
    [TEST, values.runner, test.apkSha256]
  ]) {
    const before = readIsolatedDeviceApk(adb, pkg);
    const after =
      before?.apkSha256 === expected
        ? before
        : installCheckedDeviceApk(root, { sha256: expected }, { adb, pkg, apk, expected: before, allowNew: !before });
    identities.push({ pkg, before, after });
  }
  writeFileSync(path.join(dest, 'installations.json'), JSON.stringify(identities));
  const topicArg = Buffer.from(JSON.stringify({ ...topic, url: url.href, title: values.title })).toString('base64url');
  const command = [
    '-s',
    values.serial,
    'shell',
    'am',
    'instrument',
    '-w',
    '-r',
    '-e',
    'expectedSha',
    input.target,
    '-e',
    'testSha',
    input.runner,
    '-e',
    'topic',
    topicArg,
    '-e',
    'rounds',
    String(rounds),
    TEST + '/.HermesReturnInstrumentation'
  ];
  const timeout = (90 + rounds * 125) * 1000;
  const remoteTrace = '/data/misc/perfetto-traces/wz-hermes-' + randomUUID() + '.pftrace';
  let tracer;
  if (values.perfetto || values['perfetto-sched'] || values['perfetto-gfx']) {
    const config = returnTraceConfig({
      durationMs: timeout + 10000,
      scheduling: values['perfetto-sched'],
      graphics: values['perfetto-gfx']
    });
    writeFileSync(path.join(dest, 'perfetto.pbtxt'), config);
    const started = execFileSync(
      adbTool,
      ['-s', values.serial, 'shell', 'perfetto', '--background-wait', '--txt', '-c', '-', '-o', remoteTrace],
      { env, input: config, encoding: 'utf8', windowsHide: true }
    );
    tracer = /^\s*(\d+)\s*$/m.exec(started)?.[1];
    if (!tracer) throw new Error('No owned Perfetto session ID');
  }
  let run;
  try {
    run = spawnSync(adbTool, command, {
      env,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      timeout
    });
    output = run.stdout ?? '';
    writeFileSync(path.join(dest, 'instrumentation.txt'), output + (run.stderr ?? ''));
  } finally {
    if (tracer) {
      // The shared return-frame query requires a complete 1.1-second post-input window.
      await wait(1200);
      const commandLine = () => adb('shell', 'sh', '-c', `'cat /proc/${tracer}/cmdline 2>/dev/null || true'`);
      const owned = () => {
        const current = commandLine();
        return current.includes('perfetto') && current.includes(remoteTrace);
      };
      if (owned()) adb('shell', 'kill', '-INT', tracer);
      for (let attempt = 0; attempt < 40 && owned(); attempt++) await wait(250);
      if (owned()) throw new Error('Owned Perfetto session did not flush in time');
      adb('pull', remoteTrace, path.join(dest, 'return.pftrace'));
      pairedTraceSha256 = fileSha256(path.join(dest, 'return.pftrace'));
      adb('shell', 'rm', remoteTrace);
    }
  }
  if (run.error || run.status !== 0)
    throw new Error(
      'Hermes instrumentation did not complete; preserved the local instrumentation transcript in ' + dest
    );
  for (const { pkg, after } of identities) {
    assertSameInstalledApk(readIsolatedDeviceApk(adb, pkg), after);
  }
} else {
  output = readFileSync(values.transcript, 'utf8');
}
const reports = decodeHermesReports(output, rounds, topic);
const results = reports.map((r) => summarizeReturn(r, map, input));
writeFileSync(path.join(dest, 'report.json'), JSON.stringify({ preflight, topic, pairedTraceSha256, results }));
const summary = results.map(({ samples, ...remaining }) => ({
  ...remaining,
  mappedThrough120ms: samples.filter(
    (sample) => sample.afterBackMs >= 0 && sample.afterBackMs < 120 && sample.stack.length
  ).length
}));
console.log(JSON.stringify({ directory: dest, summary }, null, 2));
if (!summary.some((r) => r.mappedThrough120ms > 0)) process.exitCode = 2;
