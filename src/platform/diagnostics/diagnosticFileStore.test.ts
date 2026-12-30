import { beforeEach, describe, expect, it, vi } from 'vitest';
import { File, Paths } from 'expo-file-system';
import appConfig from '../../../app.json';
import { NativeModules } from 'react-native';
import { checkForumConnectivity } from '@/sources/forumConnectivity';
import { withCapturedDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';

const boundary = vi.hoisted(() => ({
  failWrites: false,
  failDeletes: false,
  sharingRejects: false,
  randomSequence: 0,
  files: new Map<string, Uint8Array>(),
  nativeEvents: [] as Record<string, unknown>[],
  legacyNativeRead: undefined as undefined | (() => Promise<unknown>),
  nativeJournal: undefined as
    | undefined
    | {
        buildId: string;
        processSessionId: string;
        appendBatch: (lines: string) => Promise<void>;
        snapshot: () => Promise<unknown>;
        networkSnapshot?: (timeoutMs: number) => Promise<unknown>;
        persistCrashSync: (lines: string) => boolean;
      },
  openCount: 0,
  directoryListCount: 0,
  writeCount: 0,
  shared: [] as { content: string; uri: string }[],
  sharingAvailable: true,
  sharingCompletion: undefined as Promise<void> | undefined
}));

vi.mock('@/platform/android/secureRandom', () => ({
  nativeSecureRandomHex: async () => `${++boundary.randomSequence}`.padStart(32, '0')
}));

vi.mock('react-native', () => ({
  NativeModules: {
    get DiagnosticsModule() {
      return boundary.nativeJournal;
    },
    NetworkProxyModule: {
      readNetworkDiagnosticEvents: vi.fn(async () => boundary.legacyNativeRead?.() ?? boundary.nativeEvents)
    }
  }
}));

vi.mock('expo-file-system', () => {
  const cache = { uri: 'file:///cache/' };
  const document = { uri: 'file:///documents/' };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  class File {
    uri: string;

    constructor(...parts: (string | { uri: string })[]) {
      this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('');
    }

    get name() {
      return this.uri.split('/').at(-1)!;
    }

    get exists() {
      return boundary.files.has(this.uri);
    }

    get size() {
      return boundary.files.get(this.uri)?.byteLength || 0;
    }

    create(options?: { overwrite?: boolean }) {
      if (this.exists && !options?.overwrite) {
        throw new Error('already exists');
      }
      boundary.files.set(this.uri, new Uint8Array());
    }

    delete() {
      if (boundary.failDeletes) throw new Error('delete denied');
      if (!boundary.files.delete(this.uri)) {
        throw new Error('missing file');
      }
    }

    moveSync(destination: File) {
      const bytes = boundary.files.get(this.uri);
      if (!bytes) {
        throw new Error('missing file');
      }
      boundary.files.set(destination.uri, bytes);
      boundary.files.delete(this.uri);
      this.uri = destination.uri;
    }

    async text() {
      return decoder.decode(boundary.files.get(this.uri) || new Uint8Array());
    }

    async write(content: string | Uint8Array) {
      await Promise.resolve();
      if (boundary.failWrites) {
        throw new Error('disk full');
      }
      boundary.files.set(this.uri, typeof content === 'string' ? encoder.encode(content) : content);
    }

    open() {
      boundary.openCount += 1;
      const file = this;
      let offset = 0;
      return {
        close: vi.fn(),
        get offset() {
          return offset;
        },
        set offset(value: number | null) {
          offset = value || 0;
        },
        get size() {
          return file.size;
        },
        writeBytesSync(bytes: Uint8Array) {
          boundary.writeCount += 1;
          if (boundary.failWrites) {
            throw new Error('disk full');
          }
          const current = boundary.files.get(file.uri) || new Uint8Array();
          const writeOffset = Math.min(offset, current.byteLength);
          const next = new Uint8Array(Math.max(current.byteLength, writeOffset + bytes.byteLength));
          next.set(current);
          next.set(bytes, writeOffset);
          boundary.files.set(file.uri, next);
          offset = writeOffset + bytes.byteLength;
        }
      };
    }
  }

  class Directory {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('') + '/';
    }
    get exists() {
      return true;
    }
    create() {}
    list() {
      boundary.directoryListCount += 1;
      return [...boundary.files.keys()].filter((uri) => uri.startsWith(this.uri)).map((uri) => new File(uri));
    }
  }
  return { File, Directory, Paths: { cache, document } };
});

vi.mock('expo-sharing', () => {
  return {
    isAvailableAsync: vi.fn(async () => boundary.sharingAvailable),
    shareAsync: vi.fn(async (uri: string) => {
      boundary.shared.push({
        content: new TextDecoder().decode(boundary.files.get(uri) || new Uint8Array()),
        uri
      });
      if (boundary.sharingCompletion) await boundary.sharingCompletion;
      if (boundary.sharingRejects) throw new Error('chooser failed');
    })
  };
});

import {
  appendDiagnosticEvent,
  exportDiagnosticLog,
  initializeDiagnosticFileLogging,
  type DiagnosticExportMetadata
} from './diagnosticFileStore';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  recordDiagnosticError,
  setDiagnosticWriter
} from './diagnostics';
import { diagnosticRef, type DiagnosticEvent, type DiagnosticFields } from './diagnosticPolicy';
import { createDiagnosticExport, pruneDiagnosticExports } from './diagnosticExportFiles';
import { readDiagnosticJournal } from './nativeDiagnosticJournal';
import { readNetworkLog } from './networkLog';
import { readNativeReadNetworkDiagnosticLines } from './nativeReadNetworkDiagnostics';
import { expectExcludes, expectIncludes } from '../../../tests/unit/checks';

it('retains socket failure categories and actual request budgets without exporting exception text', async () => {
  const budgets = { connectTimeoutMs: 0, readTimeoutMs: 15000, writeTimeoutMs: 20000, callTimeoutMs: 0 };
  const reset = { callId: 'abc123', socketFailure: 'reset', socketErrno: 'ECONNRESET' };
  const lines = await readNativeReadNetworkDiagnosticLines({
    readNetworkDiagnosticEvents: async () => [
      {
        timeMs: 1000,
        operation: 'request',
        phase: 'request-config',
        callId: 'abc123',
        ...budgets
      },
      {
        timeMs: 1001,
        operation: 'request',
        phase: 'connect-failed',
        ...reset,
        message: 'PRIVATE_HOST_AND_TOKEN'
      },
      {
        timeMs: 1002,
        operation: 'request',
        phase: 'call-failed',
        socketFailure: 'PRIVATE_HOST_AND_TOKEN',
        socketErrno: 'ECONNRESET PRIVATE_HOST_AND_TOKEN',
        connectTimeoutMs: -1,
        readTimeoutMs: Infinity,
        writeTimeoutMs: 'PRIVATE_HOST_AND_TOKEN',
        callTimeoutMs: 1.5
      }
    ]
  });
  const events = lines!
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  expect(events).toHaveLength(3);
  expect(events[0]).toMatchObject({ nativePhase: 'request-config', callId: 'abc123', ...budgets });
  expect(events[1]).toMatchObject(reset);
  for (const key of ['socketFailure', 'socketErrno', ...Object.keys(budgets)])
    expect(events[2]).not.toHaveProperty(key);
  expect(lines).not.toContain('PRIVATE_HOST_AND_TOKEN');
});

