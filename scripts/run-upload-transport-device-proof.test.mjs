import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatUploadTransportProofSummary,
  NOT_VERIFIED_ON_ANDROID_FULL_CHAIN,
  selectUploadProofDevice,
  UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND,
  UPLOAD_TRANSPORT_PROOF_CASES,
  verifyUploadTransportCase
} from './run-upload-transport-device-proof.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TOKEN = '0123456789abcdef0123456789abcdef';
const BUILD_ID = 'fedcba9876543210fedcba9876543210';
const PORT_A = 39082;
const PORT_B = 39083;

function makeBaseReceipt(caseId, overrides = {}) {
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
      samples: []
    },
    ...overrides
  };
}

function makeEmptyMetrics(serverBOverrides = {}) {
  return {
    serverA: {
      port: PORT_A,
      postCount: 0,
      postCounts: {},
      totalXWzHeaders: 0,
      disconnectCount: 0,
      requests: []
    },
    serverB: {
      port: PORT_B,
      connectionCount: 0,
      requestCount: 0,
      receivedBytes: 0,
      connections: [],
      ...serverBOverrides
    }
  };
}

function makeMetrics(pathname, requestOverrides = {}, serverBOverrides = {}) {
  return {
    serverA: {
      port: PORT_A,
      postCount: 1,
      postCounts: { [pathname]: 1 },
      totalXWzHeaders: 0,
      disconnectCount: requestOverrides.disconnectedByClient ? 1 : 0,
      requests: [
        {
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
        }
      ]
    },
    serverB: {
      port: PORT_B,
      connectionCount: 0,
      requestCount: 0,
      receivedBytes: 0,
      connections: [],
      ...serverBOverrides
    }
  };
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
  const redirectOk = verifyUploadTransportCase({
    caseId: 'redirect-307',
    receipt: makeBaseReceipt('redirect-307', {
      status: 307,
      headers: {
        location: `http://127.0.0.1:${PORT_B}/sink`,
        'retry-after': null,
        'cf-mitigated': null,
        'content-type': 'application/json'
      }
    }),
    metrics: makeMetrics('/redirect-307', { statusSent: 307 }),
    expectedToken: TOKEN,
    expectedBuildId: BUILD_ID,
    portA: PORT_A,
    portB: PORT_B
  });
  assert.equal(redirectOk.passed, true);
  assert.equal(redirectOk.serverBReceivedBytes, 0);

  // Rejects non-zero Server B bytes.
  assert.throws(
    () =>
      verifyUploadTransportCase({
        caseId: 'redirect-307',
        receipt: makeBaseReceipt('redirect-307', {
          status: 307,
          headers: { location: `http://127.0.0.1:${PORT_B}/sink` }
        }),
        metrics: makeMetrics(
          '/redirect-307',
          { statusSent: 307 },
          { connectionCount: 1, requestCount: 1, receivedBytes: 42 }
        ),
        expectedToken: TOKEN,
        expectedBuildId: BUILD_ID,
        portA: PORT_A,
        portB: PORT_B
      }),
    /cross-origin Server B received traffic/
  );

  // Rejects x-wz-* header leak.
  const leaked = makeMetrics('/small-fast-200');
  leaked.serverA.totalXWzHeaders = 1;
  assert.throws(
    () =>
      verifyUploadTransportCase({
        caseId: 'small-fast-200',
        receipt: makeBaseReceipt('small-fast-200'),
        metrics: leaked,
        expectedToken: TOKEN,
        expectedBuildId: BUILD_ID,
        portA: PORT_A,
        portB: PORT_B
      }),
    /internal x-wz-\* header leaked/
  );

  // Rejects Case (a) resolving 200 instead of erroring on mid-body drop.
  assert.throws(
    () =>
      verifyUploadTransportCase({
        caseId: 'headers-200-then-drop-mid-body',
        receipt: makeBaseReceipt('headers-200-then-drop-mid-body', { outcome: 'load', status: 200 }),
        metrics: makeMetrics('/headers-200-then-drop-mid-body', { statusSent: 200 }),
        expectedToken: TOKEN,
        expectedBuildId: BUILD_ID,
        portA: PORT_A,
        portB: PORT_B
      }),
    /expected TypeError settlement/
  );

  // Rejects Case (c) settling as RequestCanceledError instead of RequestTimeoutError.
  assert.throws(
    () =>
      verifyUploadTransportCase({
        caseId: 'hang-after-upload-write',
        receipt: makeBaseReceipt('hang-after-upload-write', {
          outcome: 'error',
          status: null,
          errorName: 'RequestCanceledError',
          isRequestCanceledError: true,
          isRequestTimeoutError: false,
          durationMs: 3100,
          progress: {
            ...makeBaseReceipt('hang-after-upload-write').progress,
            phasesSeen: ['sending', 'uploading', 'waiting-response']
          }
        }),
        metrics: makeMetrics('/hang-after-upload-write', { disconnectedByClient: true, statusSent: null }),
        expectedToken: TOKEN,
        expectedBuildId: BUILD_ID,
        portA: PORT_A,
        portB: PORT_B
      }),
    /expected RequestTimeoutError/
  );
});

