import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { uploadProofCases } from '../dev/upload-transport-proof/cases.mjs';
import { installDeviceApk, readInstalledDeviceApk, readIsolatedDeviceApk } from './device-apk-install.mjs';
import { buildDeviceProof } from './device-proof-build.mjs';
import { readProofAvd, selectConnectedProofDevice, sharedApi35Avd } from './isolated-proof-avd.mjs';
import { resolveNewScratchOutput } from './scratch-output.mjs';
import {
  DEFAULT_ORIGIN_PORT,
  DEFAULT_SINK_PORT,
  startUploadTransportProofServers
} from './upload-transport-proof-server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_NAME = 'com.wz.reader';
// Stop-reading cases need a body larger than the in-flight adb reverse buffers.
const DEFAULT_LARGE_BYTES = 16 * 1024 * 1024;
const PROOF_SCHEME = 'wzuploadproof';

export { uploadProofCases as UPLOAD_TRANSPORT_CASE_VERIFICATION_KIND };

export const UPLOAD_TRANSPORT_PROOF_CASES = Object.freeze(Object.keys(uploadProofCases));

export const NOT_VERIFIED_ON_ANDROID_FULL_CHAIN = Object.freeze([
  Object.freeze({
    id: 'native-unknown-total-stream',
    reason:
      'Android local file fixtures expose known Content-Length; unknown-total (total<=0) and loaded>total progress handling are verified via Android simulated upload.progress events (android-simulated-event) plus Vitest unit tests.',
    coveredBy: [
      'android-simulated-event:unknown-total-indeterminate',
      'android-simulated-event:loaded-gt-total-then-valid-progress',
      'src/platform/network/uploadTransport.test.ts'
    ]
  }),
  Object.freeze({
    id: 'https-linuxdo-include-cookie',
    reason:
      'Loopback proof servers run cleartext HTTP on 127.0.0.1 with zero live-site traffic; managed HTTPS Cookie attachment/isolation for https://linux.do under credentials include vs omit is proved in JVM NetworkProxyRuntimeTest.',
    coveredBy: ['modules/forum-platform/android/src/test/java/com/wz/reader/network/NetworkProxyRuntimeTest.kt']
  }),
  Object.freeze({
    id: 'native-blocked-proxy-port9',
    reason:
      'Isolated loopback proof runs without a foreground proxy; blocked proxy (127.0.0.1:9) fail-closed single-shot upload behavior is proved in JVM NetworkProxyRuntimeTest.',
    coveredBy: ['modules/forum-platform/android/src/test/java/com/wz/reader/network/NetworkProxyRuntimeTest.kt']
  })
]);