const fileEvent: DiagnosticEvent = {
  schemaVersion: 1,
  time: new Date().toISOString(),
  appSessionId: 'file-store-session',
  traceId: 'file-store-trace',
  area: 'app',
  operation: 'startup',
  phase: 'apply',
  outcome: 'success',
  durationMs: 0
};

const metadata: DiagnosticExportMetadata = {
  androidApiLevel: 35,
  appVersion: '1.3.54',
  currentScreen: 'topic',
  deviceModel: 'Pixel 8',
  expoVersion: '54.0.33',
  fontScale: 1,
  linuxDoSession: 'logged-in',
  nodeSeekSession: 'verified',
  proxyEnabled: false,
  reactNativeVersion: '0.81.5',
  screenHeight: 2400,
  screenWidth: 1080,
  theme: 'dark',
  versionCode: 58,
  yaohuoSession: 'anonymous'
};

type NativeJournal = NonNullable<typeof boundary.nativeJournal>;

function installJournal(options: Pick<NativeJournal, 'snapshot'> & Partial<NativeJournal>) {
  boundary.nativeJournal = {
    buildId: 'a'.repeat(32),
    processSessionId: `process-${'b'.repeat(32)}`,
    appendBatch: async () => undefined,
    persistCrashSync: () => true,
    ...options
  };
}

function exportedCoverage(index = 0) {
  return JSON.parse(boundary.shared.at(index)!.content.split('\n')[1]);
}

function exportedEvents() {
  return boundary.shared[0].content
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  setDiagnosticWriter(null);
  boundary.failWrites = false;
  boundary.failDeletes = false;
  boundary.files.clear();
  boundary.nativeEvents.length = 0;
  boundary.legacyNativeRead = undefined;
  boundary.nativeJournal = undefined;
  boundary.openCount = 0;
  boundary.directoryListCount = 0;
  boundary.writeCount = 0;
  boundary.shared.length = 0;
  boundary.sharingAvailable = true;
  boundary.sharingRejects = false;
  boundary.sharingCompletion = undefined;
});

