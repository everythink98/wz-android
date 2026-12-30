import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import type { Fetcher } from '@/platform/network/request';

import { TRACE_URL, DEADLINE_MS, BODY_LIMIT, MESSAGE_TYPE, probeScript } from '@/sources/verificationBrowserScripts';
type ProbeResult = 'success' | 'http-error' | 'network-error' | 'invalid-response' | 'timeout' | 'canceled';
type ProbeFailure =
  | 'none'
  | 'document-mismatch'
  | 'bridge-unavailable'
  | 'redirect'
  | 'oversize'
  | 'trace-format'
  | 'transport'
  | 'body-read'
  | 'http-status'
  | 'deadline'
  | 'canceled';
type ProbeCancelReason = 'check' | 'close' | 'navigation' | 'refresh' | 'background' | 'webview-error' | 'unmount';
type Protocol = 'http/1.0' | 'http/1.1' | 'h2' | 'h3' | 'unknown';
type Sample = {
  result: ProbeResult;
  failure: ProbeFailure;
  durationMs?: number;
  status?: number;
  ip?: string;
  protocol?: Protocol;
  family?: 'ipv4' | 'ipv6';
};

type ProbeCollection =
  | { phase: 'collecting'; native?: Sample; webView?: Sample; cancelReason?: ProbeCancelReason }
  | { phase: 'completed'; at: number; fields: DiagnosticFields };

function address(value: unknown): Pick<Sample, 'ip' | 'family'> | null {
  if (typeof value !== 'string' || value.length > 45) return null;
  if (
    /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value) &&
    value.split('.').every((part) => Number(part) <= 255)
  )
    return { ip: value, family: 'ipv4' };
  if (!value.includes(':') || !/^[\da-fA-F:.]+$/.test(value)) return null;
  try {
    return { ip: new URL(`http://[${value}]/`).hostname.toLowerCase(), family: 'ipv6' };
  } catch {
    return null;
  }
}

function protocol(value: unknown): Protocol | null {
  if (value === 'http/1.0' || value === 'http/1.1' || value === 'h2' || value === 'h3') return value;
  return value === 'http/2' ? 'h2' : value === 'http/3' ? 'h3' : null;
}

function traceSample(body: string, status: number): Sample {
  if (body.length > BODY_LIMIT) return { result: 'invalid-response', failure: 'oversize', status };
  const lines = body.split(/\r?\n/);
  const ips = lines.filter((line) => line.startsWith('ip='));
  const protocols = lines.filter((line) => line.startsWith('http='));
  const parsedAddress = ips.length === 1 ? address(ips[0].slice(3)) : null;
  const parsedProtocol = protocols.length === 1 ? protocol(protocols[0].slice(5)) : null;
  return parsedAddress && parsedProtocol
    ? { result: 'success', failure: 'none', status, ...parsedAddress, protocol: parsedProtocol }
    : { result: 'invalid-response', failure: 'trace-format', status };
}