const REDIRECT_CASE_STATUS = new Map([
  ['redirect-307', 307],
  ['redirect-308', 308],
  ['redirect-301', 301],
  ['redirect-302', 302],
  ['redirect-303', 303]
]);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function verifyUploadTransportCase({
  caseId,
  receipt,
  metrics,
  expectedToken,
  expectedBuildId,
  portA,
  portB,
  largeBytes = DEFAULT_LARGE_BYTES
}) {
  const expectedVerificationKind = uploadProofCases[caseId];
  check(Boolean(expectedVerificationKind), `Unknown upload transport proof case: ${caseId}`);
  const expectedMayHaveSent = caseId !== 'cancel-in-sending-before-send';
  const expectedServerAPostCount = caseId === 'cancel-in-sending-before-send' ? 0 : 1;

  check(receipt && typeof receipt === 'object', `[${caseId}] missing client receipt`);
  check(receipt.token === expectedToken, `[${caseId}] receipt token mismatch`);
  check(receipt.caseId === caseId, `[${caseId}] receipt caseId mismatch: ${String(receipt.caseId)}`);
  check(
    receipt.verificationKind === expectedVerificationKind,
    `[${caseId}] expected verificationKind=${expectedVerificationKind}, got ${String(receipt.verificationKind)}`
  );
  check(
    receipt.checkpoint === 'completed',
    `[${caseId}] unexpected checkpoint=${String(receipt.checkpoint)} error=${String(receipt.errorMessage || '')}`
  );
  check(receipt.isHermes === true && receipt.isDev === false, `[${caseId}] proof did not run in Release Hermes`);
  check(/^[a-f0-9]{32}$/u.test(String(receipt.buildId || '')), `[${caseId}] invalid buildId`);
  check(!expectedBuildId || receipt.buildId === expectedBuildId, `[${caseId}] buildId mismatch`);
  check(receipt.settledCount === 1, `[${caseId}] expected single settlement (1), got ${String(receipt.settledCount)}`);
  check(
    receipt.mayHaveSent === expectedMayHaveSent,
    `[${caseId}] expected mayHaveSent === ${String(expectedMayHaveSent)}, got ${String(receipt.mayHaveSent)}`
  );
  check(receipt.progress?.anyNaN === false, `[${caseId}] observed NaN/non-finite upload progress`);
  check(receipt.progress?.anyFractionOutOfRange === false, `[${caseId}] observed out-of-range progress fraction`);

  check(
    metrics?.serverA?.postCount === expectedServerAPostCount,
    `[${caseId}] expected Server A total POST === ${expectedServerAPostCount}, got ${String(metrics?.serverA?.postCount)}`
  );
  check(
    metrics?.serverA?.totalXWzHeaders === 0,
    `[${caseId}] internal x-wz-* header leaked to wire: count=${String(metrics?.serverA?.totalXWzHeaders)}`
  );
  check(
    metrics?.serverB?.connectionCount === 0 &&
      metrics?.serverB?.requestCount === 0 &&
      metrics?.serverB?.receivedBytes === 0,
    `[${caseId}] cross-origin Server B received traffic: ${JSON.stringify(metrics?.serverB)}`
  );

  const baseUrlA = `http://127.0.0.1:${portA}`;
  const expectedSinkLocation = `http://127.0.0.1:${portB}/sink`;
  const postRecord = metrics.serverA.requests.find((item) => item.method === 'POST');
  if (expectedServerAPostCount > 0) {
    check(postRecord, `[${caseId}] missing POST record on Server A`);
  } else {
    check(
      metrics.serverA.requests.length === 0,
      `[${caseId}] expected zero Server A requests, got ${String(metrics.serverA.requests.length)}`
    );
  }

  switch (caseId) {
    case 'headers-200-then-drop-mid-body': {
      check(
        metrics.serverA.postCounts['/headers-200-then-drop-mid-body'] === 1,
        `[${caseId}] expected /headers-200-then-drop-mid-body POST === 1`
      );
      check(
        postRecord.statusSent === 200 && postRecord.drainComplete === true,
        `[${caseId}] Server A did not flush 200`
      );
      check(receipt.outcome === 'error' && receipt.isTypeError === true, `[${caseId}] expected TypeError settlement`);
      check(
        receipt.progress.phasesSeen.includes('receiving'),
        `[${caseId}] expected HEADERS_RECEIVED -> receiving phase before TCP drop`
      );
      check(receipt.progress.lateProgressCount === 0, `[${caseId}] unexpected late progress after settlement`);
      break;
    }
    case 'slow-upload-exceeds-fixed-timeout': {
      check(
        metrics.serverA.postCounts['/slow-upload-exceeds-fixed-timeout'] === 1,
        `[${caseId}] expected /slow-upload-exceeds-fixed-timeout POST === 1`
      );
      const slowBytes = Math.min(largeBytes, 4 * 1024 * 1024);
      check(
        postRecord.receivedBodyBytes >= slowBytes,
        `[${caseId}] expected receivedBodyBytes >= ${slowBytes}, got ${String(postRecord.receivedBodyBytes)}`
      );
      check(
        (postRecord.durationMs ?? 0) >= 5000 && receipt.durationMs >= 5000,
        `[${caseId}] slow upload did not exceed 5000ms (client=${receipt.durationMs}ms server=${postRecord.durationMs}ms)`
      );
      check(receipt.outcome === 'load' && receipt.status === 200, `[${caseId}] expected HTTP 200 load settlement`);
      check(
        receipt.responseUrl ===
          `${baseUrlA}/slow-upload-exceeds-fixed-timeout?targetMs=5500&chunkBytes=32768&intervalMs=120`,
        `[${caseId}] unexpected responseUrl=${String(receipt.responseUrl)}`
      );
      check(
        receipt.progress.uploadingCount >= 3 && receipt.progress.monotonic === true,
        `[${caseId}] expected >=3 monotonic uploading events, got count=${receipt.progress.uploadingCount} monotonic=${receipt.progress.monotonic}`
      );
      check(receipt.progress.anyProgressRegressed === false, `[${caseId}] unexpected upload progress regression`);
      check(
        receipt.progress.maxUploadingGapMs < 4000,
        `[${caseId}] max uploading gap ${receipt.progress.maxUploadingGapMs}ms reached stallTimeoutMs`
      );
      check(receipt.bodyJson?.ok === true, `[${caseId}] unexpected JSON body`);
      break;
    }
    case 'hang-after-upload-write': {
      check(
        metrics.serverA.postCounts['/hang-after-upload-write'] === 1,
        `[${caseId}] expected /hang-after-upload-write POST === 1`
      );
      check(postRecord.drainComplete === true, `[${caseId}] Server A did not finish draining upload body`);
      check(
        postRecord.disconnectedByClient === true,
        `[${caseId}] Server A did not observe client disconnect after responseTimeoutMs abort`
      );
      check(
        receipt.outcome === 'error' &&
          receipt.isRequestTimeoutError === true &&
          receipt.isRequestCanceledError === false &&
          receipt.errorName === 'RequestTimeoutError',
        `[${caseId}] expected RequestTimeoutError, got outcome=${receipt.outcome} error=${receipt.errorName}`
      );
      check(
        receipt.progress.phasesSeen.includes('waiting-response'),
        `[${caseId}] expected waiting-response phase before responseTimeoutMs`
      );
      check(
        receipt.durationMs >= 2500 && receipt.durationMs < 9000,
        `[${caseId}] unexpected hang timeout duration ${receipt.durationMs}ms`
      );
      check(receipt.progress.lateProgressCount === 0, `[${caseId}] unexpected late progress after timeout`);
      break;
    }
    case 'redirect-307':
    case 'redirect-308':
    case 'redirect-301':
    case 'redirect-302':
    case 'redirect-303': {
      const expectedStatus = REDIRECT_CASE_STATUS.get(caseId);
      check(metrics.serverA.postCounts[`/${caseId}`] === 1, `[${caseId}] expected /${caseId} POST === 1`);
      check(postRecord.hasApiKeyHeader === true, `[${caseId}] expected X-API-Key on origin request`);
      check(
        receipt.outcome === 'load' && receipt.status === expectedStatus,
        `[${caseId}] expected HTTP ${expectedStatus}, got outcome=${receipt.outcome} status=${receipt.status}`
      );
      check(
        receipt.headers?.location === expectedSinkLocation,
        `[${caseId}] expected restored Location=${expectedSinkLocation}, got ${String(receipt.headers?.location)}`
      );
      check(
        receipt.responseUrl === `${baseUrlA}/${caseId}`,
        `[${caseId}] expected responseUrl=${baseUrlA}/${caseId}, got ${String(receipt.responseUrl)}`
      );
      break;
    }
    case 'status-408-default': {
      check(metrics.serverA.postCounts['/status-408'] === 1, `[${caseId}] expected /status-408 POST === 1`);
      check(receipt.outcome === 'load' && receipt.status === 408, `[${caseId}] expected HTTP 408`);
      check(receipt.headers?.['retry-after'] === null, `[${caseId}] expected no Retry-After header`);
      check(receipt.responseUrl === `${baseUrlA}/status-408`, `[${caseId}] unexpected responseUrl`);
      break;
    }
    case 'status-408-retry-after-0': {
      check(metrics.serverA.postCounts['/status-408'] === 1, `[${caseId}] expected /status-408 POST === 1`);
      check(receipt.outcome === 'load' && receipt.status === 408, `[${caseId}] expected HTTP 408`);
      check(receipt.headers?.['retry-after'] === '0', `[${caseId}] expected Retry-After: 0 preserved`);
      check(receipt.responseUrl === `${baseUrlA}/status-408?retryAfter=0`, `[${caseId}] unexpected responseUrl`);
      break;
    }
    case 'status-503-retry-after-0': {
      check(
        metrics.serverA.postCounts['/status-503-retry-after-0'] === 1,
        `[${caseId}] expected /status-503-retry-after-0 POST === 1`
      );
      check(receipt.outcome === 'load' && receipt.status === 503, `[${caseId}] expected HTTP 503`);
      check(receipt.headers?.['retry-after'] === '0', `[${caseId}] expected Retry-After: 0 preserved`);
      check(receipt.responseUrl === `${baseUrlA}/status-503-retry-after-0`, `[${caseId}] unexpected responseUrl`);
      break;
    }
    case 'drop-after-receive': {
      check(receipt.warmupStatus === 200, `[${caseId}] expected keep-alive warmup 200`);
      check(
        metrics.serverA.requests.some((item) => item.method === 'GET' && item.path === '/warmup'),
        `[${caseId}] missing GET /warmup before POST /drop-after-receive`
      );
      check(
        metrics.serverA.postCounts['/drop-after-receive'] === 1,
        `[${caseId}] expected /drop-after-receive POST === 1`
      );
      check(postRecord.drainComplete === true, `[${caseId}] Server A did not finish receiving POST before drop`);
      check(receipt.outcome === 'error' && receipt.isTypeError === true, `[${caseId}] expected TypeError settlement`);
      break;
    }
    case 'cancel-mid-upload': {
      check(
        metrics.serverA.postCounts['/cancel-mid-upload'] === 1,
        `[${caseId}] expected /cancel-mid-upload POST === 1`
      );
      check(postRecord.disconnectedByClient === true, `[${caseId}] Server A did not observe client cancel disconnect`);
      check(
        receipt.outcome === 'error' &&
          receipt.isRequestCanceledError === true &&
          receipt.errorName === 'RequestCanceledError',
        `[${caseId}] expected RequestCanceledError, got outcome=${receipt.outcome} error=${receipt.errorName}`
      );
      check(receipt.observedUploadingBeforeCancel === true, `[${caseId}] did not observe uploading before cancel`);
      check(receipt.progress.lateProgressCount === 0, `[${caseId}] late progress leaked after cancel`);
      break;
    }
    case 'cancel-in-sending-before-send': {
      check(
        receipt.outcome === 'error' &&
          receipt.isRequestCanceledError === true &&
          receipt.errorName === 'RequestCanceledError',
        `[${caseId}] expected RequestCanceledError, got outcome=${receipt.outcome} error=${receipt.errorName}`
      );
      check(
        receipt.observedSendingBeforeCancel === true,
        `[${caseId}] did not observe sending phase before synchronous cancel`
      );
      check(
        receipt.progress.phasesSeen.length === 1 && receipt.progress.phasesSeen[0] === 'sending',
        `[${caseId}] expected phasesSeen=['sending'], got ${JSON.stringify(receipt.progress.phasesSeen)}`
      );
      check(
        receipt.progress.uploadingCount === 0,
        `[${caseId}] expected uploadingCount === 0, got ${String(receipt.progress.uploadingCount)}`
      );
      check(receipt.progress.lateProgressCount === 0, `[${caseId}] late progress leaked after pre-send cancel`);
      break;
    }
    case 'stall-mid-upload': {
      check(metrics.serverA.postCounts['/stall-mid-upload'] === 1, `[${caseId}] expected /stall-mid-upload POST === 1`);
      check(postRecord.drainComplete === false, `[${caseId}] upload drained completely instead of stalling mid-upload`);
      check(
        receipt.outcome === 'error' &&
          receipt.isRequestTimeoutError === true &&
          receipt.isRequestCanceledError === false &&
          receipt.errorName === 'RequestTimeoutError',
        `[${caseId}] expected RequestTimeoutError, got outcome=${receipt.outcome} error=${receipt.errorName}`
      );
      check(
        receipt.progress.phasesSeen.includes('uploading') && !receipt.progress.phasesSeen.includes('waiting-response'),
        `[${caseId}] expected stall while in uploading phase (phases=${JSON.stringify(receipt.progress.phasesSeen)})`
      );
      const lastAdvanceAt = receipt.progress.lastAdvanceAtMs;
      const idleMs = receipt.durationMs - lastAdvanceAt;
      check(
        Number.isFinite(lastAdvanceAt) && idleMs >= 2500 && idleMs < 5000,
        `[${caseId}] expected stall timeout after the last advancing sample, idle=${idleMs}ms`
      );
      check(receipt.progress.lateProgressCount === 0, `[${caseId}] late progress leaked after stall timeout`);
      break;
    }
    case 'small-fast-200': {
      check(metrics.serverA.postCounts['/small-fast-200'] === 1, `[${caseId}] expected /small-fast-200 POST === 1`);
      check(receipt.outcome === 'load' && receipt.status === 200, `[${caseId}] expected HTTP 200`);
      check(receipt.responseUrl === `${baseUrlA}/small-fast-200`, `[${caseId}] unexpected responseUrl`);
      check(
        receipt.progress.phasesSeen.includes('sending') && receipt.progress.phasesSeen.includes('receiving'),
        `[${caseId}] expected sending -> receiving -> load phases, got ${JSON.stringify(receipt.progress.phasesSeen)}`
      );
      break;
    }
    case 'unknown-total-indeterminate': {
      check(
        metrics.serverA.postCounts['/slow-upload-exceeds-fixed-timeout'] === 1,
        `[${caseId}] expected /slow-upload-exceeds-fixed-timeout POST === 1`
      );
      check(receipt.outcome === 'load' && receipt.status === 200, `[${caseId}] expected HTTP 200`);
      check(receipt.progress.uploadingCount >= 1, `[${caseId}] expected >= 1 indeterminate uploading event`);
      const uploadingSamples = receipt.progress.samples.filter((sample) => sample.phase === 'uploading');
      check(uploadingSamples.length >= 1, `[${caseId}] missing uploading samples`);
      for (const sample of uploadingSamples) {
        check(
          sample.indeterminate === true &&
            sample.total === undefined &&
            sample.fraction === undefined &&
            typeof sample.loaded === 'number' &&
            sample.loaded > 0,
          `[${caseId}] expected indeterminate uploading sample without total/fraction, got ${JSON.stringify(sample)}`
        );
      }
      break;
    }
    case 'loaded-gt-total-then-valid-progress': {
      check(
        metrics.serverA.postCounts['/slow-upload-exceeds-fixed-timeout'] === 1,
        `[${caseId}] expected /slow-upload-exceeds-fixed-timeout POST === 1`
      );
      check(receipt.outcome === 'load' && receipt.status === 200, `[${caseId}] expected HTTP 200`);
      check(
        !receipt.progress.phasesSeen.includes('waiting-response'),
        `[${caseId}] loaded>total must never transition into waiting-response (phases=${JSON.stringify(receipt.progress.phasesSeen)})`
      );
      check(
        receipt.progress.phasesSeen.includes('sending') &&
          receipt.progress.phasesSeen.includes('uploading') &&
          receipt.progress.phasesSeen.includes('receiving'),
        `[${caseId}] expected sending -> uploading -> receiving phases, got ${JSON.stringify(receipt.progress.phasesSeen)}`
      );
      const uploadingSamples = receipt.progress.samples.filter((sample) => sample.phase === 'uploading');
      check(
        uploadingSamples.length >= 2,
        `[${caseId}] expected >= 2 uploading samples, got ${uploadingSamples.length}`
      );
      const [firstSample, secondSample] = uploadingSamples;
      check(
        firstSample.phase === 'uploading' &&
          firstSample.loaded === 20 &&
          firstSample.total === undefined &&
          firstSample.fraction === undefined &&
          firstSample.indeterminate === true,
        `[${caseId}] expected first sample indeterminate uploading (loaded=20, no total/fraction), got ${JSON.stringify(firstSample)}`
      );
      check(
        secondSample.phase === 'uploading' &&
          secondSample.loaded === 21 &&
          secondSample.total === 30 &&
          typeof secondSample.fraction === 'number' &&
          Math.abs(secondSample.fraction - 21 / 30) < 1e-4 &&
          secondSample.indeterminate === false,
        `[${caseId}] expected second sample determinate uploading (loaded=21, total=30, fraction=21/30), got ${JSON.stringify(secondSample)}`
      );
      check(receipt.progress.lateProgressCount === 0, `[${caseId}] unexpected late progress after completion`);
      break;
    }
    case 'cf-challenge-403': {
      check(metrics.serverA.postCounts['/cf-challenge-403'] === 1, `[${caseId}] expected /cf-challenge-403 POST === 1`);
      check(receipt.outcome === 'load' && receipt.status === 403, `[${caseId}] expected HTTP 403`);
      check(receipt.headers?.['cf-mitigated'] === 'challenge', `[${caseId}] missing cf-mitigated: challenge`);
      check(receipt.headers?.['retry-after'] === '12', `[${caseId}] missing retry-after: 12`);
      check(
        String(receipt.headers?.['content-type'] || '')
          .toLowerCase()
          .startsWith('text/html'),
        `[${caseId}] expected text/html content-type, got ${String(receipt.headers?.['content-type'])}`
      );
      check(receipt.responseUrl === `${baseUrlA}/cf-challenge-403`, `[${caseId}] unexpected responseUrl`);
      break;
    }
    case 'credentials-omit-no-cookie': {
      check(metrics.serverA.postCounts['/small-fast-200'] === 1, `[${caseId}] expected /small-fast-200 POST === 1`);
      check(postRecord.hasCookieHeader === false, `[${caseId}] Cookie header leaked under credentials: 'omit'`);
      check(receipt.outcome === 'load' && receipt.status === 200, `[${caseId}] expected HTTP 200`);
      break;
    }
    default:
      throw new Error(`Unknown upload transport proof case: ${caseId}`);
  }

  return {
    caseId,
    verificationKind: expectedVerificationKind,
    buildId: receipt.buildId,
    passed: true,
    durationMs: receipt.durationMs,
    outcome: receipt.outcome,
    status: receipt.status,
    errorName: receipt.errorName,
    settledCount: receipt.settledCount,
    mayHaveSent: receipt.mayHaveSent,
    phasesSeen: receipt.progress.phasesSeen,
    uploadingCount: receipt.progress.uploadingCount,
    maxLoaded: receipt.progress.maxLoaded,
    serverAPostCount: metrics.serverA.postCount,
    serverAXWzHeaders: metrics.serverA.totalXWzHeaders,
    serverADisconnectedByClient: postRecord?.disconnectedByClient ?? false,
    serverAHasCookieHeader: postRecord?.hasCookieHeader ?? false,
    serverAReceivedBodyBytes: postRecord?.receivedBodyBytes ?? 0,
    serverBConnectionCount: metrics.serverB.connectionCount,
    serverBRequestCount: metrics.serverB.requestCount,
    serverBReceivedBytes: metrics.serverB.receivedBytes
  };
}

