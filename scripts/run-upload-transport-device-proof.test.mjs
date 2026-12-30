import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  formatUploadTransportProofSummary,
  NOT_VERIFIED_ON_ANDROID_FULL_CHAIN,
  runUploadProofCases,
  selectUploadProofDevice,
  uploadProofLimits,
  verifyUploadTransportCase
} from './run-upload-transport-device-proof.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const TOKEN = '0123456789abcdef0123456789abcdef';
const BUILD_ID = 'fedcba9876543210fedcba9876543210';
const PORT_A = 39082;
const PORT_B = 39083;
test('requires two fixed distinct TCP ports and a complete decimal payload size before device selection', () => {
  assert.deepEqual(uploadProofLimits({}), { portA: PORT_A, portB: PORT_B, largeBytes: 16 * 1024 * 1024 });
  assert.deepEqual(uploadProofLimits({ 'port-a': '1', 'port-b': '65535', 'large-bytes': '65536' }), {
    portA: 1,
    portB: 65535,
    largeBytes: 65536
  });
  for (const raw of ['', '0', '65536', '39081x', '39081.9', '0x1024', ' 39081', '39083']) {
    assert.throws(() => uploadProofLimits({ 'port-a': raw }), /port/);
  }
  for (const raw of ['', '65535', '65536x', '65536.9', '1e8', '9007199254740992']) {
    assert.throws(() => uploadProofLimits({ 'large-bytes': raw }), /large-bytes/);
  }
});

const PROOF_EXPECTATIONS = {
  expectedToken: TOKEN,
  expectedBuildId: BUILD_ID,
  portA: PORT_A,
  portB: PORT_B
};

function makeBaseReceipt(caseId, { progress, ...overrides } = {}) {
  return {
    token: TOKEN,
    buildId: BUILD_ID,
    caseId,
    verificationKind: 'android-full-chain',
    checkpoint: 'completed',
    isHermes: true,
    isDev: false,
    settledCount: 1,
    mayHaveSent: caseId !== 'cancel-in-sending-before-send',
    durationMs: 120,
    outcome: 'load',
    status: 200,
    responseUrl: `http://127.0.0.1:${PORT_A}/${caseId}`,
    headers: { location: null, 'retry-after': null, 'cf-mitigated': null, 'content-type': 'application/json' },
    errorName: null,
    isRequestTimeoutError: false,
    isRequestCanceledError: false,
    isTypeError: false,
    warmupStatus: null,
    observedSendingBeforeCancel: false,
    progress: {
      uploadingCount: 0,
      maxLoaded: 0,
      anyNaN: false,
      anyFractionOutOfRange: false,
      phasesSeen: ['sending', 'receiving'],
      lateProgressCount: 0,
      ...progress
    },
    ...overrides
  };
}

function makeMetrics(pathname, requestOverrides = {}, serverBOverrides = {}) {
  const requests = pathname
    ? [
        {
          method: 'POST',
          path: pathname,
          hasCookieHeader: false,
          hasApiKeyHeader: true,
          drainComplete: true,
          statusSent: 200,
          ...requestOverrides
        }
      ]
    : [];
  return {
    serverA: {
      postCount: requests.length,
      postCounts: pathname ? { [pathname]: 1 } : {},
      totalXWzHeaders: 0,
      requests
    },
    serverB: { connectionCount: 0, requestCount: 0, receivedBytes: 0, ...serverBOverrides }
  };
}

function verify(caseId, receipt, metrics) {
  return verifyUploadTransportCase({ caseId, receipt, metrics, ...PROOF_EXPECTATIONS });
}

test('requires a completed warmup before the single dropped POST', () => {
  const id = 'drop-after-receive';
  const receipt = makeBaseReceipt(id, { warmupStatus: 200, outcome: 'error', isTypeError: true });
  const metrics = makeMetrics('/drop-after-receive');
  metrics.serverA.requests.unshift({ method: 'GET', path: '/warmup' });
  assert.equal(verify(id, receipt, metrics).passed, true);
  metrics.serverA.requests.reverse();
  assert.throws(() => verify(id, receipt, metrics), /warmup/);
});