test('explicitly distinguishes android-full-chain vs android-simulated-event and validates D1 regression cases', () => {
  assert.equal(UPLOAD_TRANSPORT_PROOF_CASES.length, 20);
  assert.equal(UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND['unknown-total-indeterminate'], 'android-simulated-event');
  assert.equal(
    UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND['loaded-gt-total-then-valid-progress'],
    'android-simulated-event'
  );
  assert.equal(UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND['cancel-in-sending-before-send'], 'android-full-chain');

  // Rejects mislabeled simulated-event case claiming android-full-chain.
  assert.throws(
    () =>
      verifyUploadTransportCase({
        caseId: 'unknown-total-indeterminate',
        receipt: makeBaseReceipt('unknown-total-indeterminate', {
          verificationKind: 'android-full-chain',
          progress: {
            ...makeBaseReceipt('unknown-total-indeterminate').progress,
            uploadingCount: 1,
            phasesSeen: ['sending', 'uploading', 'receiving'],
            samples: [{ atMs: 20, phase: 'uploading', loaded: 1024, indeterminate: true }]
          }
        }),
        metrics: makeMetrics('/slow-upload-exceeds-fixed-timeout'),
        expectedToken: TOKEN,
        expectedBuildId: BUILD_ID,
        portA: PORT_A,
        portB: PORT_B
      }),
    /expected verificationKind=android-simulated-event/
  );

  // cancel-in-sending-before-send passes with mayHaveSent=false, Server A POST=0, Server B=0/0/0.
  const cancelBeforeSendReceipt = makeBaseReceipt('cancel-in-sending-before-send', {
    outcome: 'error',
    status: null,
    errorName: 'RequestCanceledError',
    isRequestCanceledError: true,
    mayHaveSent: false,
    observedSendingBeforeCancel: true,
    progress: {
      ...makeBaseReceipt('cancel-in-sending-before-send').progress,
      totalProgressCount: 1,
      uploadingCount: 0,
      phasesSeen: ['sending'],
      lateProgressCount: 0,
      samples: [{ atMs: 1, phase: 'sending', indeterminate: true }]
    }
  });
  const cancelBeforeSendOk = verifyUploadTransportCase({
    caseId: 'cancel-in-sending-before-send',
    receipt: cancelBeforeSendReceipt,
    metrics: makeEmptyMetrics(),
    expectedToken: TOKEN,
    expectedBuildId: BUILD_ID,
    portA: PORT_A,
    portB: PORT_B
  });
  assert.equal(cancelBeforeSendOk.passed, true);
  assert.equal(cancelBeforeSendOk.verificationKind, 'android-full-chain');
  assert.equal(cancelBeforeSendOk.mayHaveSent, false);
  assert.equal(cancelBeforeSendOk.serverAPostCount, 0);
  assert.equal(cancelBeforeSendOk.serverBRequestCount, 0);
  assert.equal(cancelBeforeSendOk.serverBReceivedBytes, 0);
  assert.equal(cancelBeforeSendOk.buildId, BUILD_ID);

  // Rejects cancel-in-sending-before-send if mayHaveSent falsely became true.
  assert.throws(
    () =>
      verifyUploadTransportCase({
        caseId: 'cancel-in-sending-before-send',
        receipt: { ...cancelBeforeSendReceipt, mayHaveSent: true },
        metrics: makeEmptyMetrics(),
        expectedToken: TOKEN,
        expectedBuildId: BUILD_ID,
        portA: PORT_A,
        portB: PORT_B
      }),
    /expected mayHaveSent === false/
  );

  // Rejects cancel-in-sending-before-send if Server A received a POST.
  assert.throws(
    () =>
      verifyUploadTransportCase({
        caseId: 'cancel-in-sending-before-send',
        receipt: cancelBeforeSendReceipt,
        metrics: makeMetrics('/small-fast-200'),
        expectedToken: TOKEN,
        expectedBuildId: BUILD_ID,
        portA: PORT_A,
        portB: PORT_B
      }),
    /expected Server A total POST === 0/
  );

  // loaded-gt-total-then-valid-progress passes with (20, 10) -> indeterminate uploading, (21, 30) -> fraction=0.7.
  const loadedGtTotalReceipt = makeBaseReceipt('loaded-gt-total-then-valid-progress', {
    verificationKind: 'android-simulated-event',
    progress: {
      ...makeBaseReceipt('loaded-gt-total-then-valid-progress').progress,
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
  const loadedGtTotalOk = verifyUploadTransportCase({
    caseId: 'loaded-gt-total-then-valid-progress',
    receipt: loadedGtTotalReceipt,
    metrics: makeMetrics('/slow-upload-exceeds-fixed-timeout'),
    expectedToken: TOKEN,
    expectedBuildId: BUILD_ID,
    portA: PORT_A,
    portB: PORT_B
  });
  assert.equal(loadedGtTotalOk.passed, true);
  assert.equal(loadedGtTotalOk.verificationKind, 'android-simulated-event');
  assert.equal(loadedGtTotalOk.serverAPostCount, 1);
  assert.equal(loadedGtTotalOk.serverBReceivedBytes, 0);

  // Rejects loaded-gt-total-then-valid-progress if waiting-response was entered.
  assert.throws(
    () =>
      verifyUploadTransportCase({
        caseId: 'loaded-gt-total-then-valid-progress',
        receipt: {
          ...loadedGtTotalReceipt,
          progress: {
            ...loadedGtTotalReceipt.progress,
            phasesSeen: ['sending', 'waiting-response', 'receiving']
          }
        },
        metrics: makeMetrics('/slow-upload-exceeds-fixed-timeout'),
        expectedToken: TOKEN,
        expectedBuildId: BUILD_ID,
        portA: PORT_A,
        portB: PORT_B
      }),
    /must never transition into waiting-response/
  );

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
