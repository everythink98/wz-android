import { observeImage, observingImage } from './imageObservation';
import { useEffect, useMemo, useRef } from 'react';
import type { ImageURISource } from 'react-native';
import { createTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { diagnosticRef, type DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';

const TRACE_HEADER = 'X-WZ-Image-Trace';
const MEDIA_HEADER = 'X-WZ-Image-Ref';
const SESSION_HEADER = 'X-WZ-Image-Session';
const diagnosticHeaderNames = new Set([TRACE_HEADER, MEDIA_HEADER, SESSION_HEADER].map((name) => name.toLowerCase()));

export function isImageDiagnosticHeader(name: string) {
  return diagnosticHeaderNames.has(name.toLowerCase());
}

export function recordImageBudgetTimeout(requestIdentity: string, timeoutMs: number) {
  finishDiagnosticTrace(createTrace('media', 'image-budget'), 'failure', {
    mediaRef: diagnosticRef('media', requestIdentity.split('\u0000')[0].split('#')[0]),
    imageFailure: 'timeout',
    timeoutMs
  });
}

// Inspect locally, emit only this closed classification. Never persist the native message.
export function imageFailureKind(error: unknown): NonNullable<DiagnosticFields['imageFailure']> {
  const value = error as { nativeEvent?: { error?: unknown }; error?: unknown; message?: unknown } | null;
  const detail = typeof error === 'string' ? error : (value?.nativeEvent?.error ?? value?.error ?? value?.message);
  const message = typeof detail === 'string' ? detail.slice(0, 8192) : '';
  if (/executor rejected|RejectedExecutionException/i.test(message)) return 'executor_rejected';
  if (/timeout|timed out|deadline/i.test(message)) return 'timeout';
  if (/cancelled|canceled|aborted/i.test(message)) return 'canceled';
  if (/status code|http.*\b[45]\d\d\b/i.test(message)) return 'http_error';
  if (/decode|codec|bitmap|image format|invalid image|unsupported image/i.test(message)) return 'decode_error';
  if (/SSL|certificate|handshake/i.test(message)) return 'tls_error';
  if (/UnknownHost|Unable to resolve host/i.test(message)) return 'dns_error';
  if (/IOException|connection|socket|network/i.test(message)) return 'network_error';
  return 'unknown';
}

export function imageLoadDiagnosticAttempt(
  source: ImageURISource,
  imageConsumer: 'fresco' | 'glide',
  mediaUri = source.uri
) {
  const trace = createTrace('media', 'image-load');
  const fields = { mediaRef: diagnosticRef('media', mediaUri?.split('#')[0] || ''), imageConsumer };
  const sourceWithTrace = /^https?:\/\//i.test(source.uri || '')
    ? {
        ...source,
        headers: {
          ...source.headers,
          [TRACE_HEADER]: trace.traceId,
          [MEDIA_HEADER]: fields.mediaRef,
          [SESSION_HEADER]: trace.appSessionId
        }
      }
    : source;
  const observe = (transition: 'request' | 'loaded' | 'displayed' | 'failed' | 'released', cacheType?: string) =>
    observingImage() &&
    observeImage(trace, fields.mediaRef, imageConsumer, transition, {
      appSessionId: trace.appSessionId,
      traceId: trace.traceId,
      ...(cacheType === 'memory' || cacheType === 'disk' || cacheType === 'none' ? { cache: cacheType } : {})
    });
  return {
    nativeRequest: sourceWithTrace === source ? undefined : { sessionId: trace.appSessionId, traceId: trace.traceId },
    source: sourceWithTrace,
    start: () => {
      observe('request');
      markDiagnosticStage(trace, 'intent', fields);
    },
    loaded: (cacheType?: string) => {
      observe('loaded', cacheType);
      markDiagnosticStage(trace, 'parse', {
        ...fields,
        state: 'loaded',
        ...(cacheType === 'none' || cacheType === 'disk' || cacheType === 'memory' ? { cacheType } : {})
      });
    },
    displayed: () => {
      observe('displayed');
      finishDiagnosticTrace(trace, 'success', { ...fields, state: 'displayed' });
    },
    failed: (error: unknown) => {
      observe('failed');
      finishDiagnosticTrace(trace, 'failure', { ...fields, imageFailure: imageFailureKind(error) });
    },
    canceled: () => {
      observe('released');
      finishDiagnosticTrace(trace, 'canceled', { ...fields, imageFailure: 'canceled' });
    }
  };
}

const ignoreImageEvent = () => undefined;
const inactiveImageEvents = {
  nativeRequest: undefined,
  canceled: ignoreImageEvent,
  displayed: ignoreImageEvent,
  failed: ignoreImageEvent,
  loaded: ignoreImageEvent,
  start: ignoreImageEvent
};

function serializeCanonicalJsonValue(value: unknown): string | undefined {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return JSON.stringify(value);
  if (kind === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (kind !== 'object') return undefined;
  const withToJson = value as { toJSON?: () => unknown };
  if (typeof withToJson.toJSON === 'function') return serializeCanonicalJsonValue(withToJson.toJSON());
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeCanonicalJsonValue(item) ?? 'null').join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > 1) keys.sort();
  let result = '{';
  for (const key of keys) {
    const serialized = serializeCanonicalJsonValue(record[key]);
    if (serialized === undefined) continue;
    if (result.length > 1) result += ',';
    result += `${JSON.stringify(key)}:${serialized}`;
  }
  return result + '}';
}

export function useImageLoadDiagnostics(
  source: ImageURISource,
  attemptIdentity: string | number,
  imageConsumer: 'fresco' | 'glide',
  enabled = true,
  mediaUri = source.uri
) {
  // Native sources are JSON records. Equal values must not rotate the trace header and reload the image.
  const sourceKey = useMemo(() => (enabled ? (serializeCanonicalJsonValue(source) ?? null) : null), [enabled, source]);
  const stableSourceRef = useRef<{ key: string | null; snapshot: ImageURISource | null }>({
    key: null,
    snapshot: null
  });
  if (stableSourceRef.current.key !== sourceKey) {
    stableSourceRef.current = {
      key: sourceKey,
      snapshot: sourceKey === null ? null : (JSON.parse(sourceKey) as ImageURISource)
    };
  }
  const stableSource = stableSourceRef.current.snapshot;
  const diagnostic = useMemo(() => {
    void attemptIdentity;
    return stableSource ? imageLoadDiagnosticAttempt(stableSource, imageConsumer, mediaUri) : null;
  }, [attemptIdentity, imageConsumer, mediaUri, stableSource]);
  useEffect(() => {
    if (!diagnostic) return;
    diagnostic.start();
    return diagnostic.canceled;
  }, [diagnostic]);
  return useMemo(() => diagnostic ?? { ...inactiveImageEvents, source }, [diagnostic, source]);
}
