import { sourceCatalog, type Source } from '@/domain/forum/sourceCatalog';
import { forumConnectivityResponse } from '@/domain/network/forumConnectivity';
import { beginDiagnosticTrace, finishDiagnosticTrace, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { FORUM_READ_COOKIE_POLICY_HEADER } from '@/platform/network/browserFetchIntent';
import {
  canContainCloudflareChallengePage,
  isCloudflareChallengeResponse
} from '@/platform/network/cloudflareChallenge';
import { DEFAULT_REQUEST_TIMEOUT_MS, withAbortableTimeout, type Fetcher } from '@/platform/network/request';
import { isNodeSeekChallengeResponse } from '@/sources/nodeseek/protocol';

export async function checkForumConnectivity(source: Source, fetcher: Fetcher, signal: AbortSignal) {
  const url = new URL(sourceCatalog[source].baseUrl);
  const started = performance.now();
  const trace = beginDiagnosticTrace('network', 'test', { source });
  let receivedHttp = false;
  try {
    const { response, challenge } = await withAbortableTimeout(
      async (signal) => {
        const response = await withDiagnosticFetcher(trace, fetcher)(url.href, {
          credentials: 'omit',
          headers: {
            Accept: 'text/html',
            'Cache-Control': 'no-cache, no-store',
            [FORUM_READ_COOKIE_POLICY_HEADER]: 'omit'
          },
          signal
        });
        // Even a verification page or HTTP error establishes a working transport.
        receivedHttp = response.status >= 100 && response.status < 600;
        let challenge = isCloudflareChallengeResponse(response);
        if (!challenge && canContainCloudflareChallengePage(response.headers)) {
          const html = await response.text();
          challenge =
            source === 'nodeseek'
              ? isNodeSeekChallengeResponse(response, html, url.href)
              : isCloudflareChallengeResponse({
                  status: response.status,
                  headers: response.headers,
                  url: response.url || url.href,
                  bodyText: html.slice(0, 65536)
                });
        }
        return { response, challenge };
      },
      { signal, timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }
    );
    const destination = new URL(response.url || url.href);
    const onSite =
      destination.protocol === 'https:' &&
      destination.hostname.replace(/^www[.]/, '') === url.hostname.replace(/^www[.]/, '');
    const { outcome, reason, message } = forumConnectivityResponse(
      source,
      response.status,
      !onSite ? 'invalid_response' : challenge ? 'verification_required' : undefined
    );
    const latencyMs = Math.round(performance.now() - started);
    finishDiagnosticTrace(trace, outcome, { source, status: response.status, latencyMs, reason });
    return {
      message,
      latencyMs,
      outcome,
      transportFailed: !receivedHttp
    } as const;
  } catch (error) {
    const reason = normalizeDiagnosticReason(error);
    const latencyMs = Math.round(performance.now() - started);
    finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', { source, reason, latencyMs });
    return {
      message: reason === 'timeout' ? '连接超时' : '连接失败',
      latencyMs,
      outcome: 'failure',
      transportFailed: !receivedHttp
    } as const;
  }
}
