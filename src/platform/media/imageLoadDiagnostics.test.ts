import { beginImageObservation, observeImage, observingImage } from './imageObservation';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { normalizeNativeReadNetworkDiagnosticEvents } from '@/platform/diagnostics/nativeReadNetworkDiagnostics';
import { compatibleImageRequestIdentity } from './compatibleImageSources';
import { imageFailureKind, imageLoadDiagnosticAttempt } from './imageLoadDiagnostics';

vi.mock('react-native', () => ({ NativeModules: {} }));

afterEach(() => setDiagnosticWriter(null));

describe('image request diagnostic correlation', () => {
  it('connects a failed display, successful probe and retry without changing cache identity or exposing secrets', () => {
    const recordedEvents = captureDiagnosticEvents();
    const source = {
      uri: 'https://private.example/image?token=SECRET',
      cacheKey: 'original-key',
      headers: { Cookie: 'SECRET' }
    };
    const first = imageLoadDiagnosticAttempt(source, 'fresco');
    first.start();
    first.failed({ nativeEvent: { error: 'java.io.InterruptedIOException: executor rejected SECRET' } });
    first.canceled();
    const retry = imageLoadDiagnosticAttempt(source, 'fresco');
    retry.start();
    retry.loaded('disk');
    retry.displayed();
    retry.canceled();
    expect(first.source.uri).toBe(source.uri);
    expect(first.source).toMatchObject({ cacheKey: source.cacheKey });
    expect(compatibleImageRequestIdentity(first.source)).toBe(compatibleImageRequestIdentity(source));
    expect(compatibleImageRequestIdentity(retry.source)).toBe(compatibleImageRequestIdentity(source));
    const events = recordedEvents.slice();
    const failures = events.filter((event) => event.phase === 'finish' && event.outcome === 'failure');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      operation: 'image-load',
      imageConsumer: 'fresco',
      imageFailure: 'executor_rejected'
    });
    const success = events.find((event) => event.phase === 'finish' && event.outcome === 'success')!;
    expect(success.mediaRef).toBe(failures[0].mediaRef);
    expect(success.traceId).not.toBe(failures[0].traceId);
    const poster = imageLoadDiagnosticAttempt({ uri: 'file:///cache/private-poster.png' }, 'glide', source.uri);
    poster.start();
    poster.displayed();
    expect(recordedEvents.at(-1)!.mediaRef).toBe(failures[0].mediaRef);
    expect(JSON.stringify(recordedEvents)).not.toContain('private-poster');
    const probe = normalizeNativeReadNetworkDiagnosticEvents([
      {
        timeMs: Date.now(),
        operation: 'request',
        phase: 'response-headers',
        imageTraceId: first.source.headers!['X-WZ-Image-Trace'],
        imageSessionId: first.source.headers!['X-WZ-Image-Session'],
        mediaRef: first.source.headers!['X-WZ-Image-Ref'],
        imageConsumer: 'svg-probe',
        generation: 4,
        callId: 'abc123',
        status: 200,
        imageContentType: 'image',
        url: source.uri,
        cookie: 'SECRET',
        message: 'SECRET'
      }
    ]);
    expect(probe[0]).toMatchObject({
      traceId: failures[0].traceId,
      appSessionId: failures[0].appSessionId,
      mediaRef: failures[0].mediaRef,
      imageConsumer: 'svg-probe',
      generation: 4,
      status: 200
    });
    expect(JSON.stringify([...events, ...probe])).not.toMatch(/SECRET|private\.example|original-key/);
  });

  it.each([
    ['SocketTimeoutException: timeout', 'timeout'],
    ['Canceled', 'canceled'],
    ['HTTP status code 403', 'http_error'],
    ['Failed to decode image', 'decode_error'],
    ['SSLHandshakeException', 'tls_error'],
    ['UnknownHostException', 'dns_error'],
    ['IOException: broken pipe', 'network_error'],
    ['arbitrary private error', 'unknown']
  ])('classifies %s without recording its message', (message, expected) => {
    expect(imageFailureKind({ error: message })).toBe(expected);
  });
});

it('separates memory reuse, display and release without disclosing the image URL or reporting a transfer', async () => {
  const trace = beginImageObservation();
  try {
    const request = imageLoadDiagnosticAttempt({ uri: 'https://example.invalid/file?secret=token' }, 'glide');
    request.start();
    request.loaded('memory');
    request.displayed();
    request.canceled();
    const data = await trace.inspect();
    expect(data.network).toBe('unavailable');
    expect(data.events.map((e) => e.transition)).toEqual(['request', 'loaded', 'displayed', 'released']);
    expect(data.events[1].cache).toBe('memory');
    expect(JSON.stringify(data)).not.toContain('secret');
  } finally {
    trace.stop();
  }
});
it('bounds a single-image trace and protects the next owner from stale teardown', () => {
  const first = beginImageObservation();
  const second = beginImageObservation();
  first.stop();
  const owner = {};
  for (let i = 0; i < 300; i++) observeImage(owner, 'first#private', 'preview', 'mounted');
  observeImage(owner, 'other', 'body', 'failed');
  const data = second.stop();
  expect(observingImage()).toBe(false);
  expect(data.events).toHaveLength(256);
  expect(data.dropped).toBe(44);
  expect(data.events.at(-1)?.transition).toBe('mounted');
  expect(() => beginImageObservation('https://invalid.example')).toThrow();
});

it('correlates actual body bytes with the observed image in this session only', async () => {
  const { NativeModules } = await import('react-native');
  const watch = beginImageObservation();
  try {
    const request = imageLoadDiagnosticAttempt({ uri: 'https://example.invalid/photo' }, 'glide');
    request.start();
    const row = {
      timeMs: Date.now(),
      operation: 'request',
      phase: 'response-body-end',
      byteCount: 257,
      imageTraceId: request.nativeRequest!.traceId,
      imageSessionId: request.nativeRequest!.sessionId,
      mediaRef: request.source.headers!['X-WZ-Image-Ref']
    };
    NativeModules.NetworkProxyModule = {
      readNetworkDiagnosticEvents: async () => [
        row,
        { ...row, imageSessionId: 'session-old-old' },
        { ...row, imageTraceId: 'trace-999999' },
        { ...row, phase: 'response-headers' },
        { ...row, byteCount: 0 }
      ]
    };
    const result = await watch.inspect();
    expect(result.network).toBe('body-observed');
    expect(result.transfers).toEqual([expect.objectContaining({ byteCount: 257, traceId: row.imageTraceId })]);
  } finally {
    watch.stop();
    delete NativeModules.NetworkProxyModule;
  }
});
