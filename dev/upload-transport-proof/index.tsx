import '@/platform/diagnostics/diagnosticBootstrap';
import { registerRootComponent } from 'expo';
import { File, FileMode, Paths } from 'expo-file-system';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Linking, ScrollView, Text, View } from 'react-native';
import { diagnosticBuildContext } from '@/platform/diagnostics/nativeDiagnosticJournal';
import {
  DEFAULT_UPLOAD_RESPONSE_TIMEOUT_MS,
  fetchWithTimeout,
  RequestCanceledError,
  RequestTimeoutError,
  withRequestBeforeSend,
  withUploadTransport,
  type Fetcher,
  type RequestDispatchState,
  type UploadProgressEvent,
  type UploadProgressPhase
} from '@/platform/network/request';
import { sendUploadViaXhr } from '@/platform/network/uploadTransport';
import { useNetworkProxyRuntime } from '@/platform/network/useNetworkProxyRuntime';
import { withLinuxDoPresence } from '@/sources/presenceTransport';
import { uploadProofCases } from './cases.mjs';

// Isolated Metro entry selected only by scripts/run-upload-transport-device-proof.mjs via
// device-proof-build.mjs temporary Gradle overlay. Production never imports this file.

const DEFAULT_PORT_A = 39082;
const DEFAULT_PORT_B = 39083;
const DEFAULT_LARGE_BYTES = 16 * 1024 * 1024;
const SMALL_BYTES = 256;
const MEDIUM_BYTES = 128 * 1024;
const UNKNOWN_TOTAL_BYTES = 512 * 1024;

type ProofCaseId = keyof typeof uploadProofCases;
const KNOWN_CASES = new Set<string>(Object.keys(uploadProofCases));

type ProgressSample = {
  atMs: number;
  phase: UploadProgressPhase;
  loaded?: number;
  total?: number;
  fraction?: number;
  indeterminate: boolean;
  progressRegressed?: boolean;
};

type ProgressTracker = {
  onProgress: (event: UploadProgressEvent) => void;
  markSettled: () => void;
  summary: () => {
    totalProgressCount: number;
    uploadingCount: number;
    uploadingLoadedSamples: number;
    maxLoaded: number;
    minLoaded: number | null;
    monotonic: boolean;
    maxUploadingGapMs: number;
    lastAdvanceAtMs: number | null;
    anyProgressRegressed: boolean;
    anyNaN: boolean;
    anyFractionOutOfRange: boolean;
    phasesSeen: UploadProgressPhase[];
    lateProgressCount: number;
    samples: ProgressSample[];
  };
};

function createProgressTracker(
  startedAt: number,
  onEvent?: (event: UploadProgressEvent, tracker: { uploadingCount: number }) => void
): ProgressTracker {
  let settled = false;
  let totalProgressCount = 0;
  let uploadingCount = 0;
  let uploadingLoadedSamples = 0;
  let maxLoaded = 0;
  let minLoaded: number | null = null;
  let previousLoaded = -1;
  let lastUploadingAtMs: number | null = null;
  let maxUploadingGapMs = 0;
  let lastAdvanceAtMs: number | null = null;
  let monotonic = true;
  let anyProgressRegressed = false;
  let anyNaN = false;
  let anyFractionOutOfRange = false;
  let lateProgressCount = 0;
  const phasesSeen: UploadProgressPhase[] = [];
  const headSamples: ProgressSample[] = [];
  const tailSamples: ProgressSample[] = [];

  return {
    onProgress(event) {
      const atMs = Math.round(performance.now() - startedAt);
      if (settled) {
        lateProgressCount += 1;
        return;
      }
      totalProgressCount += 1;
      if (phasesSeen[phasesSeen.length - 1] !== event.phase) {
        phasesSeen.push(event.phase);
      }
      if (event.progressRegressed) {
        anyProgressRegressed = true;
      }
      if (
        (event.loaded !== undefined && !Number.isFinite(event.loaded)) ||
        (event.total !== undefined && !Number.isFinite(event.total)) ||
        (event.fraction !== undefined && !Number.isFinite(event.fraction))
      ) {
        anyNaN = true;
      }
      if (event.fraction !== undefined && (event.fraction < 0 || event.fraction > 0.99)) {
        anyFractionOutOfRange = true;
      }
      if (event.phase === 'uploading') {
        uploadingCount += 1;
        if (lastUploadingAtMs !== null) {
          maxUploadingGapMs = Math.max(maxUploadingGapMs, atMs - lastUploadingAtMs);
        }
        lastUploadingAtMs = atMs;
        if (typeof event.loaded === 'number' && Number.isFinite(event.loaded)) {
          uploadingLoadedSamples += 1;
          if (minLoaded === null) minLoaded = event.loaded;
          if (event.loaded < previousLoaded) monotonic = false;
          previousLoaded = event.loaded;
          if (event.loaded > maxLoaded) {
            maxLoaded = event.loaded;
            lastAdvanceAtMs = atMs;
          }
        }
      }
      const sample: ProgressSample = {
        atMs,
        phase: event.phase,
        indeterminate: event.indeterminate,
        ...(event.loaded !== undefined ? { loaded: event.loaded } : {}),
        ...(event.total !== undefined ? { total: event.total } : {}),
        ...(event.fraction !== undefined ? { fraction: Number(event.fraction.toFixed(4)) } : {}),
        ...(event.progressRegressed ? { progressRegressed: true } : {})
      };
      if (headSamples.length < 40) {
        headSamples.push(sample);
      } else {
        tailSamples.push(sample);
        if (tailSamples.length > 40) tailSamples.shift();
      }
      onEvent?.(event, { uploadingCount });
    },
    markSettled() {
      settled = true;
    },
    summary() {
      return {
        totalProgressCount,
        uploadingCount,
        uploadingLoadedSamples,
        maxLoaded,
        minLoaded,
        monotonic,
        maxUploadingGapMs,
        lastAdvanceAtMs,
        anyProgressRegressed,
        anyNaN,
        anyFractionOutOfRange,
        phasesSeen,
        lateProgressCount,
        samples: [...headSamples, ...tailSamples]
      };
    }
  };
}