export function startCloudflareEgressProbe({
  fetcher,
  injectJavaScript,
  parentTraceId,
  probeId,
  documentKey,
  userAgent
}: {
  fetcher: Fetcher;
  injectJavaScript: (script: string) => void;
  parentTraceId: string;
  probeId: string | number;
  documentKey: string;
  userAgent: string;
}) {
  const trace = beginDiagnosticTrace('network', 'egress-probe', { source: 'linuxdo', parentTraceId });
  const controller = new AbortController();
  let collection: ProbeCollection = { phase: 'collecting' };
  const { promise: settled, resolve: resolveSettled } = Promise.withResolvers<void>();
  const elapsed = () => Math.max(0, Math.min(1_000_000_000, Date.now() - trace.startedAt));
  const sampleFields = (prefix: 'Native' | 'WebView', sample?: Sample): DiagnosticFields =>
    sample
      ? ({
          [`probe${prefix}Result`]: sample.result,
          [`probe${prefix}Failure`]: sample.failure,
          [`probe${prefix}DurationMs`]: sample.durationMs,
          [`probe${prefix}Protocol`]: sample.protocol || 'unknown',
          [`probe${prefix}AddressFamily`]: sample.family || 'unknown',
          ...(sample.status === undefined ? {} : { [`probe${prefix}Status`]: sample.status })
        } as DiagnosticFields)
      : {};
  const fields = (): DiagnosticFields => {
    if (collection.phase === 'completed') return collection.fields;
    const { native, webView, cancelReason } = collection;
    return {
      ...sampleFields('Native', native),
      ...sampleFields('WebView', webView),
      ...(native?.result === 'success' && webView?.result === 'success'
        ? { isSameEgress: native.ip === webView.ip }
        : {}),
      ...(cancelReason ? { probeCancelReason: cancelReason } : {})
    };
  };
  const cancelWebView = () => {
    try {
      injectJavaScript(
        `(function(){var probe=window.__WZ_EGRESS_PROBE__;if(probe&&probe.id===${JSON.stringify(probeId)})probe.cancel();})();true;`
      );
    } catch {
      /* A disposed WebView must not affect verification. */
    }
  };
  const finish = () => {
    if (collection.phase !== 'collecting' || !collection.native || !collection.webView) return;
    const { native, webView } = collection;
    clearTimeout(timer);
    collection = { phase: 'completed', at: Date.now(), fields: fields() };
    resolveSettled();
    finishDiagnosticTrace(
      trace,
      native.result === 'success' && webView.result === 'success'
        ? 'success'
        : native.result === 'canceled' || webView.result === 'canceled'
          ? 'canceled'
          : 'partial',
      {
        source: 'linuxdo',
        parentTraceId,
        ...collection.fields
      }
    );
  };
  const abortCollection = (
    result: 'timeout' | 'canceled',
    failure: 'deadline' | 'canceled',
    cancelReason?: ProbeCancelReason
  ) => {
    if (collection.phase !== 'collecting') return;
    if (cancelReason) collection.cancelReason = cancelReason;
    const durationMs = elapsed();
    collection.native ||= { result, failure, durationMs };
    collection.webView ||= { result, failure, durationMs };
    controller.abort();
    cancelWebView();
    finish();
  };
  const timer = setTimeout(() => abortCollection('timeout', 'deadline'), DEADLINE_MS);
  void Promise.resolve()
    .then(async () => {
      if (controller.signal.aborted) return { result: 'canceled', failure: 'canceled' } as Sample;
      const response = await withDiagnosticFetcher(trace, fetcher)(TRACE_URL, {
        // RN's fetch polyfill appends a timestamp query for cache: no-store.
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        headers: { Accept: 'text/plain', 'Cache-Control': 'no-cache, no-store', 'User-Agent': userAgent },
        signal: controller.signal
      });
      if (response.url !== TRACE_URL || response.redirected)
        return { result: 'invalid-response', failure: 'redirect', status: response.status } as Sample;
      if (!response.ok) return { result: 'http-error', failure: 'http-status', status: response.status } as Sample;
      if (Number(response.headers.get('content-length')) > BODY_LIMIT)
        return { result: 'invalid-response', failure: 'oversize', status: response.status } as Sample;
      try {
        return traceSample(await response.text(), response.status);
      } catch {
        return { result: 'network-error', failure: 'body-read', status: response.status } as Sample;
      }
    })
    .catch((): Sample => ({ result: 'network-error', failure: 'transport' }))
    .then((sample) => {
      if (collection.phase !== 'collecting' || collection.native) return;
      collection.native = { ...sample, durationMs: elapsed() };
      finish();
    });
  try {
    injectJavaScript(probeScript(probeId, documentKey));
  } catch {
    collection.webView = { result: 'network-error', failure: 'bridge-unavailable', durationMs: elapsed() };
  }
  return {
    settled,
    snapshot() {
      return {
        traceId: trace.traceId,
        startedAt: trace.startedAt,
        ...(collection.phase === 'completed' ? { completedAt: collection.at } : {}),
        fields: { ...fields() }
      };
    },
    receive(data: unknown) {
      if (!data || typeof data !== 'object') return false;
      const input = data as Record<string, unknown>;
      if (input.type !== MESSAGE_TYPE || input.id !== probeId || input.documentKey !== documentKey) return false;
      if (collection.phase !== 'collecting' || collection.webView) return true;
      const status =
        typeof input.status === 'number' && Number.isInteger(input.status) && input.status >= 100 && input.status <= 599
          ? input.status
          : undefined;
      const parsedAddress = address(input.ip);
      const parsedProtocol = protocol(input.protocol);
      collection.webView =
        input.result === 'success' &&
        status !== undefined &&
        status >= 200 &&
        status < 300 &&
        parsedAddress &&
        parsedProtocol
          ? { result: 'success', failure: 'none', status, ...parsedAddress, protocol: parsedProtocol }
          : input.result === 'http-error' && status !== undefined && status >= 300
            ? { result: 'http-error', failure: 'http-status', status }
            : input.result === 'network-error'
              ? { result: 'network-error', failure: input.failure === 'body-read' ? 'body-read' : 'transport', status }
              : input.result === 'timeout' || input.result === 'canceled'
                ? { result: input.result, failure: input.result === 'timeout' ? 'deadline' : 'canceled' }
                : {
                    result: 'invalid-response',
                    status,
                    failure:
                      input.result === 'invalid-response' &&
                      (input.failure === 'document-mismatch' ||
                        input.failure === 'redirect' ||
                        input.failure === 'oversize')
                        ? input.failure
                        : 'trace-format'
                  };
      collection.webView.durationMs = elapsed();
      finish();
      return true;
    },
    cancel(reason?: ProbeCancelReason) {
      abortCollection('canceled', 'canceled', reason);
    }
  };
}
