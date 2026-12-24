import {
  beginDiagnosticTrace,
  diagnosticTraceForRequest,
  diagnosticRequestFields,
  finishDiagnosticTrace,
  markDiagnosticStage
} from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import type { cloudflareChallengeDiagnostics } from '@/platform/network/cloudflareChallenge';
import { cancelRequestTimeoutForFallback, type Fetcher } from '@/platform/network/request';

type DirectFailure =
  | { source: 'nodeseek'; reason: DiagnosticReason; evidence?: { status: number } }
  | { source: 'linuxdo'; reason: 'verification_required'; evidence: ReturnType<typeof cloudflareChallengeDiagnostics> }
  | { source: 'linuxdo'; reason: 'network_error' | 'timeout'; evidence?: never };

// The site has already authorized this read. The browser now owns the deadline,
// while an inherited trace still belongs to the caller.
export async function fetchWebViewFallback(
  fetcher: Fetcher,
  url: string,
  init: RequestInit | undefined,
  { source, reason, evidence }: DirectFailure
) {
  const interrupted = source === 'linuxdo' && reason !== 'verification_required';
  const origin = { source, ...(interrupted && reason === 'network_error' ? { owner: 'account' as const } : {}) };
  const browser = { ...origin, channel: 'webview' } as const;
  const request = diagnosticRequestFields(init);
  const parent = diagnosticTraceForRequest(init);
  const trace =
    parent ??
    beginDiagnosticTrace('source', 'transport-fallback', {
      ...origin,
      reason,
      ...(interrupted && { channel: 'direct' })
    });
  markDiagnosticStage(trace, 'transport', {
    ...origin,
    ...request,
    channel: 'direct',
    state: 'fallback',
    reason,
    ...evidence
  });
  if (interrupted) markDiagnosticStage(trace, 'transport', { ...browser, ...request, state: 'start' });
  try {
    cancelRequestTimeoutForFallback(init);
    const response = await fetcher(url, init);
    markDiagnosticStage(trace, 'transport', { ...browser, ...request, state: 'finish', status: response.status });
    if (!parent) {
      finishDiagnosticTrace(trace, response.ok ? 'success' : 'failure', {
        ...browser,
        ...(response.ok ? {} : { reason: 'http_error' })
      });
    }
    return response;
  } catch (error) {
    const cause = normalizeDiagnosticReason(error);
    markDiagnosticStage(trace, 'transport', { ...browser, ...request, state: 'failure', reason: cause });
    if (!parent)
      finishDiagnosticTrace(trace, cause === 'canceled' ? 'canceled' : 'failure', { ...browser, reason: cause });
    throw error;
  }
}