function ensureFixtureFile(filename: string, sizeBytes: number): File {
  const file = new File(Paths.cache, filename);
  if (file.exists && file.size === sizeBytes) {
    return file;
  }
  file.create({ overwrite: true });
  const handle = file.open(FileMode.Truncate);
  try {
    const chunkSize = Math.min(sizeBytes, 256 * 1024);
    const chunk = new Uint8Array(chunkSize);
    for (let index = 0; index < chunkSize; index += 1) {
      chunk[index] = (index * 31 + 17) & 0xff;
    }
    let remaining = sizeBytes;
    while (remaining > 0) {
      const slice = remaining >= chunkSize ? chunk : chunk.subarray(0, remaining);
      handle.writeBytesSync(slice);
      remaining -= slice.length;
    }
  } finally {
    handle.close();
  }
  return file;
}

function buildMultipartFormData(file: File, name: string): FormData {
  const body = new FormData();
  const uploadPart = {
    uri: file.uri,
    name,
    type: 'application/octet-stream'
  };
  body.append('file', uploadPart as unknown as Blob);
  return body;
}

function createUnknownTotalXhr(): XMLHttpRequest {
  const xhr = new XMLHttpRequest();
  const upload = xhr.upload;
  const originalAdd = upload.addEventListener.bind(upload);
  const originalRemove = upload.removeEventListener.bind(upload);
  const wrappedListeners = new Map<EventListenerOrEventListenerObject, EventListener>();
  upload.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) => {
    if (type === 'progress' && typeof listener === 'function') {
      const wrapped: EventListener = (event) => {
        const progress = event as ProgressEvent;
        listener({
          loaded: progress.loaded,
          total: 0,
          lengthComputable: true
        } as unknown as Event);
      };
      wrappedListeners.set(listener, wrapped);
      originalAdd(type, wrapped, options);
      return;
    }
    if (listener) {
      originalAdd(type, listener as EventListener, options);
    }
  }) as typeof upload.addEventListener;
  upload.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions
  ) => {
    const mapped = listener ? wrappedListeners.get(listener) : undefined;
    if (listener && mapped) wrappedListeners.delete(listener);
    if (mapped || listener) {
      originalRemove(type, mapped ?? (listener as EventListener), options);
    }
  }) as typeof upload.removeEventListener;
  return xhr;
}

type LoadedGtTotalInjectionPhase = 'waiting-first' | 'waiting-second' | 'done' | 'detached';

