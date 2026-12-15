import { File, type FileHandle, Paths } from 'expo-file-system';
import { androidShareDidNotStart } from '@/platform/android/shareChooserError';
import { createDiagnosticExport } from './diagnosticExportFiles';
import type { DiagnosticEvent } from './diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace, setDiagnosticWriter } from './diagnostics';
import {
  normalizeNativeReadNetworkDiagnosticEvents,
  readNativeReadNetworkDiagnosticLines
} from './nativeReadNetworkDiagnostics';
import { diagnosticBuildContext, nativeDiagnosticJournal, readDiagnosticJournal } from './nativeDiagnosticJournal';
import { installDiagnosticExceptionHandlers } from './diagnosticRuntime';

const MAX_LOG_BYTES = 1024 * 1024;
const CURRENT_LOG_NAME = 'forum-reader-diagnostic-current.jsonl';
const PREVIOUS_LOG_NAME = 'forum-reader-diagnostic-previous.jsonl';
const encoder = new TextEncoder();
const MAX_PENDING_BYTES = 128 * 1024;

type DiagnosticSessionStatus =
  | 'anonymous'
  | 'verified'
  | 'logged-in'
  | 'verification-required'
  | 'verifying'
  | 'authorizing'
  | 'expired'
  | 'unknown';

export type DiagnosticExportMetadata = {
  androidApiLevel?: number;
  appVersion: string;
  currentScreen?: 'feed' | 'search' | 'library' | 'more' | 'notifications' | 'topic' | 'user';
  deviceModel?: string;
  expoVersion?: string;
  fontScale?: number;
  linuxDoSession?: DiagnosticSessionStatus;
  nodeSeekSession?: DiagnosticSessionStatus;
  proxyEnabled?: boolean;
  reactNativeVersion?: string;
  screenHeight?: number;
  screenWidth?: number;
  theme?: 'light' | 'dark';
  versionCode: number;
  yaohuoSession?: DiagnosticSessionStatus;
};

let writerInstalled = false;
type NativeDiagnosticBatch = { readonly lines: string; readonly byteLength: number; watchdog: 'armed' | 'expired' };
type DiagnosticFlushState = {
  pending: { phase: 'empty' } | { phase: 'waiting' | 'scheduled'; lines: string[]; byteLength: number };
  native: { phase: 'idle' } | { phase: 'occupied'; batch: NativeDiagnosticBatch };
  tail: Promise<void>;
  queuedNativeBytes: number;
};
const diagnosticFlush: DiagnosticFlushState = {
  pending: { phase: 'empty' },
  native: { phase: 'idle' },
  tail: Promise.resolve(),
  queuedNativeBytes: 0
};
let droppedCount = 0;
let writeFailureCount = 0;
let rotationCount = 0;
let activeLogHandle: { handle: FileHandle; uri: string } | null = null;

function logFile(name: string) {
  return new File(Paths.cache, name);
}

function closeActiveLogHandle() {
  const active = activeLogHandle;
  activeLogHandle = null;
  if (!active) {
    return;
  }
  try {
    active.handle.close();
  } catch {
    // Closing diagnostics must never change app behavior.
  }
}

function rotateIfNeeded(incomingBytes: number) {
  const current = logFile(CURRENT_LOG_NAME);
  if (!current.exists || current.size + incomingBytes <= MAX_LOG_BYTES) {
    return current;
  }
  closeActiveLogHandle();
  const previous = logFile(PREVIOUS_LOG_NAME);
  if (previous.exists) {
    previous.delete();
  }
  current.moveSync(previous);
  rotationCount += 1;
  return logFile(CURRENT_LOG_NAME);
}

function writeDiagnosticLogBytes(bytes: Uint8Array) {
  const current = rotateIfNeeded(bytes.byteLength);
  if (!current.exists) {
    closeActiveLogHandle();
    current.create();
  }
  if (!activeLogHandle || activeLogHandle.uri !== current.uri) {
    closeActiveLogHandle();
    const handle = current.open();
    activeLogHandle = { handle, uri: current.uri };
    handle.offset = current.size;
  }
  activeLogHandle.handle.writeBytesSync(bytes);
}