test('allows skipped upload phases but rejects reversed or regressing transitions', () => {
  const id = 'small-fast-200';
  const check = (phasesSeen) =>
    verify(id, makeBaseReceipt(id, { progress: { phasesSeen } }), makeMetrics('/small-fast-200'));
  assert.equal(check(['sending', 'receiving']).passed, true);
  assert.equal(check(['sending', 'uploading', 'waiting-response', 'receiving']).passed, true);
  for (const phases of [
    ['receiving', 'sending'],
    ['sending', 'receiving', 'uploading'],
    ['sending', 'uploading', 'sending', 'receiving']
  ]) {
    assert.throws(() => check(phases), /phases/);
  }
});

test('distinguishes absent and zero Retry-After with exact response paths', () => {
  for (const [id, path, status, retry, query] of [
    ['status-408-default', '/status-408', 408, null, ''],
    ['status-408-retry-after-0', '/status-408', 408, '0', '?retryAfter=0'],
    ['status-503-retry-after-0', '/status-503-retry-after-0', 503, '0', '']
  ]) {
    const receipt = makeBaseReceipt(id, {
      status,
      headers: { 'retry-after': retry },
      responseUrl: `http://127.0.0.1:${PORT_A}${path}${query}`
    });
    const metrics = makeMetrics(path, { statusSent: status, query });
    assert.equal(verify(id, receipt, metrics).passed, true);
    assert.throws(
      () => verify(id, { ...receipt, headers: { 'retry-after': retry === null ? '0' : null } }, metrics),
      /Retry-After/
    );
    assert.throws(() => verify(id, { ...receipt, responseUrl: receipt.responseUrl + 'x' }, metrics), /responseUrl/);
  }
});