function createLoadedGtTotalXhr(): XMLHttpRequest {
  const xhr = new XMLHttpRequest();
  const upload = xhr.upload;
  const originalAdd = upload.addEventListener.bind(upload);
  const originalRemove = upload.removeEventListener.bind(upload);
  const wrappedListeners = new Map<
    EventListenerOrEventListenerObject,
    { wrapped: EventListener; detach: () => void }
  >();

  upload.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) => {
    if (type === 'progress' && typeof listener === 'function') {
      let phase: LoadedGtTotalInjectionPhase = 'waiting-first';
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

      const cancelFallbackTimer = () => {
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
      };

      const dispatchSyntheticProgress = (loaded: number, total: number) => {
        listener({
          loaded,
          total,
          lengthComputable: true
        } as unknown as Event);
      };

      const wrapped: EventListener = () => {
        if (phase === 'waiting-first') {
          phase = 'waiting-second';
          dispatchSyntheticProgress(20, 10);
          // Fallback if the 512 KiB multipart payload drains into the loopback socket buffer in one native event.
          fallbackTimer = setTimeout(() => {
            fallbackTimer = null;
            if (phase !== 'waiting-second' || xhr.readyState >= 2) return;
            phase = 'done';
            dispatchSyntheticProgress(21, 30);
          }, 80);
          return;
        }
        if (phase === 'waiting-second') {
          phase = 'done';
          cancelFallbackTimer();
          dispatchSyntheticProgress(21, 30);
        }
      };

      const detach = () => {
        phase = 'detached';
        cancelFallbackTimer();
      };

      wrappedListeners.set(listener, { wrapped, detach });
      originalAdd(type, wrapped, options);
      return;
    }
    if (listener) {
      originalAdd(type, listener as EventListener, options);
    }
  }) as typeof upload.addEventListener;

  upload.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ) => {
    const entry = listener ? wrappedListeners.get(listener) : undefined;
    if (listener && entry) {
      wrappedListeners.delete(listener);
      entry.detach();
    }
    if (entry || listener) {
      originalRemove(type, entry ? entry.wrapped : (listener as EventListener), options);
    }
  }) as typeof upload.removeEventListener;

  return xhr;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeReceipt(payload: Record<string, unknown>) {
  const file = new File(Paths.cache, 'upload-transport-proof.json');
  file.create({ overwrite: true });
  file.writeSync(JSON.stringify(payload));
}

function parseLaunchUrl(rawUrl: string | null | undefined) {
  if (!rawUrl) return null;
  const match = /^wzuploadproof:\/\/case\/([a-z0-9-]+)\/([a-f0-9]{32})\/(\d+)\/(\d+)(?:\/(\d+))?$/u.exec(rawUrl.trim());
  if (!match) return null;
  const [, caseId, token, rawPortA, rawPortB, rawLargeBytes] = match;
  if (!KNOWN_CASES.has(caseId)) return null;
  const portA = Number.parseInt(rawPortA, 10);
  const portB = Number.parseInt(rawPortB, 10);
  const largeBytes = rawLargeBytes ? Number.parseInt(rawLargeBytes, 10) : DEFAULT_LARGE_BYTES;
  return {
    caseId: caseId as ProofCaseId,
    token,
    portA: Number.isSafeInteger(portA) && portA > 0 ? portA : DEFAULT_PORT_A,
    portB: Number.isSafeInteger(portB) && portB > 0 ? portB : DEFAULT_PORT_B,
    largeBytes: Number.isSafeInteger(largeBytes) && largeBytes >= 65536 ? largeBytes : DEFAULT_LARGE_BYTES
  };
}