function joinedBytes(chunks: Uint8Array[], byteLength: number) {
  const joined = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

function utf8ByteLength(text: string) {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function bufferedDiagnosticLines() {
  const pending = diagnosticFlush.pending;
  return (
    (diagnosticFlush.native.phase === 'occupied' ? diagnosticFlush.native.batch.lines : '') +
    (pending.phase === 'empty' ? '' : pending.lines.join(''))
  );
}

class DiagnosticDeadlineError extends Error {
  constructor() {
    super('diagnostic preparation timeout');
  }
}

async function beforeDiagnosticDeadline<T>(read: () => Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new DiagnosticDeadlineError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DiagnosticDeadlineError()), remaining);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function flushPendingDiagnosticLines() {
  if (diagnosticFlush.pending.phase === 'scheduled') diagnosticFlush.pending.phase = 'waiting';
  if (diagnosticFlush.native.phase === 'occupied' || diagnosticFlush.pending.phase === 'empty') return;
  const { lines: pending, byteLength } = diagnosticFlush.pending;
  diagnosticFlush.pending = { phase: 'empty' };
  const native = nativeDiagnosticJournal();
  if (native?.appendBatch) {
    const lines = pending.join('');
    const batch: NativeDiagnosticBatch = { lines, byteLength, watchdog: 'armed' };
    diagnosticFlush.queuedNativeBytes += byteLength;
    diagnosticFlush.native = { phase: 'occupied', batch };
    const timeout = setTimeout(() => {
      batch.watchdog = 'expired';
      writeFailureCount += 1;
    }, 5_000);
    // A watchdog cannot cancel the bridge call; only its real settlement releases this slot.
    diagnosticFlush.tail = Promise.resolve()
      .then(() => native.appendBatch!(lines))
      .catch(() => {
        if (batch.watchdog === 'armed') writeFailureCount += 1;
        droppedCount += pending.length;
      })
      .finally(() => {
        clearTimeout(timeout);
        diagnosticFlush.queuedNativeBytes -= batch.byteLength;
        diagnosticFlush.native = { phase: 'idle' };
        if (diagnosticFlush.pending.phase !== 'empty') flushPendingDiagnosticLines();
      });
    return;
  }
  try {
    let batch: Uint8Array[] = [];
    let batchBytes = 0;
    const writeBatch = () => {
      if (!batchBytes) {
        return;
      }
      writeDiagnosticLogBytes(joinedBytes(batch, batchBytes));
      batch = [];
      batchBytes = 0;
    };
    for (const line of pending) {
      const bytes = encoder.encode(line);
      if (bytes.byteLength > MAX_LOG_BYTES) {
        continue;
      }
      if (batchBytes + bytes.byteLength > MAX_LOG_BYTES) {
        writeBatch();
      }
      batch.push(bytes);
      batchBytes += bytes.byteLength;
    }
    writeBatch();
  } catch {
    writeFailureCount += 1;
    droppedCount += pending.length;
    closeActiveLogHandle();
    // A failed batch is dropped so logging cannot create retry pressure on the app.
  }
}

function scheduleDiagnosticFlush() {
  if (diagnosticFlush.pending.phase !== 'waiting') {
    return;
  }
  diagnosticFlush.pending.phase = 'scheduled';
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(flushPendingDiagnosticLines);
  } else {
    setTimeout(flushPendingDiagnosticLines, 0);
  }
}

export function appendDiagnosticEvent(event: DiagnosticEvent) {
  let contextual = event;
  try {
    contextual = { ...event, ...diagnosticBuildContext() };
  } catch {
    /* Device metadata is optional during bridge shutdown. */
  }
  const line = `${JSON.stringify(contextual)}\n`;
  if (event.isFatal === true) {
    try {
      const lastStages = bufferedDiagnosticLines();
      if (nativeDiagnosticJournal()?.persistCrashSync?.(lastStages + line) === false) writeFailureCount += 1;
    } catch {
      writeFailureCount += 1;
    }
  }
  enqueueDiagnosticLine(line);
}