export function formatUploadTransportProofSummary({
  buildId,
  summaries,
  notVerifiedOnAndroidFullChain = NOT_VERIFIED_ON_ANDROID_FULL_CHAIN
}) {
  const fullChainCount = summaries.filter((item) => item.verificationKind === 'android-full-chain').length;
  const simulatedEventCount = summaries.filter((item) => item.verificationKind === 'android-simulated-event').length;
  const lines = [
    `Upload Transport Proof Summary (buildId=${String(buildId)}, total=${summaries.length}, android-full-chain=${fullChainCount}, android-simulated-event=${simulatedEventCount}):`,
    '| Case | verificationKind | Server A POST | Server B req/bytes | clientOutcome / status / error | mayHaveSent | buildId |',
    '| --- | --- | ---: | --- | --- | --- | --- |'
  ];
  for (const item of summaries) {
    const kindLabel =
      item.verificationKind === 'android-simulated-event'
        ? 'android-simulated-event (Android 模拟事件验证)'
        : item.verificationKind;
    lines.push(
      `| ${item.caseId} | ${kindLabel} | ${item.serverAPostCount} | ${item.serverBRequestCount} / ${item.serverBReceivedBytes} | ` +
        `${item.outcome} / ${String(item.status)} / ${String(item.errorName)} | ${String(item.mayHaveSent)} | ${item.buildId} |`
    );
  }
  lines.push('Not verified on Android full chain:');
  for (const item of notVerifiedOnAndroidFullChain) {
    lines.push(`- ${item.id}: ${item.reason} [coveredBy: ${item.coveredBy.join(', ')}]`);
  }
  return lines.join('\n');
}