async function runProofCase({
  caseId,
  portA,
  largeBytes,
  networkProxyFetcher
}: {
  caseId: ProofCaseId;
  portA: number;
  largeBytes: number;
  networkProxyFetcher: Fetcher;
}) {
  // Avoid ADB's relay buffering the whole body in the stop-reading case.
  const host = caseId === 'stall-mid-upload' ? '10.0.2.2' : '127.0.0.1';
  const baseUrlA = `http://${host}:${portA}`;
  const dispatchState: RequestDispatchState = { mayHaveSent: false };
  const guardedFetcher = withRequestBeforeSend(networkProxyFetcher, () => undefined, dispatchState);
  const startedAt = performance.now();

  let settledCount = 0;
  let outcome: 'load' | 'error' = 'error';
  let status: number | null = null;
  let responseUrl: string | null = null;
  let responseHeaders: Record<string, string | null> = {};
  let bodyLength = 0;
  let bodyJson: unknown = null;
  let errorName: string | null = null;
  let errorMessage: string | null = null;
  let isRequestTimeoutError = false;
  let isRequestCanceledError = false;
  let isTypeError = false;
  let warmupStatus: number | null = null;
  let observedSendingBeforeCancel = false;
  let observedUploadingBeforeCancel = false;
  let cancelTriggeredAtMs: number | null = null;

  const abortController = new AbortController();
  const tracker = createProgressTracker(startedAt, (event, stats) => {
    if (caseId === 'cancel-in-sending-before-send' && !abortController.signal.aborted && event.phase === 'sending') {
      observedSendingBeforeCancel = true;
      cancelTriggeredAtMs = Math.round(performance.now() - startedAt);
      abortController.abort();
      return;
    }
    if (caseId === 'cancel-mid-upload' && !abortController.signal.aborted && event.phase === 'uploading') {
      if ((event.loaded ?? 0) > 0 && (stats.uploadingCount >= 2 || performance.now() - startedAt >= 250)) {
        observedUploadingBeforeCancel = true;
        cancelTriggeredAtMs = Math.round(performance.now() - startedAt);
        abortController.abort();
      }
    }
  });

  const recordSuccess = async (response: Response) => {
    settledCount += 1;
    tracker.markSettled();
    outcome = 'load';
    status = response.status;
    responseUrl = response.url;
    responseHeaders = {
      location: response.headers.get('location'),
      'retry-after': response.headers.get('retry-after'),
      'cf-mitigated': response.headers.get('cf-mitigated'),
      'content-type': response.headers.get('content-type')
    };
    const text = await response.text();
    bodyLength = text.length;
    try {
      bodyJson = text ? JSON.parse(text) : null;
    } catch {
      bodyJson = null;
    }
  };

  const recordFailure = (error: unknown) => {
    settledCount += 1;
    tracker.markSettled();
    outcome = 'error';
    isRequestTimeoutError = error instanceof RequestTimeoutError;
    isRequestCanceledError = error instanceof RequestCanceledError;
    isTypeError = error instanceof TypeError;
    if (error instanceof Error) {
      errorName = error.name;
      errorMessage = error.message;
    } else {
      errorName = typeof error;
      errorMessage = String(error);
    }
  };

  const smallFile = ensureFixtureFile('upload-proof-small.bin', SMALL_BYTES);
  const runStandardUpload = async ({
    path,
    file = smallFile,
    fileName,
    timeoutMs = 10_000,
    stallTimeoutMs = 5_000,
    responseTimeoutMs = 5_000,
    signal
  }: {
    path: string;
    file?: File;
    fileName: string;
    timeoutMs?: number;
    stallTimeoutMs?: number;
    responseTimeoutMs?: number;
    signal?: AbortSignal;
  }) => {
    const body = buildMultipartFormData(file, fileName);
    const taggedInit = withUploadTransport(
      {
        method: 'POST',
        credentials: 'omit',
        headers: { 'X-API-Key': 'synthetic-proof-key' },
        body
      },
      {
        onProgress: tracker.onProgress,
        stallTimeoutMs,
        responseTimeoutMs
      }
    );
    try {
      const response = await fetchWithTimeout(`${baseUrlA}${path}`, taggedInit, {
        fetcher: guardedFetcher,
        signal,
        timeoutMs
      });
      await recordSuccess(response);
    } catch (error) {
      recordFailure(error);
    }
  };

  switch (caseId) {
    case 'headers-200-then-drop-mid-body': {
      await runStandardUpload({
        path: '/headers-200-then-drop-mid-body?pauseMs=200',
        fileName: 'drop-mid-body.bin'
      });
      await delayMs(250);
      break;
    }
    case 'slow-upload-exceeds-fixed-timeout': {
      const largeFile = ensureFixtureFile('upload-proof-slow.bin', Math.min(largeBytes, 4 * 1024 * 1024));
      await runStandardUpload({
        path: '/slow-upload-exceeds-fixed-timeout?targetMs=5500&chunkBytes=32768&intervalMs=120',
        file: largeFile,
        fileName: 'slow-large.bin',
        timeoutMs: 3_000,
        stallTimeoutMs: 4_000,
        // Client-side completion can precede the relay draining its queued request bytes.
        responseTimeoutMs: DEFAULT_UPLOAD_RESPONSE_TIMEOUT_MS
      });
      break;
    }
    case 'hang-after-upload-write': {
      const mediumFile = ensureFixtureFile('upload-proof-medium.bin', MEDIUM_BYTES);
      await runStandardUpload({
        path: '/hang-after-upload-write',
        file: mediumFile,
        fileName: 'hang-after-write.bin',
        timeoutMs: 15_000,
        stallTimeoutMs: 10_000,
        responseTimeoutMs: 3_000
      });
      await delayMs(250);
      break;
    }
    case 'redirect-307':
    case 'redirect-308':
    case 'redirect-301':
    case 'redirect-302':
    case 'redirect-303': {
      await runStandardUpload({
        path: `/${caseId}`,
        fileName: `${caseId}.bin`
      });
      break;
    }
    case 'status-408-default': {
      await runStandardUpload({
        path: '/status-408',
        fileName: 'status-408.bin'
      });
      break;
    }
    case 'status-408-retry-after-0': {
      await runStandardUpload({
        path: '/status-408?retryAfter=0',
        fileName: 'status-408-zero.bin'
      });
      break;
    }
    case 'status-503-retry-after-0': {
      await runStandardUpload({
        path: '/status-503-retry-after-0',
        fileName: 'status-503-zero.bin'
      });
      break;
    }
    case 'drop-after-receive': {
      // Warm up keep-alive connection in the exact same OkHttp forumConnectionPool first.
      const warmup = await fetchWithTimeout(
        `${baseUrlA}/warmup`,
        { method: 'GET', credentials: 'omit' },
        { fetcher: networkProxyFetcher, timeoutMs: 5_000 }
      );
      warmupStatus = warmup.status;
      await warmup.text();
      await runStandardUpload({
        path: '/drop-after-receive',
        fileName: 'drop-after-receive.bin'
      });
      break;
    }
    case 'cancel-mid-upload': {
      const largeFile = ensureFixtureFile('upload-proof-large.bin', largeBytes);
      const fallbackAbortTimer = setTimeout(() => {
        if (!abortController.signal.aborted) {
          cancelTriggeredAtMs = Math.round(performance.now() - startedAt);
          abortController.abort();
        }
      }, 2_000);
      try {
        await runStandardUpload({
          path: '/cancel-mid-upload?targetMs=30000&chunkBytes=32768&intervalMs=120',
          file: largeFile,
          fileName: 'cancel-mid-upload.bin',
          timeoutMs: 15_000,
          stallTimeoutMs: 10_000,
          responseTimeoutMs: 10_000,
          signal: abortController.signal
        });
      } finally {
        clearTimeout(fallbackAbortTimer);
      }
      await delayMs(300);
      break;
    }
    case 'cancel-in-sending-before-send': {
      await runStandardUpload({
        path: '/small-fast-200?case=cancel-in-sending',
        fileName: 'cancel-in-sending.bin',
        signal: abortController.signal
      });
      // Wait briefly so any erroneous xhr.send() would reach Server A and fail the POST === 0 assertion.
      await delayMs(250);
      break;
    }
    case 'stall-mid-upload': {
      const largeFile = ensureFixtureFile('upload-proof-large.bin', largeBytes);
      await runStandardUpload({
        path: '/stall-mid-upload?initialBytes=16384',
        file: largeFile,
        fileName: 'stall-mid-upload.bin',
        timeoutMs: 15_000,
        stallTimeoutMs: 2_500,
        responseTimeoutMs: 10_000
      });
      await delayMs(250);
      break;
    }
    case 'small-fast-200': {
      await runStandardUpload({
        path: '/small-fast-200',
        fileName: 'small-fast.png'
      });
      break;
    }
    case 'unknown-total-indeterminate':
    case 'loaded-gt-total-then-valid-progress': {
      // Only the progress events are simulated. Both cases send the same fixture through RN and OkHttp.
      const unknownTotal = caseId === 'unknown-total-indeterminate';
      const file = ensureFixtureFile('upload-proof-unknown-total.bin', UNKNOWN_TOTAL_BYTES);
      const body = buildMultipartFormData(file, unknownTotal ? 'unknown-total.bin' : 'loaded-gt-total.bin');
      try {
        const response = await sendUploadViaXhr(
          `${baseUrlA}/slow-upload-exceeds-fixed-timeout?targetMs=600&chunkBytes=32768&intervalMs=80`,
          {
            method: 'POST',
            credentials: 'omit',
            headers: { 'X-API-Key': 'synthetic-proof-key' },
            body
          },
          {
            onProgress: tracker.onProgress,
            stallTimeoutMs: 5_000,
            responseTimeoutMs: 5_000
          },
          unknownTotal ? createUnknownTotalXhr : createLoadedGtTotalXhr,
          {
            onBeforeSend: () => {
              dispatchState.mayHaveSent = true;
            }
          }
        );
        await recordSuccess(response);
      } catch (error) {
        recordFailure(error);
      }
      break;
    }
    case 'cf-challenge-403': {
      await runStandardUpload({
        path: '/cf-challenge-403',
        fileName: 'cf-challenge.bin'
      });
      break;
    }
    case 'credentials-omit-no-cookie': {
      await runStandardUpload({
        path: '/small-fast-200?case=omit',
        fileName: 'omit-cookie.bin'
      });
      break;
    }
  }

  return {
    caseId,
    verificationKind: uploadProofCases[caseId],
    durationMs: Math.round(performance.now() - startedAt),
    settledCount,
    outcome,
    status,
    responseUrl,
    headers: responseHeaders,
    bodyLength,
    bodyJson,
    errorName,
    errorMessage,
    isRequestTimeoutError,
    isRequestCanceledError,
    isTypeError,
    mayHaveSent: dispatchState.mayHaveSent,
    warmupStatus,
    observedSendingBeforeCancel,
    observedUploadingBeforeCancel,
    cancelTriggeredAtMs,
    progress: tracker.summary()
  };
}

