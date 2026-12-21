import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  formatUploadTransportProofSummary,
  NOT_VERIFIED_ON_ANDROID_FULL_CHAIN,
  selectUploadProofDevice,
  UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND,
  UPLOAD_TRANSPORT_PROOF_CASES,
  verifyUploadTransportCase
} from './run-upload-transport-device-proof.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const TOKEN = '0123456789abcdef0123456789abcdef';
const BUILD_ID = 'fedcba9876543210fedcba9876543210';
const PORT_A = 39082;
const PORT_B = 39083;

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
    verificationKind: UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND[caseId] ?? 'android-full-chain',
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
    bodyLength: 10,
    bodyJson: { ok: true },
    errorName: null,
    errorMessage: null,
    isRequestTimeoutError: false,
    isRequestCanceledError: false,
    isTypeError: false,
    warmupStatus: null,
    observedSendingBeforeCancel: false,
    observedUploadingBeforeCancel: false,
    progress: {
      totalProgressCount: 2,
      uploadingCount: 0,
      uploadingLoadedSamples: 0,
      maxLoaded: 0,
      minLoaded: null,
      monotonic: true,
      maxUploadingGapMs: 0,
      anyProgressRegressed: false,
      anyNaN: false,
      anyFractionOutOfRange: false,
      phasesSeen: ['sending', 'receiving'],
      lateProgressCount: 0,
      samples: [],
      ...progress
    },
    ...overrides
  };
}

function makeMetrics(pathname, requestOverrides = {}, serverBOverrides = {}) {
  const serverA = {
    port: PORT_A,
    postCount: 0,
    postCounts: {},
    totalXWzHeaders: 0,
    disconnectCount: 0,
    requests: []
  };
  const serverB = {
    port: PORT_B,
    connectionCount: 0,
    requestCount: 0,
    receivedBytes: 0,
    connections: [],
    ...serverBOverrides
  };
  if (!pathname) return { serverA, serverB };
  serverA.postCount = 1;
  serverA.postCounts[pathname] = 1;
  serverA.disconnectCount = requestOverrides.disconnectedByClient ? 1 : 0;
  serverA.requests.push({
    id: 1,
    method: 'POST',
    path: pathname,
    query: '',
    headerNames: ['content-length', 'content-type', 'host', 'x-api-key'],
    xWzHeaders: [],
    hasCookieHeader: false,
    hasApiKeyHeader: true,
    contentLengthHeader: '512',
    receivedBodyBytes: 512,
    bodyChunks: 1,
    drainComplete: true,
    aborted: false,
    disconnectedByClient: false,
    statusSent: 200,
    startedAt: 1000,
    endedAt: 1120,
    durationMs: 120,
    ...requestOverrides
  });
  return { serverA, serverB };
}

function verify(caseId, receipt, metrics) {
  return verifyUploadTransportCase({ caseId, receipt, metrics, ...PROOF_EXPECTATIONS });
}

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