describe('diagnostic file store', () => {
  it.each([
    [403, 'Forbidden', '连接正常 · HTTP 403', 'success'],
    [403, '<title>NodeSeek | Security Check</title>', '需网站验证 · HTTP 403', 'blocked'],
    [200, 'ok', '可访问 · HTTP 200', 'success'],
    [429, '', '站点返回错误 · HTTP 429', 'failure'],
    [503, '', '站点返回错误 · HTTP 503', 'failure']
  ] as const)(
    'agrees on the anonymous NodeSeek probe, log and export for %s %s',
    async (status, html, message, outcome) => {
      const events = await withCapturedDiagnosticEvents(async () => {
        const result = await checkForumConnectivity(
          'nodeseek',
          async () => new Response(html, { status, headers: { 'Content-Type': 'text/html' } }),
          new AbortController().signal
        );
        expect(result).toMatchObject({ message, outcome, transportFailed: false });
      });
      const jsLines = events.map((event) => JSON.stringify(event)).join('\n');
      const { appSessionId, traceId } = events.find((event) => event.phase === 'finish')!;
      const requestId = events.find((event) => event.phase === 'transport' && event.state === 'finish')!.requestId;
      const response = {
        diagnosticKind: 'network',
        operation: 'request',
        phase: 'response-headers',
        source: 'nodeseek',
        timeMs: 3,
        status,
        appSessionId,
        traceId,
        requestId
      };
      const nativeLines =
        status === 403
          ? [
              response,
              { ...response, timeMs: 2, traceId: 'trace-99999' },
              { ...response, timeMs: 1, appSessionId: 'session-other-run' }
            ]
              .map((event) => JSON.stringify(event))
              .join('\n')
          : '';
      installJournal({ snapshot: async () => ({ jsLines, nativeLines, health: { available: true } }) });
      const { all, failed } = await readNetworkLog();
      if (status === 403) expect(failed.map((event) => event.time)).toEqual([2, 1]);
      expect(all).toEqual([
        expect.objectContaining({
          site: 'NodeSeek',
          stage: '站点连通性',
          result: message,
          failed: outcome === 'failure'
        }),
        ...(status === 403 ? [2, 1].map((time) => expect.objectContaining({ time, result: 'HTTP 403' })) : [])
      ]);
      await exportDiagnosticLog(metadata);
      expect(exportedEvents().find((event) => event.operation === 'test' && event.phase === 'finish')).toMatchObject({
        source: 'nodeseek',
        status,
        outcome
      });
    }
  );

  it.each([
    ['linuxdo', 403],
    ['nodeseek', 503],
    ['nodeseek', 403]
  ] as const)('matches %s verification HTTP %i to its exact probe request', async (source, status) => {
    const events = await withCapturedDiagnosticEvents(async () => {
      const result = await checkForumConnectivity(
        source,
        async () => new Response('', { status, headers: { 'cf-mitigated': 'challenge' } }),
        new AbortController().signal
      );
      expect(result.outcome).toBe('blocked');
    });
    const { appSessionId, traceId, requestId } = events.find(
      (event) => event.phase === 'transport' && event.state === 'finish'
    )!;
    const response = {
      diagnosticKind: 'network',
      operation: 'request',
      phase: 'response-headers',
      source,
      status,
      appSessionId,
      traceId,
      requestId,
      timeMs: 6
    };
    const nativeLines = [
      response,
      { ...response, timeMs: 5, requestId: 'request-99999' },
      { ...response, timeMs: 4, source: 'v2ex' },
      { ...response, timeMs: 3, status: 502 },
      { ...response, timeMs: 2, outcome: 'failure' },
      { ...response, timeMs: 1, phase: 'call-failed' }
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
    const jsLines = events.map((event) => JSON.stringify(event)).join('\n');
    installJournal({ snapshot: async () => ({ jsLines, nativeLines, health: { available: true } }) });
    const log = await readNetworkLog();
    expect(log.all[0].result).toBe(`需网站验证 · HTTP ${status}`);
    expect(log.failed.map((entry) => entry.time)).toEqual([5, 4, 3, 2, 1]);
  });

  it('exports canceled probes separately and only lists the actual transport failure', async () => {
    const canceled = new AbortController();
    canceled.abort();
    const events = await withCapturedDiagnosticEvents(async () => {
      const offline = vi.fn(async () => {
        throw new Error('Network request failed');
      });
      await checkForumConnectivity('nodeseek', offline, canceled.signal);
      await checkForumConnectivity('nodeseek', offline, new AbortController().signal);
      expect(offline).toHaveBeenCalledOnce();
    });
    const jsLines = events.map((event) => JSON.stringify(event)).join('\n');
    installJournal({ snapshot: async () => ({ jsLines, nativeLines: '', health: { available: true } }) });
    const log = await readNetworkLog();
    expect(log.all).toEqual([expect.objectContaining({ stage: '站点连通性', result: '连接失败', failed: true })]);
    await exportDiagnosticLog(metadata);
    expect(
      exportedEvents()
        .filter((event) => event.operation === 'test' && event.phase === 'finish')
        .map((event) => event.outcome)
    ).toEqual(['canceled', 'failure']);
  });

  it('distinguishes missing and failed legacy collection from an available empty window', async () => {
    expect(await readNativeReadNetworkDiagnosticLines({})).toBeUndefined();
    expect(await readNativeReadNetworkDiagnosticLines({ readNetworkDiagnosticEvents: async () => [] })).toBe('');
    await expect(
      readNativeReadNetworkDiagnosticLines({
        readNetworkDiagnosticEvents: async () => {
          throw new Error('failed');
        }
      })
    ).rejects.toThrow();
    await expect(
      readNativeReadNetworkDiagnosticLines({ readNetworkDiagnosticEvents: async () => ({}) })
    ).rejects.toThrow();
  });

  it('passes the remaining network budget, keeps full snapshots for exports and supports the old bridge', async () => {
    vi.useFakeTimers();
    try {
      const snapshot = vi.fn(async () => ({
        jsLines: '',
        nativeLines: '',
        crashLines: 'crash',
        health: { available: true, native: { readFailureCount: 1 } }
      }));
      const networkSnapshot = vi.fn<(timeoutMs: number) => Promise<unknown>>().mockResolvedValue({
        jsLines: '',
        nativeLines: '',
        health: { available: true, incomplete: true, queueMs: 3, readMs: 9, lineChars: 0, private: 'private-field' }
      });
      installJournal({ snapshot, networkSnapshot });
      const network = await readDiagnosticJournal(Date.now() + 730, 'network');
      expect(networkSnapshot).toHaveBeenCalledExactlyOnceWith(730);
      expect(network.health).toEqual({ available: true, incomplete: true, queueMs: 3, readMs: 9, lineChars: 0 });
      expect((await readNetworkLog()).status).toBe('incomplete');
      expect(snapshot).not.toHaveBeenCalled();
      expect((await readDiagnosticJournal()).crashLines).toBe('crash');
      installJournal({ snapshot });
      expect((await readNetworkLog()).status).toBe('available');
      expect(snapshot).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports network snapshot failures without starting a second full read or exposing bridge errors', async () => {
    const snapshot = vi.fn();
    const networkSnapshot = vi
      .fn()
      .mockRejectedValueOnce({ code: 'diagnostic_read_timeout' })
      .mockRejectedValueOnce({ code: 'diagnostic_read_superseded' })
      .mockRejectedValueOnce({ code: 'diagnostic_read_failed', message: 'private-field' })
      .mockResolvedValueOnce({ health: { available: false } });
    installJournal({ snapshot, networkSnapshot });
    for (const expected of ['timeout', 'superseded', 'failed', 'unavailable']) {
      const result = await readNetworkLog();
      expect(result.status).toBe(expected);
      expect(JSON.stringify(result)).not.toContain('private-field');
    }
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('reports an invalid native snapshot as failed and only times out after five seconds', async () => {
    vi.useFakeTimers();
    try {
      const late = Promise.withResolvers<unknown>();
      installJournal({
        snapshot: vi.fn<() => Promise<unknown>>().mockResolvedValueOnce(null).mockReturnValueOnce(late.promise)
      });
      expect((await readDiagnosticJournal()).status).toBe('failed');
      expect(vi.getTimerCount()).toBe(0);

      const settled = vi.fn();
      const read = readDiagnosticJournal().then(settled);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await read;
      expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'timeout' }));
      late.resolve({ health: { available: true } });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a pending failure once while the previous diagnostic batch is unacknowledged', async () => {
    vi.useFakeTimers();
    const ack = Promise.withResolvers<void>();
    let jsLines = '';
    installJournal({
      appendBatch: async (lines) => {
        jsLines += lines;
        await ack.promise;
      },
      snapshot: async () => ({ jsLines, nativeLines: '', health: { available: true } })
    });
    const probe = { ...fileEvent, area: 'network', operation: 'test', source: 'nodeseek', phase: 'finish' } as const;
    try {
      appendDiagnosticEvent({ ...probe, status: 200 });
      await vi.advanceTimersByTimeAsync(0);
      appendDiagnosticEvent({ ...probe, traceId: 'trace-2', status: 503, outcome: 'failure' });
      await vi.advanceTimersByTimeAsync(0);
      const pending = await readNetworkLog();
      expect(pending.status).toBe('incomplete');
      expect(pending.all).toHaveLength(2);
      expect(pending.failed.map((event) => event.result)).toEqual(['站点返回错误 · HTTP 503']);
      ack.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(await readNetworkLog()).toEqual({ ...pending, status: 'available' });
    } finally {
      ack.resolve();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('bounds a stalled local read and retains the buffered JS snapshot', async () => {
    vi.useFakeTimers();
    const local = Promise.withResolvers<string>();
    const originalText = File.prototype.text;
    const text = vi.spyOn(File.prototype, 'text').mockImplementation(function (this: File) {
      return this.name.endsWith('-current.jsonl') ? local.promise : originalText.call(this);
    });
    appendDiagnosticEvent({ ...fileEvent, sequence: 'buffered-local-stage' });
    const completed = vi.fn();
    const exporting = exportDiagnosticLog(metadata).then(completed);
    try {
      await vi.advanceTimersByTimeAsync(5_001);
      expect(completed).toHaveBeenCalledOnce();
      expect(boundary.shared[0].content).toContain('"sequence":"buffered-local-stage"');
      expect(exportedCoverage()).toMatchObject({
        legacyReadFailures: 1,
        sources: { legacyCurrent: { status: 'timeout' } }
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      local.resolve('');
      await vi.advanceTimersByTimeAsync(0);
      await exporting;
      text.mockRestore();
      vi.useRealTimers();
    }
  });

  it('bounds stalled native writes and still exports other available evidence', async () => {
    vi.useFakeTimers();
    const releases: (() => void)[] = [];
    const appendBatch = vi.fn((_lines: string) => new Promise<void>((resolve) => releases.push(resolve)));
    try {
      installJournal({
        appendBatch,
        persistCrashSync: () => false,
        snapshot: async () => ({ jsLines: '{"sequence":91827}\n', health: { available: true } })
      });
      for (let burst = 0; burst < 3; burst += 1) {
        for (let index = 0; index < 8; index += 1)
          appendDiagnosticEvent({ ...fileEvent, padding: 'x'.repeat(32 * 1024) });
        const exported = exportDiagnosticLog(metadata);
        await vi.advanceTimersByTimeAsync(5_001);
        await exported;
        expect(appendBatch).toHaveBeenCalledTimes(1);
      }
      expect(boundary.shared.map((entry) => JSON.parse(entry.content.split('\n')[1]).writerStatus)).toEqual([
        'timeout',
        'timeout',
        'timeout'
      ]);
      const coverage = exportedCoverage();
      expect(coverage.droppedCount).toBeGreaterThan(0);
      expect(coverage.writeFailureCount).toBeGreaterThan(0);
      expect(appendBatch).toHaveBeenCalledTimes(1);
      expect(new TextEncoder().encode(appendBatch.mock.calls[0][0]).length).toBeLessThanOrEqual(128 * 1024);
      expect(boundary.shared[0].content).toContain('"sequence":91827');
      appendDiagnosticEvent({ ...fileEvent, sequence: 91828 });
      await vi.advanceTimersByTimeAsync(0);
      expect(appendBatch).toHaveBeenCalledTimes(1);
      appendBatch.mockImplementation(async () => undefined);
      releases.splice(0).forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);
      expect(appendBatch).toHaveBeenCalledTimes(2);
      expect(appendBatch.mock.calls[1][0]).toContain('"sequence":91828');
      await exportDiagnosticLog(metadata);
      expect(exportedCoverage(-1).writerStatus).toBe('settled');
    } finally {
      appendBatch.mockImplementation(async () => undefined);
      releases.splice(0).forEach((release) => release());
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('serializes native writes across getter reentry and accounts for outstanding bytes until settlement', async () => {
    vi.useFakeTimers();
    const inner = Promise.withResolvers<void>();
    const outer = Promise.withResolvers<void>();
    const appendBatch = vi.fn((lines: string) => (lines.includes('"cell":"inner"') ? inner.promise : outer.promise));
    installJournal({
      appendBatch,
      snapshot: async () => ({ health: { available: true } })
    });
    const coverage = () => exportedCoverage(-1);
    const exporting: Promise<void>[] = [];
    const getter = vi.spyOn(NativeModules, 'DiagnosticsModule', 'get');
    try {
      await exportDiagnosticLog(metadata);
      const baseline = coverage();
      appendDiagnosticEvent({ ...fileEvent, cell: 'outer', padding: 'x'.repeat(80 * 1024) });
      let reenter = true;
      getter.mockImplementation(() => {
        if (reenter) {
          reenter = false;
          appendDiagnosticEvent({ ...fileEvent, cell: 'inner' });
          exporting.push(exportDiagnosticLog(metadata));
        }
        return boundary.nativeJournal;
      });
      const completed = vi.fn();
      exporting.push(exportDiagnosticLog(metadata).then(completed));
      await vi.advanceTimersByTimeAsync(0);
      const writes = () => appendBatch.mock.calls.map(([lines]) => JSON.parse(lines).cell);
      expect(writes()).toEqual(['outer']);
      expect(completed).not.toHaveBeenCalled();
      inner.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes()).toEqual(['outer']);
      expect(completed).not.toHaveBeenCalled();
      appendDiagnosticEvent({ ...fileEvent, cell: 'rejected', padding: 'y'.repeat(60 * 1024) });
      exporting.push(exportDiagnosticLog(metadata));
      await vi.advanceTimersByTimeAsync(5_001);
      await Promise.all(exporting);
      expect(exporting.map((_, index) => exportedCoverage(index + 1).writerStatus)).toEqual([
        'timeout',
        'timeout',
        'timeout'
      ]);
      expect(coverage().droppedCount - baseline.droppedCount).toBe(1);
      expect(boundary.shared.at(-1)!.content).toContain('"cell":"outer"');
      expect(boundary.shared.at(-1)!.content).toContain('"cell":"inner"');
      expect(boundary.shared.at(-1)!.content).not.toContain('"cell":"rejected"');
      expect(coverage().writeFailureCount - baseline.writeFailureCount).toBe(1);
      expect(writes()).toEqual(['outer']);
      outer.reject(new Error('late outer append failure'));
      await vi.advanceTimersByTimeAsync(0);
      await exportDiagnosticLog(metadata);
      expect(coverage().writerStatus).toBe('settled');
      expect(coverage().writeFailureCount - baseline.writeFailureCount).toBe(1);
      expect(coverage().droppedCount - baseline.droppedCount).toBe(2);
      expect(writes()).toEqual(['outer', 'inner']);
      expect(completed).toHaveBeenCalledOnce();
    } finally {
      getter.mockRestore();
      inner.resolve();
      outer.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.allSettled(exporting);
      vi.useRealTimers();
    }
  });

  it('shares one five-second evidence observation budget across a stalled writer and snapshot', async () => {
    vi.useFakeTimers();
    const append = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<unknown>();
    const appendBatch = vi.fn(() => append.promise);
    const snapshotRead = vi.fn(() => snapshot.promise);
    installJournal({
      appendBatch,
      snapshot: snapshotRead
    });
    appendDiagnosticEvent({ ...fileEvent, sequence: 'pending-stage' });
    const completed = vi.fn();
    const exporting = exportDiagnosticLog(metadata).then(completed);
    try {
      await vi.advanceTimersByTimeAsync(5_001);
      expect(completed).toHaveBeenCalledOnce();
      expect(boundary.shared[0]?.content).toContain('"sequence":"pending-stage"');
      const coverage = exportedCoverage();
      expect(coverage).toMatchObject({ writerStatus: 'timeout', journalStatus: 'timeout' });
      appendDiagnosticEvent({ ...fileEvent, sequence: 'queued-after-export' });
      snapshot.resolve({ jsLines: '{"sequence":"late-snapshot"}', health: { available: true } });
      await vi.advanceTimersByTimeAsync(0);
      expect(appendBatch).toHaveBeenCalledOnce();
      expect(snapshotRead).toHaveBeenCalledOnce();
      expect(boundary.shared).toHaveLength(1);
      expect(boundary.shared[0].content).not.toContain('late-snapshot');
    } finally {
      append.resolve();
      snapshot.resolve({ health: { available: true } });
      await vi.advanceTimersByTimeAsync(0);
      await exporting;
      vi.useRealTimers();
    }
  });

  it('waits for native persistence and exports previous-process events with their original build', async () => {
    let persisted = '';
    let crash = '';
    const held = Promise.withResolvers<void>();
    const appended: string[] = [];
    const oldEvent = JSON.stringify({
      schemaVersion: 1,
      time: '2026-09-07T00:00:00.000Z',
      appSessionId: 'old-session',
      traceId: 'trace-1',
      operation: 'js-error',
      buildId: 'a'.repeat(32)
    });
    const oldAccountCheck = JSON.stringify({
      source: 'linuxdo',
      operation: 'account-reconcile',
      phase: 'finish',
      state: 'confirmed',
      time: '2026-09-07T00:00:01.000Z',
      processSessionId: `process-${'a'.repeat(32)}`
    });
    installJournal({
      buildId: 'b'.repeat(32),
      processSessionId: `process-${'c'.repeat(32)}`,
      appendBatch: async (lines) => {
        appended.push(lines);
        await held.promise;
        await Promise.resolve();
        persisted += lines;
      },
      persistCrashSync: (lines) => {
        crash = lines;
        return true;
      },
      snapshot: async () => ({
        jsLines: `${oldEvent}\n${oldAccountCheck}\n${persisted}`,
        nativeLines: '',
        crashLines: crash,
        health: { available: true, js: { rotationCount: 3 } }
      })
    });
    setDiagnosticWriter(appendDiagnosticEvent);
    try {
      beginDiagnosticTrace('topic', 'open');
      await vi.waitFor(() => expect(appended).toHaveLength(1));
      const queued = { ...fileEvent, sequence: 'queued-before-crash' };
      appendDiagnosticEvent(queued);
      recordDiagnosticError('app', 'js-error', new Error('PRIVATE_SECRET'), { isFatal: true });
      expect(crash.startsWith(appended[0])).toBe(true);
      const crashLines = crash.trimEnd().split('\n');
      expect(crashLines).toHaveLength(3);
      expect(JSON.parse(crashLines[1])).toMatchObject({ ...queued, buildId: 'b'.repeat(32) });
      expectIncludes(crash, '"isFatal":true', '"operation":"open"');
    } finally {
      held.resolve();
    }
    await exportDiagnosticLog({ ...metadata, linuxDoSession: 'logged-in' });
    const lines = exportedEvents();
    expect(lines.find((line) => line.type === 'diagnostic-account-summary')).toMatchObject({
      localSnapshot: 'logged-in',
      lastCheckResult: 'authenticated',
      checkedInCurrentProcess: false
    });
    expect(lines[1]).toMatchObject({ journalStatus: 'available', jsRotationCount: 3 });
    expect(lines[1].sources.js).toMatchObject({ status: 'available', firstEventAt: '2026-09-07T00:00:00.000Z' });
    expect(lines.filter((line) => line.operation === 'js-error')).toHaveLength(2);
    expect(lines.find((line) => line.appSessionId === 'old-session')).toHaveProperty('buildId', 'a'.repeat(32));
    expect(lines.at(-1)).toMatchObject({ buildId: 'b'.repeat(32), processSessionId: `process-${'c'.repeat(32)}` });
    expect(boundary.openCount).toBe(0);
    expect(boundary.shared[0].content).not.toContain('PRIVATE_SECRET');
  });

  it('exports available logs when native collection fails and reports damaged legacy lines', async () => {
    installJournal({
      appendBatch: async () => {
        throw new Error('PRIVATE_DISK_ERROR');
      },
      persistCrashSync: () => false,
      snapshot: async () => {
        throw new Error('PRIVATE_NATIVE_ERROR');
      }
    });
    boundary.files.set(
      new File(Paths.cache, 'forum-reader-diagnostic-previous.jsonl').uri,
      new TextEncoder().encode('{"sequence":91827}\nPRIVATE_BROKEN_LINE\n')
    );
    appendDiagnosticEvent({ ...fileEvent, sequence: 2 });
    await exportDiagnosticLog(metadata);
    const lines = exportedEvents();
    expect(lines[1]).toMatchObject({ journalStatus: 'failed', damagedLineCount: 1 });
    expect(lines[1].sources.legacyPrevious).toMatchObject({ status: 'partial', damagedLineCount: 1 });
    expect(lines[1].writeFailureCount).toBeGreaterThan(0);
    expect(lines).toContainEqual({ sequence: 91827 });
    expect(boundary.shared[0].content).not.toContain('PRIVATE_');
  });

  it('defers business-path file IO and batches consecutive events onto one handle', async () => {
    for (let sequence = 0; sequence < 100; sequence += 1) {
      appendDiagnosticEvent({ ...fileEvent, sequence });
    }

    expect(boundary.openCount).toBe(0);

    await exportDiagnosticLog(metadata);

    expect(boundary.openCount).toBe(1);
    expect(boundary.writeCount).toBe(1);
    expect(boundary.shared[0].content).toContain('"sequence":99');
  });

  it('closes the old fallback handle before rotation and retires the new handle before export', async () => {
    const events: string[] = [];
    const originalOpen = File.prototype.open;
    const originalMove = File.prototype.moveSync;
    let handles = 0;
    const open = vi.spyOn(File.prototype, 'open').mockImplementation(function (this: File) {
      const handle = originalOpen.call(this);
      const index = handles++;
      const write = handle.writeBytesSync;
      events.push(`open:${index}`);
      vi.spyOn(handle, 'close').mockImplementation(() => {
        events.push(`close:${index}`);
      });
      vi.spyOn(handle, 'writeBytesSync').mockImplementation((bytes) => {
        events.push(`write:${index}`);
        write.call(handle, bytes);
      });
      return handle;
    });
    const move = vi.spyOn(File.prototype, 'moveSync').mockImplementation(function (this: File, destination) {
      events.push('move');
      originalMove.call(this, destination);
    });
    try {
      for (let sequence = 0; sequence < 270; sequence++)
        appendDiagnosticEvent({ ...fileEvent, sequence, padding: 'x'.repeat(4_000) });
      await exportDiagnosticLog(metadata);

      expect(events).toEqual(['open:0', 'write:0', 'close:0', 'move', 'open:1', 'write:1', 'close:1']);
      expect(boundary.shared[0].content).toContain('"sequence":269');
    } finally {
      open.mockRestore();
      move.mockRestore();
    }
  });

  it('keeps the OS chooser outside the evidence observation deadline and retains its handed-off file', async () => {
    vi.useFakeTimers();
    const chooser = Promise.withResolvers<void>();
    boundary.sharingCompletion = chooser.promise;
    const completed = vi.fn();
    const exporting = exportDiagnosticLog(metadata).then(completed);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(boundary.shared).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(completed).not.toHaveBeenCalled();
      expect(boundary.files.has(boundary.shared[0].uri)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      chooser.resolve();
      await exporting;
      expect(completed).toHaveBeenCalledOnce();
      expect(boundary.files.has(boundary.shared[0].uri)).toBe(true);
    } finally {
      chooser.resolve();
      await exporting;
      vi.useRealTimers();
    }
  });

  it('keeps the shared diagnostic file readable after the chooser returns', async () => {
    appendDiagnosticEvent({ ...fileEvent, sequence: 1 });
    appendDiagnosticEvent({ ...fileEvent, sequence: 2 });

    await exportDiagnosticLog({
      ...metadata,
      currentScreen: '../../secret?token=bad' as DiagnosticExportMetadata['currentScreen'],
      linuxDoSession: 'unexpected' as DiagnosticExportMetadata['linuxDoSession'],
      deviceModel: 'Pixel 8 /secret/path?token=bad'
    });

    expect(boundary.shared).toHaveLength(1);
    const [header, coverage, summary, ...events] = exportedEvents();
    expect(header).toEqual(
      expect.objectContaining({
        androidApiLevel: 35,
        appVersion: '1.3.54',
        currentScreen: 'unknown',
        linuxDoSession: 'unknown',
        deviceModel: 'unknown',
        schemaVersion: 1,
        type: 'diagnostic-metadata'
      })
    );
    expect(coverage).toMatchObject({ type: 'diagnostic-coverage', journalStatus: 'unavailable' });
    expect(summary).toMatchObject({ type: 'diagnostic-account-summary', lastCheckResult: 'unknown' });
    expect(events).toEqual(
      [1, 2].map((sequence) => ({
        ...fileEvent,
        sequence,
        appVersion: appConfig.expo.version,
        versionCode: appConfig.expo.android.versionCode
      }))
    );
    expect(boundary.shared[0].uri).toMatch(/diagnostic-\d+-\d+\.txt$/);
    expect(boundary.files.has(boundary.shared[0].uri)).toBe(true);
  });

  it('keeps two one-megabyte windows and exports the previous window before the current one', async () => {
    for (let sequence = 0; sequence < 540; sequence += 1) {
      appendDiagnosticEvent({ ...fileEvent, padding: 'x'.repeat(4000), sequence });
    }
    await vi.waitFor(() => expect(boundary.writeCount).toBeGreaterThan(2));

    await exportDiagnosticLog(metadata);

    const content = boundary.shared[0].content;
    const sequences = content
      .trimEnd()
      .split('\n')
      .slice(3)
      .map((line) => JSON.parse(line).sequence);
    expect(sequences).not.toContain(0);
    expect(sequences).toContain(260);
    expect(sequences.at(-1)).toBe(539);
    expect(sequences).toEqual([...sequences].sort((left, right) => left - right));
    const persistedLogs = [...boundary.files.entries()].filter(([uri]) => uri.endsWith('.jsonl'));
    expect(persistedLogs).toHaveLength(2);
    expect(persistedLogs.every(([, bytes]) => bytes.byteLength <= 1024 * 1024)).toBe(true);
  });

  it('drops a failed local batch and persists the next one', async () => {
    await exportDiagnosticLog(metadata);
    const baseline = exportedCoverage();
    boundary.failWrites = true;
    appendDiagnosticEvent({ ...fileEvent, sequence: 1 });
    await vi.waitFor(() => expect(boundary.writeCount).toBe(1));
    boundary.failWrites = false;
    appendDiagnosticEvent({ ...fileEvent, sequence: 2 });
    await exportDiagnosticLog(metadata);
    expect(exportedCoverage(-1)).toMatchObject({
      writeFailureCount: baseline.writeFailureCount + 1,
      droppedCount: baseline.droppedCount + 1
    });
    expect(boundary.shared.at(-1)!.content).not.toContain('"sequence":1');
    expect(boundary.shared.at(-1)!.content).toContain('"sequence":2');
  });

  it('preserves an availability failure when deleting its unshared file also fails', async () => {
    const Sharing = await import('expo-sharing');
    const available = vi.mocked(Sharing.isAvailableAsync);
    const originalAvailable = available.getMockImplementation();
    const deletion = vi.spyOn(File.prototype, 'delete');
    const failure = new Error('availability failed');
    available.mockRejectedValueOnce(failure);
    boundary.failDeletes = true;
    try {
      await expect(exportDiagnosticLog(metadata)).rejects.toBe(failure);
      const files = [...boundary.files.keys()].filter((uri) => uri.endsWith('.txt'));
      expect(files).toHaveLength(1);
      expect(deletion).toHaveBeenCalledTimes(1);
      expect(deletion).toHaveBeenCalledWith();
      expect(boundary.shared).toHaveLength(0);
    } finally {
      available.mockReset();
      if (originalAvailable) available.mockImplementation(originalAvailable);
      deletion.mockRestore();
      boundary.failDeletes = false;
    }
  });

  it('keeps secrets, ids, content, URLs and paths out of the final exported file', async () => {
    const secret = 'EXPORT_SECRET_91827';
    const topicId = 'EXPORT_TOPIC_ID_91827';
    const title = 'EXPORT_PRIVATE_TITLE_91827';
    const body = 'EXPORT_PRIVATE_BODY_91827';
    const url = `https://linux.do/private/${topicId}?token=${secret}`;
    const filePath = `C:\\Users\\private\\${secret}.txt`;
    setDiagnosticWriter(appendDiagnosticEvent);
    const trace = beginDiagnosticTrace('topic', 'open', {
      topicRef: diagnosticRef('topic', topicId),
      title,
      body,
      url,
      filePath,
      payload: { secret }
    } as unknown as DiagnosticFields);
    finishDiagnosticTrace(trace, 'failure', { reason: 'invalid_response' });
    const userAgent = beginDiagnosticTrace('webview', 'read-user-agent', {
      userAgentSource: 'default',
      userAgentHash: '0123abcd',
      userAgent: secret
    } as unknown as DiagnosticFields);
    finishDiagnosticTrace(userAgent, 'success', { state: 'ready' });
    const interaction = beginDiagnosticTrace('topic', 'interaction', {
      source: 'linuxdo',
      requestType: 'create-boost',
      topicRef: diagnosticRef('topic', topicId),
      contentLength: 12
    });
    finishDiagnosticTrace(interaction, 'failure', { reason: 'unconfirmed' });
    const verification = beginDiagnosticTrace('credential', 'check', {
      source: 'linuxdo',
      verificationPage: 'alternate',
      verificationAction: 'alternate-manual',
      webViewKey: 4,
      surfaceGeneration: 9
    });
    for (const verificationAction of ['challenge-open', 'auto-check'] as const) {
      markDiagnosticStage(verification, 'apply', { verificationAction });
    }
    finishDiagnosticTrace(verification, 'blocked', {
      verificationPage: url,
      verificationAction: `challenge-open?token=${secret}`,
      webViewKey: secret
    } as unknown as DiagnosticFields);
    recordDiagnosticError('app', 'js-error', new Error(`${title} ${body} ${url} ${filePath}`));

    await exportDiagnosticLog(metadata);

    const exported = boundary.shared[0].content;
    for (const privateValue of [secret, topicId, title, body, url, filePath]) {
      expect(exported).not.toContain(privateValue);
    }
    expect(exported).toContain('"topicRef":"topic-');
    expect(exported).toContain('"operation":"read-user-agent"');
    expect(exported).toContain('"requestType":"create-boost"');
    expect(exported).toContain('"userAgentHash":"0123abcd"');
    const verificationEvents = exportedEvents().filter((event) => event.traceId === verification.traceId);
    expect(verificationEvents).toMatchObject([
      {
        area: 'credential',
        operation: 'check',
        phase: 'intent',
        verificationPage: 'alternate',
        verificationAction: 'alternate-manual',
        webViewKey: 4,
        surfaceGeneration: 9
      },
      { phase: 'apply', verificationAction: 'challenge-open' },
      { phase: 'apply', verificationAction: 'auto-check' },
      { phase: 'finish', verificationPage: 'redacted', verificationAction: 'redacted' }
    ]);
    expect(verificationEvents.at(-1)).not.toHaveProperty('webViewKey');
  });

  it('keeps different native connection attempts at the same instant and drops exact duplicates', async () => {
    for (const attempt of [1, 2, 2]) {
      boundary.nativeEvents.push({
        timeMs: 1_786_199_367_264,
        operation: 'request',
        phase: 'connect-start',
        source: 'linuxdo',
        callId: 'abc123',
        attempt,
        elapsedMs: 2
      });
    }
    await exportDiagnosticLog(metadata);
    const starts = exportedEvents().filter((event) => event.nativePhase === 'connect-start');
    expect(starts.map((event) => event.attempt)).toEqual([1, 2]);
  });

  it('exports allowlisted native runtime phases without network secrets', async () => {
    const secret = 'NATIVE_RUNTIME_SECRET_91827';
    const rotation = { operation: 'rotate-read-runtime', traceIdentity: 'trace-42', source: 'linuxdo' };
    const transition = { ...rotation, previousGeneration: 3, generation: 4 };
    const connectionPhases = [
      'request-headers-start',
      'request-headers-end',
      'request-failed',
      'connection-write-stalled'
    ];
    for (const phase of connectionPhases) {
      boundary.nativeEvents.push({
        timeMs: 1_786_199_367_264,
        operation: 'request',
        phase,
        connectionId: '5e6f70',
        source: 'anonymous',
        lane: 'media',
        headers: { Cookie: secret },
        url: `https://private.test/${secret}`
      });
    }
    boundary.nativeEvents.push({
      timeMs: 1_786_199_367_265,
      ...transition,
      phase: 'intent'
    });
    boundary.nativeEvents.push({
      timeMs: 1_786_199_367_267,
      operation: 'request',
      phase: 'connection-acquired',
      generation: 3,
      source: 'nodeseek',
      lane: 'media',
      method: 'GET',
      callId: '1a2b3c',
      imageTraceId: 'trace-43',
      imageSessionId: 'session-native-91827',
      mediaRef: 'media-43',
      imageConsumer: 'svg-probe',
      clientId: '2b3c4d',
      poolId: '3c4d5e',
      dispatcherId: '4d5e6f',
      connectionId: '5e6f70',
      socketLocalPort: 41022,
      elapsedMs: 43,
      queuedCount: 0,
      runningCount: 1,
      addressFamily: 'ipv4',
      protocol: 'h2',
      url: `https://nodeseek.com/private?token=${secret}`,
      ip: '203.0.113.42',
      cookie: `session=${secret}`,
      message: secret
    });
    for (const [index, socketLocalPort] of [1, 65535, -1, 0, 65536, 1.5, '443', null, NaN, Infinity].entries()) {
      boundary.nativeEvents.push({
        timeMs: 1_786_199_367_280 + index,
        operation: 'request',
        phase: 'connection-acquired',
        socketLocalPort
      });
    }
    boundary.nativeEvents.push({
      timeMs: 1_786_199_367_268,
      ...transition,
      phase: 'publish',
      dispatcherId: '6f7081',
      forumPoolId: '708192',
      mediaPoolId: '8192a3',
      imageClientId: '92a3b4'
    });
    boundary.nativeEvents.push({
      timeMs: 1_786_199_367_269,
      ...rotation,
      phase: 'drain',
      generation: 3,
      queuedCount: 0,
      runningCount: 0,
      leaseCount: 0,
      cronetActiveCount: 1
    });
    boundary.nativeEvents.push({
      timeMs: 1_786_199_367_270,
      ...transition,
      phase: 'finish',
      outcome: 'retired'
    });
    const cookieEvidence = {
      cookieCount: 2,
      cookieResult: 'applied',
      requestCookieEpoch: 2,
      cookieKind: 'login',
      cookieAction: 'delete',
      hasLoginCookie: false,
      cookieEndpoint: 'site-config',
      loginCookieCount: 2,
      storedLoginCookieCount: 1,
      isLoginCookieCurrent: false,
      hasCfClearance: true,
      hasDiscoursePresent: false,
      hasStoredCfClearance: true,
      isCfClearanceCurrent: false,
      cfClearanceCount: 3,
      storedCfClearanceCount: 2,
      cfClearanceDistinctCount: 2,
      storedCfClearanceDistinctCount: 1,
      cfClearancePartitionedCount: 1,
      cfClearanceUnpartitionedCount: 2,
      cfClearanceInfoResult: 'success',
      didCfClearanceChange: true,
      userAgentHash: '0123abcd'
    };
    boundary.nativeEvents.push({
      timeMs: 1_786_199_367_271,
      operation: 'cookie-response',
      phase: 'finish',
      source: 'linuxdo',
      traceId: 'trace-42',
      ...cookieEvidence,
      cookieRevision: 7,
      cookieEpoch: 3,
      cookieWriteSequence: 5,
      cookieLifetime: 'expired',
      cookieAccepted: 'accepted',
      cookie: secret,
      cookieHash: secret,
      cfClearanceHash: '1234abcd',
      cfClearanceValues: [secret],
      headers: { 'Set-Cookie': secret },
      url: `https://linux.do/private?${secret}`
    });
    appendDiagnosticEvent({
      ...fileEvent,
      time: new Date(1_786_199_367_300).toISOString(),
      sequence: 'later-js-event'
    });

    await exportDiagnosticLog(metadata);

    const exported = boundary.shared[0].content;
    expectExcludes(exported, 'cookieHash', 'cfClearanceHash');
    const [, , summary, ...events] = exportedEvents();
    expect(summary.checkedInCurrentProcess).toBe(false);
    expect(events.slice(0, connectionPhases.length).map((event) => event.nativePhase)).toEqual(connectionPhases);
    expect(events.find((event) => event.traceId === 'trace-43')).toMatchObject({
      type: 'native-read-network',
      nativePhase: 'connection-acquired',
      appSessionId: 'session-native-91827',
      mediaRef: 'media-43',
      imageConsumer: 'svg-probe',
      generation: 3,
      addressFamily: 'ipv4',
      networkProtocol: 'h2'
    });
    expect(events.find((event) => event.operation === 'cookie-response')).toMatchObject(cookieEvidence);
    expect(events.flatMap((event) => event.socketLocalPort ?? []).sort((a, b) => Number(a) - Number(b))).toEqual([
      1, 41022, 65535
    ]);
    expect(
      events.filter((event) => event.operation === 'rotate-read-runtime' || event.sequence === 'later-js-event')
    ).toMatchObject([
      { traceId: 'trace-42', phase: 'intent' },
      { traceId: 'trace-42', phase: 'apply', nativePhase: 'publish', forumPoolId: '708192', mediaPoolId: '8192a3' },
      { traceId: 'trace-42', phase: 'apply', nativePhase: 'drain', cronetActiveCount: 1 },
      { traceId: 'trace-42', phase: 'finish', nativePhase: 'finish' },
      { sequence: 'later-js-event' }
    ]);
    expect(exported).not.toContain(secret);
    expect(exported).not.toContain('203.0.113.42');
  });

  it('installs one global JS error handler that records before delegating', async () => {
    let persistedBeforeDelegate = false;
    const originalHandler = vi.fn(() => {
      persistedBeforeDelegate = [...boundary.files.entries()].some(
        ([uri, bytes]) => uri.endsWith('.jsonl') && new TextDecoder().decode(bytes).includes('"operation":"js-error"')
      );
    });
    let installedHandler: ((error: unknown, isFatal?: boolean) => void) | undefined;
    const setGlobalHandler = vi.fn((handler: typeof installedHandler) => {
      installedHandler = handler;
    });
    Object.defineProperty(globalThis, 'ErrorUtils', {
      configurable: true,
      value: {
        getGlobalHandler: () => installedHandler || originalHandler,
        setGlobalHandler
      }
    });

    initializeDiagnosticFileLogging();
    initializeDiagnosticFileLogging();
    installedHandler?.(new Error('boom'), true);
    await exportDiagnosticLog(metadata);

    expect(setGlobalHandler).toHaveBeenCalledTimes(1);
    expect(originalHandler).toHaveBeenCalledWith(expect.any(Error), true);
    expect(persistedBeforeDelegate).toBe(true);
    expect(boundary.shared[0].content).toContain('"operation":"js-error"');
    Reflect.deleteProperty(globalThis, 'ErrorUtils');
  });
});

describe('diagnostic export leases', () => {
  it('shares the diagnostic bytes only after the file write finishes', async () => {
    const pending = Promise.withResolvers<void>();
    const originalWrite = File.prototype.write;
    const write = vi.spyOn(File.prototype, 'write').mockImplementationOnce(async function (this: File, ...args) {
      await pending.promise;
      await originalWrite.apply(this, args);
    });
    const exporting = exportDiagnosticLog(metadata);
    try {
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      expect(boundary.shared).toHaveLength(0);
    } finally {
      pending.resolve();
      await exporting;
      write.mockRestore();
    }
    expect(boundary.shared).toHaveLength(1);
    expect(boundary.shared[0].content).toContain('"type":"diagnostic-metadata"');
  });
  it('rejects a failed export write and removes the partial file before sharing', async () => {
    boundary.failWrites = true;
    await expect(exportDiagnosticLog(metadata)).rejects.toThrow('disk full');
    expect(boundary.shared).toHaveLength(0);
    expect([...boundary.files.keys()].filter((uri) => uri.endsWith('.txt'))).toEqual([]);
  });

  it('keeps the original receiver-readable file when exclusive creation finds an existing export', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const randomSequence = boundary.randomSequence;
    try {
      const first = await createDiagnosticExport('original');
      boundary.randomSequence = randomSequence;
      await expect(createDiagnosticExport('replacement')).rejects.toThrow('already exists');
      expect(new TextDecoder().decode(boundary.files.get(first.uri))).toBe('original');
    } finally {
      clock.mockRestore();
    }
  });

  it.each([1720000000000, 86400000, 0])(
    'retains fresh files for 24 hours while pruning expired files only at %d',
    (now) => {
      const prefix = 'file:///documents/diagnostic-exports/';
      const expired = `${prefix}diagnostic-${now - 86400000}-1.txt`;
      const fresh = `${prefix}diagnostic-${now - 86399999}-2.txt`;
      boundary.files.set(expired, new Uint8Array([1]));
      boundary.files.set(fresh, new Uint8Array([2]));
      pruneDiagnosticExports(now);
      expect(boundary.files.has(expired)).toBe(false);
      expect(boundary.files.has(fresh)).toBe(true);
    }
  );

  it('rejects a full 32-file lease budget without deleting receiver-readable files', async () => {
    const now = Date.now();
    for (let index = 0; index < 32; index++) {
      boundary.files.set(`file:///documents/diagnostic-exports/diagnostic-${now}-${index}.txt`, new Uint8Array([1]));
    }
    await expect(createDiagnosticExport('next')).rejects.toThrow('保留空间已满');
    expect(boundary.files.size).toBe(32);
  });

  it('admits one concurrent export when only one fits in the remaining byte budget', async () => {
    const existing = new Uint8Array([1]);
    Object.defineProperty(existing, 'byteLength', { value: 128 * 1024 * 1024 - 5 });
    boundary.files.set(`file:///documents/diagnostic-exports/diagnostic-${Date.now()}-0.txt`, existing);

    const results = await Promise.allSettled([createDiagnosticExport('first'), createDiagnosticExport('other')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringContaining('保留空间已满') })
    });
    expect(boundary.files.size).toBe(2);
  });
  it('retains the file when the chooser rejects after sharing has been invoked', async () => {
    boundary.sharingRejects = true;
    await expect(exportDiagnosticLog(metadata)).rejects.toThrow('chooser failed');
    expect(boundary.shared).toHaveLength(1);
    expect(boundary.files.has(boundary.shared[0].uri)).toBe(true);
  });

  it('removes the diagnostic copy when the native chooser confirms it never opened', async () => {
    const Sharing = await import('expo-sharing');
    const failure = Object.assign(new Error('chooser did not open'), { code: 'ERR_SHARING_NOT_STARTED' });
    vi.mocked(Sharing.shareAsync).mockRejectedValueOnce(failure);

    await expect(exportDiagnosticLog(metadata)).rejects.toBe(failure);
    expect([...boundary.files.keys()].filter((uri) => uri.endsWith('.txt'))).toEqual([]);

    await exportDiagnosticLog(metadata);
    expect(boundary.shared).toHaveLength(1);
    expect(boundary.files.has(boundary.shared[0].uri)).toBe(true);
  });

  it.each([new Error('synchronous chooser failure'), 0])(
    'retains the handed-off file when sharing synchronously throws %s',
    async (failure) => {
      const Sharing = await import('expo-sharing');
      const share = vi.mocked(Sharing.shareAsync);
      const originalShare = share.getMockImplementation();
      let sharedUri: string | undefined;
      share.mockImplementationOnce((uri) => {
        sharedUri = uri;
        throw failure;
      });
      try {
        await expect(exportDiagnosticLog(metadata)).rejects.toBe(failure);
        expect([...boundary.files.keys()].filter((uri) => uri.endsWith('.txt'))).toEqual([sharedUri]);
        expect(boundary.files.get(sharedUri || '')?.byteLength).toBeGreaterThan(0);
      } finally {
        share.mockReset();
        if (originalShare) share.mockImplementation(originalShare);
      }
    }
  );

  it('installs startup diagnostics without scanning or deleting retained exports', async () => {
    vi.resetModules();
    const expired = `file:///documents/diagnostic-exports/diagnostic-${Date.now() - 86400000}-old.txt`;
    boundary.files.set(expired, new Uint8Array([1]));
    boundary.failDeletes = true;
    const freshStore = await import('./diagnosticFileStore');
    freshStore.initializeDiagnosticFileLogging();
    expect(boundary.directoryListCount).toBe(0);
    expect(boundary.files.has(expired)).toBe(true);
    await Promise.resolve();
    const current = new File(Paths.cache, 'forum-reader-diagnostic-current.jsonl');
    expect(current.exists).toBe(true);
    expect(await current.text()).toContain('"operation":"startup"');
    const freshDiagnostics = await import('./diagnostics');
    freshDiagnostics.setDiagnosticWriter(null);
  });
});