function UploadTransportProofApp() {
  const [statusText, setStatusText] = useState('Initializing network proxy runtime...');
  const [lastNotification, setLastNotification] = useState('');
  const notify = useCallback((message: string) => {
    setLastNotification(message);
  }, []);
  const networkRuntime = useNetworkProxyRuntime({
    notify,
    decorateTransport: withLinuxDoPresence
  });
  const startedTokenRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const ready =
      networkRuntime.applyStatus === 'disabled' ||
      networkRuntime.applyStatus === 'applied' ||
      networkRuntime.applyStatus === 'failed';
    if (!ready) return;
    const execute = async () => {
      const initialUrl = await Linking.getInitialURL();
      const parsed = parseLaunchUrl(initialUrl);
      if (!parsed || !mountedRef.current) {
        if (mountedRef.current) {
          setStatusText(`Ready (proxy=${networkRuntime.applyStatus}); waiting for wzuploadproof://`);
        }
        return;
      }
      if (startedTokenRef.current === parsed.token) return;
      startedTokenRef.current = parsed.token;
      setStatusText(`Running ${parsed.caseId}...`);

      try {
        if (networkRuntime.applyStatus === 'failed') {
          throw new Error(`Network proxy runtime failed to initialize: ${networkRuntime.applyError}`);
        }
        const result = await runProofCase({
          caseId: parsed.caseId,
          portA: parsed.portA,
          largeBytes: parsed.largeBytes,
          networkProxyFetcher: networkRuntime.networkProxyFetcher
        });
        if (!mountedRef.current) return;
        writeReceipt({
          ...diagnosticBuildContext(),
          token: parsed.token,
          checkpoint: 'completed',
          isDev: __DEV__,
          isHermes: 'HermesInternal' in globalThis,
          proxyApplyStatus: networkRuntime.applyStatus,
          ...result
        });
        setStatusText(`Completed ${parsed.caseId}: outcome=${result.outcome} status=${String(result.status)}`);
      } catch (error) {
        if (!mountedRef.current) return;
        writeReceipt({
          ...diagnosticBuildContext(),
          token: parsed.token,
          checkpoint: 'runner-error',
          isDev: __DEV__,
          isHermes: 'HermesInternal' in globalThis,
          proxyApplyStatus: networkRuntime.applyStatus,
          caseId: parsed.caseId,
          errorMessage: error instanceof Error ? error.message : String(error)
        });
        setStatusText(`Failed ${parsed.caseId}`);
      }
    };
    void execute();
  }, [networkRuntime.applyError, networkRuntime.applyStatus, networkRuntime.networkProxyFetcher]);

  return (
    <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 48, gap: 12 }}>
      <Text accessibilityRole="header">D1 Upload Transport Proof</Text>
      <Text testID="upload-proof-status">{statusText}</Text>
      {lastNotification ? <Text>{lastNotification}</Text> : null}
      <View />
    </ScrollView>
  );
}

registerRootComponent(UploadTransportProofApp);