test('verifyUploadTransportCase accepts valid Cases (a)-(e) and rejects wire/protocol regressions', () => {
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

test('explicitly distinguishes android-full-chain vs android-simulated-event and validates D1 regression cases', () => {
  assert.equal(UPLOAD_TRANSPORT_PROOF_CASES.length, 20);
  assert.equal(UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND['unknown-total-indeterminate'], 'android-simulated-event');
  assert.equal(
    UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND['loaded-gt-total-then-valid-progress'],
    'android-simulated-event'
  );
  assert.equal(UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND['cancel-in-sending-before-send'], 'android-full-chain');

  const mislabeled = makeBaseReceipt('unknown-total-indeterminate', {
    verificationKind: 'android-full-chain',
    progress: {
      uploadingCount: 1,
      phasesSeen: ['sending', 'uploading', 'receiving'],
      samples: [{ atMs: 20, phase: 'uploading', loaded: 1024, indeterminate: true }]
    }
  });
  const slowUpload = () => makeMetrics('/slow-upload-exceeds-fixed-timeout');
  assert.throws(
    () => verify('unknown-total-indeterminate', mislabeled, slowUpload()),
    /expected verificationKind=android-simulated-event/
  );

  const cancel = 'cancel-in-sending-before-send';
  const cancelBeforeSendReceipt = makeBaseReceipt(cancel, {
    outcome: 'error',
    status: null,
    errorName: 'RequestCanceledError',
    isRequestCanceledError: true,
    mayHaveSent: false,
    observedSendingBeforeCancel: true,
    progress: {
      totalProgressCount: 1,
      uploadingCount: 0,
      phasesSeen: ['sending'],
      lateProgressCount: 0,
      samples: [{ atMs: 1, phase: 'sending', indeterminate: true }]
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

  // loaded-gt-total-then-valid-progress passes with (20, 10) -> indeterminate uploading, (21, 30) -> fraction=0.7.
  const loadedGtTotal = 'loaded-gt-total-then-valid-progress';
  const loadedGtTotalReceipt = makeBaseReceipt(loadedGtTotal, {
    verificationKind: 'android-simulated-event',
    progress: {
      totalProgressCount: 4,
      uploadingCount: 2,
      uploadingLoadedSamples: 2,
      minLoaded: 20,
      maxLoaded: 21,
      phasesSeen: ['sending', 'uploading', 'receiving'],
      samples: [
        { atMs: 1, phase: 'sending', indeterminate: true },
        { atMs: 25, phase: 'uploading', loaded: 20, indeterminate: true },
        { atMs: 105, phase: 'uploading', loaded: 21, total: 30, fraction: 0.7, indeterminate: false },
        { atMs: 620, phase: 'receiving', indeterminate: true }
      ]
    }
  });
  const loadedGtTotalOk = verify(loadedGtTotal, loadedGtTotalReceipt, slowUpload());
  assert.equal(loadedGtTotalOk.passed, true);
  assert.equal(loadedGtTotalOk.verificationKind, 'android-simulated-event');
  assert.equal(loadedGtTotalOk.serverAPostCount, 1);
  assert.equal(loadedGtTotalOk.serverBReceivedBytes, 0);

  const waiting = {
    ...loadedGtTotalReceipt,
    progress: { ...loadedGtTotalReceipt.progress, phasesSeen: ['sending', 'waiting-response', 'receiving'] }
  };
  assert.throws(() => verify(loadedGtTotal, waiting, slowUpload()), /must never transition into waiting-response/);

  // Verifies explicit notVerifiedOnAndroidFullChain ledger, real coveredBy repo paths, and summary formatting.
  assert.deepEqual(
    NOT_VERIFIED_ON_ANDROID_FULL_CHAIN.map((item) => item.id),
    ['native-unknown-total-stream', 'https-linuxdo-include-cookie', 'native-blocked-proxy-port9']
  );
  for (const item of NOT_VERIFIED_ON_ANDROID_FULL_CHAIN) {
    for (const ref of item.coveredBy) {
      if (ref.includes('/')) {
        assert.equal(existsSync(path.join(REPO_ROOT, ref)), true, `Missing coveredBy path on disk: ${ref}`);
      } else {
        const [, caseId] = ref.split(':');
        assert.ok(
          UPLOAD_TRANSPORT_PROOF_CASES.includes(caseId),
          `Unknown coveredBy case reference in NOT_VERIFIED_ON_ANDROID_FULL_CHAIN: ${ref}`
        );
      }
    }
  }
  const formatted = formatUploadTransportProofSummary({
    buildId: BUILD_ID,
    summaries: [cancelBeforeSendOk, loadedGtTotalOk]
  });
  assert.match(formatted, /cancel-in-sending-before-send.*android-full-chain.*0 \| 0 \/ 0.*false/);
  assert.match(
    formatted,
    /loaded-gt-total-then-valid-progress.*android-simulated-event \(Android 模拟事件验证\).*1 \| 0 \/ 0.*true/
  );
  assert.match(formatted, new RegExp(BUILD_ID));
  assert.match(formatted, /native-unknown-total-stream/);
  assert.match(formatted, /https-linuxdo-include-cookie/);
  assert.match(formatted, /native-blocked-proxy-port9/);
});