function enqueueDiagnosticLine(line: string) {
  try {
    const lineBytes = utf8ByteLength(line);
    // Keep the JS->Native queue bounded even while native storage is unavailable.
    const limit = nativeDiagnosticJournal()?.appendBatch ? MAX_PENDING_BYTES : 3 * MAX_LOG_BYTES;
    const pending = diagnosticFlush.pending;
    if (lineBytes + (pending.phase === 'empty' ? 0 : pending.byteLength) + diagnosticFlush.queuedNativeBytes > limit) {
      droppedCount += 1;
      return;
    }
    if (pending.phase === 'empty') {
      diagnosticFlush.pending = { phase: 'waiting', lines: [line], byteLength: lineBytes };
    } else {
      pending.lines.push(line);
      pending.byteLength += lineBytes;
    }
    scheduleDiagnosticFlush();
  } catch {
    // Diagnostic persistence must never change app behavior.
  }
}

function safeLabel(value: string | undefined, fallback = 'unknown') {
  const raw = String(value || '').trim();
  if (/[\\/?=&:#]|cookie|token|password|secret|authorization|session|csrf|sid/i.test(raw)) {
    return fallback;
  }
  const clean = raw
    .replace(/[^A-Za-z0-9 ._()+-]/g, '')
    .trim()
    .slice(0, 80);
  return clean || fallback;
}

function safeInteger(value: number | undefined, maximum: number) {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Math.min(Number(value), maximum) : 0;
}

function safeDimension(value: number | undefined) {
  return Number.isFinite(value) && Number(value) > 0 ? Math.min(Math.round(Number(value)), 100_000) : 0;
}

function safeFontScale(value: number | undefined) {
  return Number.isFinite(value) && Number(value) >= 0.5 && Number(value) <= 3 ? Number(value) : 1;
}

function safeSessionStatus(value: DiagnosticSessionStatus | undefined): DiagnosticSessionStatus {
  return value === 'anonymous' ||
    value === 'verified' ||
    value === 'logged-in' ||
    value === 'verification-required' ||
    value === 'verifying' ||
    value === 'authorizing' ||
    value === 'expired'
    ? value
    : 'unknown';
}

function safeScreen(value: DiagnosticExportMetadata['currentScreen']) {
  return value === 'feed' ||
    value === 'search' ||
    value === 'library' ||
    value === 'more' ||
    value === 'notifications' ||
    value === 'topic' ||
    value === 'user'
    ? value
    : 'unknown';
}

function metadataLine(metadata: DiagnosticExportMetadata) {
  const { buildId, processSessionId } = diagnosticBuildContext();
  return JSON.stringify({
    type: 'diagnostic-metadata',
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ...(buildId ? { buildId } : {}),
    ...(processSessionId ? { processSessionId } : {}),
    platform: 'android',
    appVersion: safeLabel(metadata.appVersion),
    versionCode: safeInteger(metadata.versionCode, 1_000_000_000),
    androidApiLevel: safeInteger(metadata.androidApiLevel, 999),
    deviceModel: safeLabel(metadata.deviceModel),
    reactNativeVersion: safeLabel(metadata.reactNativeVersion),
    expoVersion: safeLabel(metadata.expoVersion),
    screenWidth: safeDimension(metadata.screenWidth),
    screenHeight: safeDimension(metadata.screenHeight),
    theme: metadata.theme === 'dark' ? 'dark' : 'light',
    fontScale: safeFontScale(metadata.fontScale),
    currentScreen: safeScreen(metadata.currentScreen),
    nodeSeekSession: safeSessionStatus(metadata.nodeSeekSession),
    linuxDoSession: safeSessionStatus(metadata.linuxDoSession),
    yaohuoSession: safeSessionStatus(metadata.yaohuoSession),
    proxyEnabled: metadata.proxyEnabled === true
  });
}

async function readLog(name: string) {
  const file = logFile(name);
  return file.exists ? file.text() : '';
}

type DiagnosticLine = {
  line: string;
  index: number;
  timestamp: number;
  time?: string;
  accountCheck?: { state: unknown; processSessionId: unknown };
};

function timeRange(events: Iterable<DiagnosticLine>) {
  let first: DiagnosticLine | undefined;
  let last: DiagnosticLine | undefined;
  for (const event of events) {
    if (!event.time) continue;
    if (!first || event.timestamp < first.timestamp) first = event;
    if (!last || event.timestamp >= last.timestamp) last = event;
  }
  return first && last ? { firstEventAt: first.time, lastEventAt: last.time } : {};
}

type DiagnosticTimeline = Map<string, DiagnosticLine>;

function indexDiagnosticLine(timeline: DiagnosticTimeline, line: string, parsed?: Record<string, unknown>) {
  const existing = timeline.get(line);
  if (existing) return existing;
  const event = parsed ?? (JSON.parse(line) as Record<string, unknown>);
  const time = typeof event.time === 'string' ? event.time : undefined;
  const timestamp = time ? Date.parse(time) : NaN;
  const entry: DiagnosticLine = {
    line,
    index: timeline.size,
    timestamp: Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY,
    time: Number.isFinite(timestamp) ? time : undefined
  };
  if (event.source === 'linuxdo' && event.operation === 'account-reconcile' && event.phase === 'finish') {
    entry.accountCheck = { state: event.state, processSessionId: event.processSessionId };
  }
  timeline.set(line, entry);
  return entry;
}

function sourceCoverage(source: Set<DiagnosticLine>, status: string, damagedLineCount: number) {
  return {
    status: damagedLineCount && status === 'available' ? 'partial' : status,
    eventCount: source.size,
    damagedLineCount,
    ...timeRange(source)
  };
}

function addDiagnosticSource(timeline: DiagnosticTimeline, content: string, status: string) {
  const source = new Set<DiagnosticLine>();
  let damagedLineCount = 0;
  for (const line of content.split('\n')) {
    if (!line) continue;
    try {
      source.add(indexDiagnosticLine(timeline, line));
    } catch {
      damagedLineCount++;
    }
  }
  return sourceCoverage(source, status, damagedLineCount);
}

function addNativeSource(timeline: DiagnosticTimeline, content: string, status: string) {
  const source = new Set<DiagnosticLine>();
  const network: unknown[] = [];
  let damaged = 0;
  for (const line of content.split('\n')) {
    if (!line) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (event.diagnosticKind === 'network') network.push(event);
      else source.add(indexDiagnosticLine(timeline, line, event));
    } catch {
      damaged++;
    }
  }
  const normalized = normalizeNativeReadNetworkDiagnosticEvents(network);
  for (const event of normalized) source.add(indexDiagnosticLine(timeline, JSON.stringify(event), event));
  // Native damage is reported separately, before network normalization.
  return {
    damaged,
    rejected: network.length - normalized.length,
    coverage: sourceCoverage(source, damaged ? 'partial' : status, 0)
  };
}