export function selectUploadProofDevice(devicesOutput, readAvdName, requestedSerial) {
  return selectConnectedProofDevice(devicesOutput, readAvdName, sharedApi35Avd, requestedSerial);
}

async function runUploadTransportDeviceProof() {
  const { values } = parseArgs({
    options: {
      serial: { type: 'string' },
      output: { type: 'string' },
      build: { type: 'boolean' },
      apk: { type: 'string' },
      'port-a': { type: 'string' },
      'port-b': { type: 'string' },
      'large-bytes': { type: 'string' },
      cases: { type: 'string' }
    }
  });
  if (Boolean(values.build) === Boolean(values.apk)) {
    throw new Error('Pass exactly one of --build or --apk');
  }
  const portA = values['port-a'] ? Number.parseInt(values['port-a'], 10) : DEFAULT_ORIGIN_PORT;
  const portB = values['port-b'] ? Number.parseInt(values['port-b'], 10) : DEFAULT_SINK_PORT;
  const largeBytes = values['large-bytes'] ? Number.parseInt(values['large-bytes'], 10) : DEFAULT_LARGE_BYTES;
  if (!Number.isSafeInteger(portA) || portA <= 0 || !Number.isSafeInteger(portB) || portB <= 0) {
    throw new Error('--port-a and --port-b must be positive integers');
  }
  if (!Number.isSafeInteger(largeBytes) || largeBytes < 65536) {
    throw new Error('--large-bytes must be >= 65536');
  }

  const chosenCases = values.cases
    ? values.cases.split(',').map((name) => {
        const trimmed = name.trim();
        if (!UPLOAD_TRANSPORT_PROOF_CASES.includes(trimmed)) {
          throw new Error(`Unknown upload transport proof case: ${trimmed}`);
        }
        return trimmed;
      })
    : [...UPLOAD_TRANSPORT_PROOF_CASES];

  const scratchRoot = path.join(root, '.codex-tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const outputPath = resolveNewScratchOutput(
    scratchRoot,
    values.output || path.join(scratchRoot, `upload-transport-device-proof-${randomUUID()}.json`),
    'Use a new output path under .codex-tmp'
  );

  const execAdb = (args) =>
    execFileSync('adb', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
      windowsHide: true
    }).trim();

  const selected = selectUploadProofDevice(
    execAdb(['devices']),
    (deviceSerial) => readProofAvd((...args) => execAdb(['-s', deviceSerial, ...args])),
    values.serial || process.env.ANDROID_SERIAL
  );
  const adb = (...args) => execAdb(['-s', selected.serial, ...args]);

  const initialInstallation = readIsolatedDeviceApk(adb, PACKAGE_NAME);
  let apkPath = values.apk ? path.resolve(values.apk) : '';
  let expectedBuildId;
  if (values.build) {
    const built = buildDeviceProof(root, {
      name: 'upload-transport-proof',
      entryFile: 'dev/upload-transport-proof/index.tsx',
      scheme: PROOF_SCHEME,
      allowLoopbackCleartext: true
    });
    apkPath = built.apk;
    expectedBuildId = built.buildId;
    console.log(`Built upload transport proof APK: ${apkPath} (buildId=${expectedBuildId})`);
  }

  const installedIdentity = installDeviceApk({
    adb,
    pkg: PACKAGE_NAME,
    apk: apkPath,
    allowNew: true,
    expected: initialInstallation
  });

  const servers = await startUploadTransportProofServers({ portA, portB });
  const reversedPorts = [];
  const summaries = [];
  const detailedResults = [];
  const errors = [];

  try {
    adb('reverse', '--no-rebind', `tcp:${servers.portA}`, `tcp:${servers.portA}`);
    reversedPorts.push(servers.portA);
    adb('reverse', '--no-rebind', `tcp:${servers.portB}`, `tcp:${servers.portB}`);
    reversedPorts.push(servers.portB);

    const readReceipt = () => {
      try {
        return JSON.parse(adb('shell', 'run-as', PACKAGE_NAME, 'cat', 'cache/upload-transport-proof.json'));
      } catch {
        return null;
      }
    };

    for (const caseId of chosenCases) {
      adb('shell', 'am', 'force-stop', PACKAGE_NAME);
      servers.reset();
      const token = randomUUID().replaceAll('-', '');
      const deepLink = `${PROOF_SCHEME}://case/${caseId}/${token}/${servers.portA}/${servers.portB}/${largeBytes}`;
      adb(
        'shell',
        'am',
        'start',
        '-W',
        '-n',
        `${PACKAGE_NAME}/.MainActivity`,
        '-a',
        'android.intent.action.VIEW',
        '-d',
        deepLink
      );

      // ADB may still buffer writes after the server stops consuming the multipart body.
      const deadline = Date.now() + (caseId === 'stall-mid-upload' ? 150000 : 45000);
      let receipt = null;
      while (Date.now() < deadline) {
        const candidate = readReceipt();
        if (candidate?.token === token) {
          receipt = candidate;
          break;
        }
        await delay(150);
      }
      if (!receipt) {
        throw new Error(`[${caseId}] timed out waiting for upload transport proof receipt`);
      }

      if (caseId === 'hang-after-upload-write' || caseId === 'cancel-mid-upload') {
        const disconnectDeadline = Date.now() + 2000;
        while (Date.now() < disconnectDeadline && servers.getMetrics().serverA.disconnectCount < 1) {
          await delay(50);
        }
      }

      const metrics = servers.getMetrics();
      const summary = verifyUploadTransportCase({
        caseId,
        receipt,
        metrics,
        expectedToken: token,
        expectedBuildId,
        portA: servers.portA,
        portB: servers.portB,
        largeBytes
      });
      expectedBuildId = receipt.buildId;
      summaries.push(summary);
      detailedResults.push({ summary, receipt, metrics });
      console.log(
        `PASS ${caseId} [${summary.verificationKind}]: buildId=${summary.buildId} ` +
          `client=${summary.outcome}/${String(summary.status)}/${String(summary.errorName)} ` +
          `mayHaveSent=${String(summary.mayHaveSent)} duration=${summary.durationMs}ms ` +
          `serverA.POST=${summary.serverAPostCount} serverA.xWz=${summary.serverAXWzHeaders} ` +
          `serverB.req=${summary.serverBRequestCount} serverB.bytes=${summary.serverBReceivedBytes}`
      );
    }

    adb('shell', 'am', 'force-stop', PACKAGE_NAME);
    const finalIdentity = readInstalledDeviceApk(adb, PACKAGE_NAME, '后');
    if (
      finalIdentity.uid !== installedIdentity.uid ||
      finalIdentity.firstInstallTime !== installedIdentity.firstInstallTime ||
      finalIdentity.apkSha256 !== installedIdentity.apkSha256
    ) {
      throw new Error('Isolated proof device installation identity changed during execution');
    }

    const counts = {
      total: summaries.length,
      androidFullChain: summaries.filter((item) => item.verificationKind === 'android-full-chain').length,
      androidSimulatedEvent: summaries.filter((item) => item.verificationKind === 'android-simulated-event').length
    };
    mkdirSync(path.dirname(outputPath), { recursive: true });
    writeFileSync(
      outputPath,
      `${JSON.stringify(
        {
          passed: true,
          serial: selected.serial,
          avd: selected.avd,
          portA: servers.portA,
          portB: servers.portB,
          largeBytes,
          buildId: expectedBuildId,
          counts,
          installation: {
            uid: finalIdentity.uid,
            firstInstallTime: finalIdentity.firstInstallTime,
            apkSha256: finalIdentity.apkSha256
          },
          notVerifiedOnAndroidFullChain: NOT_VERIFIED_ON_ANDROID_FULL_CHAIN,
          summaries,
          detailedResults
        },
        null,
        2
      )}\n`
    );
    console.log(
      formatUploadTransportProofSummary({
        buildId: expectedBuildId,
        summaries,
        notVerifiedOnAndroidFullChain: NOT_VERIFIED_ON_ANDROID_FULL_CHAIN
      })
    );
    console.log(
      `ALL ${summaries.length}/${chosenCases.length} upload transport Android E2E cases PASSED -> ${outputPath}`
    );
  } catch (error) {
    errors.push(error);
  } finally {
    try {
      adb('shell', 'am', 'force-stop', PACKAGE_NAME);
    } catch (error) {
      errors.push(error);
    }
    for (const port of reversedPorts) {
      try {
        adb('reverse', '--remove', `tcp:${port}`);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await servers.close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, 'Upload transport proof or cleanup failed', { cause: errors[0] });
}

if (import.meta.main) {
  runUploadTransportDeviceProof().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