function uploadDeviceFixture(
  t,
  { changed, failRemoval, failClose, badReceipt, chosenCases = ['small-fast-200'] } = {}
) {
  const directory = mkdtempSync(path.join(tmpdir(), 'upload-proof-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const outputPath = path.join(directory, 'report.json');
  const installedIdentity = { uid: '10001', firstInstallTime: 'original', apkSha256: 'a'.repeat(64) };
  const cleanup = [];
  const release = (resource) => {
    assert.equal(existsSync(outputPath), false);
    cleanup.push(resource);
  };
  let caseId;
  let token;
  let receiptRead = false;
  const adb = (...args) => {
    if (args[0] === 'reverse') {
      if (args[1] === '--remove') {
        release(args[2]);
        if (failRemoval && args[2] === 'tcp:' + PORT_A) throw new Error('remove failed');
      }
      return '';
    }
    if (args[1] === 'am') {
      if (receiptRead) release(args[2]);
      if (args[2] === 'start') [, caseId, token] = new URL(args.at(-1)).pathname.split('/');
      return '';
    }
    if (args[1] === 'run-as') {
      receiptRead = true;
      return JSON.stringify(makeBaseReceipt(caseId, { token, status: badReceipt ? 400 : 200 }));
    }
    if (args[1] === 'dumpsys') {
      const uid = changed && receiptRead ? '10002' : installedIdentity.uid;
      // One anomalous read must freeze cleanup even if a retry would see the original installation.
      if (receiptRead) changed = false;
      return `appId=${uid}\nfirstInstallTime=original\nUser 0: installed=true`;
    }
    if (args[1] === 'pm') return 'package:/data/app/proof/base.apk';
    if (args[1] === 'sha256sum') return installedIdentity.apkSha256;
    assert.fail(args.join(' '));
  };
  const servers = {
    portA: PORT_A,
    portB: PORT_B,
    reset() {},
    getMetrics: () => makeMetrics('/small-fast-200'),
    async close() {
      release('close');
      if (failClose) throw new Error('close failed');
    }
  };
  return {
    outputPath,
    cleanup,
    run: () =>
      runUploadProofCases({
        adb,
        servers,
        installedIdentity,
        chosenCases,
        largeBytes: 65536,
        expectedBuildId: BUILD_ID,
        selected: { serial: 'fixture', avd: 'isolated' },
        outputPath
      })
  };
}

test('upload identity drift freezes all device cleanup but closes the host server', async (t) => {
  const fixture = uploadDeviceFixture(t, { changed: true });
  await assert.rejects(fixture.run(), /identity changed/);
  assert.deepEqual(fixture.cleanup, ['close']);
  assert.equal(existsSync(fixture.outputPath), false);
});

test('installation drift after one upload blocks the next scenario and device cleanup (RELEASE-02)', async (t) => {
  const fixture = uploadDeviceFixture(t, {
    changed: true,
    chosenCases: ['small-fast-200', 'credentials-omit-no-cookie']
  });
  await assert.rejects(fixture.run(), /identity changed/);
  assert.deepEqual(fixture.cleanup, ['close']);
  assert.equal(existsSync(fixture.outputPath), false);
});

function assertAllReleased(cleanup) {
  assert.deepEqual(cleanup.toSorted(), ['force-stop', 'tcp:' + PORT_A, 'tcp:' + PORT_B, 'close'].toSorted());
}

test('upload cleanup attempts every owned resource and never publishes success on failure', async (t) => {
  for (const failure of [{ failRemoval: true }, { failClose: true }]) {
    const fixture = uploadDeviceFixture(t, failure);
    await assert.rejects(fixture.run(), failure.failRemoval ? /remove failed/ : /close failed/);
    assertAllReleased(fixture.cleanup);
    assert.equal(existsSync(fixture.outputPath), false);
  }
});

test('upload proof keeps both the original failure and a cleanup failure', async (t) => {
  const fixture = uploadDeviceFixture(t, { badReceipt: true, failClose: true });
  await assert.rejects(fixture.run(), (error) => {
    assert(error instanceof AggregateError);
    assert.match(error.errors[0].message, /expected HTTP 200/);
    assert.match(error.errors[1].message, /close failed/);
    return true;
  });
  assert.equal(existsSync(fixture.outputPath), false);
});

test('upload proof reports success only after device and host cleanup', async (t) => {
  const fixture = uploadDeviceFixture(t);
  await fixture.run();
  assertAllReleased(fixture.cleanup);
  const report = JSON.parse(readFileSync(fixture.outputPath, 'utf8'));
  assert.equal(report.passed, true);
  assert.equal(report.buildId, BUILD_ID);
  assert.equal(report.counts.total, 1);
});

test('selectUploadProofDevice refuses the main retained-data AVD and selects only the isolated proof AVD', () => {
  const devices = 'List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n';
  const avdMap = {
    'emulator-5554': 'WZ_Pixel_API_35',
    'emulator-5556': 'WZ_Performance_Isolated_20261201'
  };
  const selected = selectUploadProofDevice(devices, (serial) => avdMap[serial]);
  assert.deepEqual(selected, { serial: 'emulator-5556', avd: 'WZ_Performance_Isolated_20261201' });

  assert.throws(
    () => selectUploadProofDevice('List of devices attached\nemulator-5554\tdevice\n', (serial) => avdMap[serial]),
    /Expected exactly one connected/
  );
  assert.throws(
    () => selectUploadProofDevice(devices, (serial) => avdMap[serial], 'emulator-5554'),
    /Expected exactly one connected/
  );
});

test('rejects cross-origin traffic, internal headers and false settlements', () => {
  const location = `http://127.0.0.1:${PORT_B}/sink`;
  const redirect = makeBaseReceipt('redirect-307', {
    status: 307,
    headers: { location, 'retry-after': null, 'cf-mitigated': null, 'content-type': 'application/json' }
  });
  const redirectMetrics = makeMetrics('/redirect-307', { statusSent: 307 });
  const redirectOk = verify('redirect-307', redirect, redirectMetrics);
  assert.equal(redirectOk.passed, true);
  assert.equal(redirectOk.serverBReceivedBytes, 0);
  assert.throws(
    () => verify('redirect-307', { ...redirect, caseId: 'small-fast-200' }, redirectMetrics),
    /receipt caseId mismatch/
  );

  const forwarded = makeMetrics(
    '/redirect-307',
    { statusSent: 307 },
    { connectionCount: 1, requestCount: 1, receivedBytes: 42 }
  );
  assert.throws(
    () => verify('redirect-307', { ...redirect, headers: { location } }, forwarded),
    /cross-origin Server B received traffic/
  );

  const leaked = makeMetrics('/small-fast-200');
  leaked.serverA.totalXWzHeaders = 1;
  assert.throws(
    () => verify('small-fast-200', makeBaseReceipt('small-fast-200'), leaked),
    /internal x-wz-\* header leaked/
  );

  const omit = 'credentials-omit-no-cookie';
  const receipt = makeBaseReceipt(omit);
  assert.equal(verify(omit, receipt, makeMetrics('/small-fast-200')).passed, true);
  assert.throws(
    () => verify(omit, receipt, makeMetrics('/small-fast-200', { hasCookieHeader: true })),
    /Cookie header leaked/
  );

  const dropped = makeBaseReceipt('headers-200-then-drop-mid-body', { outcome: 'load', status: 200 });
  assert.throws(
    () =>
      verify(
        'headers-200-then-drop-mid-body',
        dropped,
        makeMetrics('/headers-200-then-drop-mid-body', { statusSent: 200 })
      ),
    /expected TypeError settlement/
  );

  const canceled = makeBaseReceipt('hang-after-upload-write', {
    outcome: 'error',
    status: null,
    errorName: 'RequestCanceledError',
    isRequestCanceledError: true,
    isRequestTimeoutError: false,
    durationMs: 3100,
    progress: { phasesSeen: ['sending', 'uploading', 'waiting-response'] }
  });
  const disconnected = makeMetrics('/hang-after-upload-write', { disconnectedByClient: true, statusSent: null });
  assert.throws(() => verify('hang-after-upload-write', canceled, disconnected), /expected RequestTimeoutError/);
});

test('requires zero network traffic when canceled before send and reports Android coverage gaps', () => {
  const cancel = 'cancel-in-sending-before-send';
  const cancelBeforeSendReceipt = makeBaseReceipt(cancel, {
    outcome: 'error',
    status: null,
    errorName: 'RequestCanceledError',
    isRequestCanceledError: true,
    mayHaveSent: false,
    observedSendingBeforeCancel: true,
    progress: {
      uploadingCount: 0,
      phasesSeen: ['sending'],
      lateProgressCount: 0
    }
  });
  const cancelBeforeSendOk = verify(cancel, cancelBeforeSendReceipt, makeMetrics());
  assert.equal(cancelBeforeSendOk.passed, true);
  assert.equal(cancelBeforeSendOk.verificationKind, 'android-full-chain');
  assert.equal(cancelBeforeSendOk.mayHaveSent, false);
  assert.equal(cancelBeforeSendOk.serverAPostCount, 0);
  assert.equal(cancelBeforeSendOk.serverBRequestCount, 0);
  assert.equal(cancelBeforeSendOk.serverBReceivedBytes, 0);
  assert.equal(cancelBeforeSendOk.buildId, BUILD_ID);

  assert.throws(
    () => verify(cancel, { ...cancelBeforeSendReceipt, mayHaveSent: true }, makeMetrics()),
    /expected mayHaveSent === false/
  );
  assert.throws(
    () => verify(cancel, cancelBeforeSendReceipt, makeMetrics('/small-fast-200')),
    /expected Server A total POST === 0/
  );

  assert.throws(
    () => verify(cancel, { ...cancelBeforeSendReceipt, verificationKind: 'simulated' }, makeMetrics()),
    /expected verificationKind=android-full-chain/
  );
  const gaps = NOT_VERIFIED_ON_ANDROID_FULL_CHAIN.map((item) => item.id);
  for (const id of ['native-unknown-total-stream', 'https-linuxdo-include-cookie', 'native-blocked-proxy-port9'])
    assert(gaps.includes(id), id);
  for (const item of NOT_VERIFIED_ON_ANDROID_FULL_CHAIN) {
    for (const ref of item.coveredBy) {
      assert.equal(existsSync(path.join(REPO_ROOT, ref)), true, `Missing coveredBy path on disk: ${ref}`);
    }
  }
  const formatted = formatUploadTransportProofSummary({
    buildId: BUILD_ID,
    summaries: [cancelBeforeSendOk]
  });
  assert.match(formatted, /cancel-in-sending-before-send.*android-full-chain/);
  assert.ok(formatted.includes(BUILD_ID));
  for (const gap of gaps) assert.ok(formatted.includes(gap), gap);
});