export async function exportDiagnosticLog(metadata: DiagnosticExportMetadata) {
  const deadline = Date.now() + 5_000;
  const bufferedJs = bufferedDiagnosticLines();
  flushPendingDiagnosticLines();
  closeActiveLogHandle();
  const writer = beforeDiagnosticDeadline(async () => {
    while (diagnosticFlush.native.phase === 'occupied') await diagnosticFlush.tail;
  }, deadline).then(
    () => 'settled',
    () => 'timeout'
  );
  const local = Promise.allSettled([
    beforeDiagnosticDeadline(() => readLog(PREVIOUS_LOG_NAME), deadline),
    beforeDiagnosticDeadline(() => readLog(CURRENT_LOG_NAME), deadline)
  ]);
  const native = (async () => {
    // Dispatch the queued append before requesting the Native journal's ordered snapshot.
    await Promise.resolve();
    const persisted = await readDiagnosticJournal(deadline).catch(() => undefined);
    let legacyNativeLines = '';
    let legacyNativeStatus = 'not-needed';
    if (persisted?.status !== 'available') {
      try {
        const value = await beforeDiagnosticDeadline(readNativeReadNetworkDiagnosticLines, deadline);
        legacyNativeLines = value || '';
        legacyNativeStatus = value === undefined ? 'unavailable' : 'available';
      } catch (error) {
        legacyNativeStatus = error instanceof DiagnosticDeadlineError ? 'timeout' : 'failed';
      }
    }
    return { persisted, legacyNativeLines, legacyNativeStatus };
  })();
  const [writerStatus, [previous, current], { persisted, legacyNativeLines, legacyNativeStatus }] = await Promise.all([
    writer,
    local,
    native
  ]);
  const legacyReadFailures = [previous, current].filter((result) => result.status === 'rejected').length;
  const jsLines = `${persisted?.jsLines || ''}\n${bufferedJs}`;
  // Preserve the original source order for events sharing a timestamp. Count duplicates once per source.
  const timeline = new Map<string, DiagnosticLine>();
  const addLegacy = (log: PromiseSettledResult<string>) =>
    log.status === 'fulfilled'
      ? addDiagnosticSource(timeline, log.value, 'available')
      : addDiagnosticSource(timeline, '', log.reason instanceof DiagnosticDeadlineError ? 'timeout' : 'failed');
  const journalStatus = persisted?.status || 'failed';
  const legacyPrevious = addLegacy(previous);
  const legacyCurrent = addLegacy(current);
  const js = addDiagnosticSource(
    timeline,
    jsLines,
    persisted?.health.jsReadFailureCount || (bufferedJs && journalStatus !== 'available') ? 'partial' : journalStatus
  );
  const crash = addDiagnosticSource(
    timeline,
    persisted?.crashLines || '',
    persisted?.health.crashReadFailureCount ? 'partial' : journalStatus
  );
  const nativeSource = addNativeSource(
    timeline,
    persisted?.nativeLines || '',
    persisted?.health.nativeReadFailureCount ? 'partial' : journalStatus
  );
  const legacyNative = addDiagnosticSource(timeline, legacyNativeLines, legacyNativeStatus);
  const sources = { legacyPrevious, legacyCurrent, js, native: nativeSource.coverage, crash, legacyNative };
  const events = [...timeline.values()].sort((a, b) => a.timestamp - b.timestamp || a.index - b.index);
  let lastCheck: DiagnosticLine | undefined;
  const lines: string[] = [];
  for (const event of events) {
    if (event.accountCheck) lastCheck = event;
    lines.push(event.line);
  }
  const coverage = JSON.stringify({
    type: 'diagnostic-coverage',
    schemaVersion: 1,
    writerStatus,
    journalStatus,
    legacyStatus: legacyReadFailures ? 'partial' : 'available',
    legacyNativeStatus,
    legacyReadFailures,
    ...timeRange(events),
    eventCount: lines.length,
    damagedLineCount: Object.values(sources).reduce(
      (sum, source) => sum + source.damagedLineCount,
      nativeSource.damaged
    ),
    nativeRejectedEventCount: nativeSource.rejected,
    droppedCount,
    writeFailureCount,
    rotationCount,
    ...persisted?.health,
    sources
  });
  // The metadata status is a local snapshot, not a fresh authentication result.
  const check = lastCheck?.accountCheck;
  const accountSummary = JSON.stringify({
    type: 'diagnostic-account-summary',
    schemaVersion: 1,
    source: 'linuxdo',
    localSnapshot: safeSessionStatus(metadata.linuxDoSession),
    lastCheckResult:
      check?.state === 'confirmed' ? 'authenticated' : check?.state === 'anonymous' ? 'anonymous' : 'unknown',
    ...(lastCheck?.time ? { lastCheckAt: lastCheck.time } : {}),
    checkedInCurrentProcess: Boolean(
      check?.processSessionId && check.processSessionId === diagnosticBuildContext().processSessionId
    )
  });
  const file = await createDiagnosticExport(
    `${metadataLine(metadata)}\n${coverage}\n${accountSummary}\n${lines.join('\n')}${lines.length ? '\n' : ''}`
  );
  let preserveForReceiver = false;
  try {
    const Sharing = await import('expo-sharing');
    if (!(await Sharing.isAvailableAsync())) {
      throw new Error('当前设备不支持分享诊断日志。');
    }
    preserveForReceiver = true;
    await Sharing.shareAsync(file.uri, {
      dialogTitle: '分享诊断日志',
      mimeType: 'text/plain'
    });
  } catch (error) {
    // An unknown rejection can follow handoff and the receiving app may still need the file.
    if (androidShareDidNotStart(error)) preserveForReceiver = false;
    throw error;
  } finally {
    try {
      if (!preserveForReceiver && file.exists) {
        file.delete();
      }
    } catch {
      // A failed cleanup must not replace the actual export result.
    }
  }
}

export function initializeDiagnosticFileLogging() {
  if (!writerInstalled) {
    try {
      setDiagnosticWriter(appendDiagnosticEvent);
      writerInstalled = true;
      const trace = beginDiagnosticTrace('app', 'startup');
      finishDiagnosticTrace(trace, 'success');
    } catch {
      // Diagnostics must not make startup fail.
    }
  }
  installDiagnosticExceptionHandlers(flushPendingDiagnosticLines);
}
