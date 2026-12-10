import type { ReadingBatch } from '@/platform/query/discourseReadingRuntime';
import { withRequestBeforeSend, type Fetcher, RequestCanceledError } from '@/platform/network/request';
import { withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { getLinuxDoCsrfToken, runLinuxDoAction } from '@/sources/linuxdo/actionClient';

type ReadingCsrfState =
  | { kind: 'empty' }
  | { kind: 'ready'; identity: string; agent: string; token: string }
  | { kind: 'pending'; identity: string; agent: string; signal: AbortSignal; token: Promise<string> };

type ReadingDeliveryState =
  { kind: 'preparing'; attempt: 'initial' | 'csrf-refresh' } | { kind: 'posting'; attempt: 'initial' | 'csrf-refresh' };

export function createLinuxDoReadingSender({
  fetcher,
  scope,
  userAgent
}: {
  fetcher: Fetcher;
  scope: () => string | null;
  userAgent: () => string;
}) {
  let csrf: ReadingCsrfState = { kind: 'empty' };
  return async (
    batch: ReadingBatch,
    identity: string,
    signal: AbortSignal,
    trace?: DiagnosticTrace,
    recovering = false,
    beforePost?: () => void
  ) => {
    if (recovering) csrf = { kind: 'empty' };
    const agent = userAgent();
    const assertCurrent = () => {
      if (signal.aborted || scope() !== identity || userAgent() !== agent) throw new RequestCanceledError();
    };
    const guardedFetcher = withRequestBeforeSend(fetcher, assertCurrent);
    const intent = { owner: 'write', priority: 'background' } as const;
    const token = async () => {
      assertCurrent();
      if (
        csrf.kind !== 'empty' &&
        csrf.identity === identity &&
        csrf.agent === agent &&
        (csrf.kind === 'ready' || csrf.signal === signal)
      )
        return csrf.token;
      const promise = getLinuxDoCsrfToken({
        fetcher: trace ? withDiagnosticFetcher(trace, guardedFetcher) : guardedFetcher,
        signal,
        userAgent: agent,
        browserFetchIntent: intent
      });
      csrf = { kind: 'pending', identity, agent, signal, token: promise };
      try {
        const value = await promise;
        if (csrf.kind === 'pending' && csrf.token === promise) csrf = { kind: 'ready', identity, agent, token: value };
        return value;
      } catch (error) {
        if (csrf.kind === 'pending' && csrf.token === promise) csrf = { kind: 'empty' };
        throw error;
      }
    };
    const body = new URLSearchParams({ topic_id: batch.topicId, topic_time: String(batch.topicTime) });
    for (const [floor, milliseconds] of Object.entries(batch.timings))
      body.set(`timings[${floor}]`, String(milliseconds));
    const delivery: { state: ReadingDeliveryState } = { state: { kind: 'preparing', attempt: 'initial' } };
    while (true) {
      try {
        const csrfToken = await token();
        assertCurrent();
        await runLinuxDoAction({
          request: {
            method: 'POST',
            path: '/topics/timings',
            body: body.toString(),
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'X-SILENCE-LOGGER': 'true',
              'Discourse-Background': 'true'
            }
          },
          fetcher: withRequestBeforeSend(
            (input, init) => {
              delivery.state = { kind: 'posting', attempt: delivery.state.attempt };
              return fetcher(input, init);
            },
            () => {
              assertCurrent();
              beforePost?.();
            }
          ),
          signal,
          csrfToken,
          userAgent: agent,
          browserFetchIntent: intent,
          readingDiagnostics: trace ? { trace, topicId: batch.topicId } : undefined
        });
        return;
      } catch (error) {
        const failure = error as Error & { status?: number; safeToRetry?: boolean };
        if (
          delivery.state.attempt === 'initial' &&
          (failure.status === 400 || failure.status === 403) &&
          /csrf|authenticity[ _-]?token/i.test(failure.message)
        ) {
          csrf = { kind: 'empty' };
          delivery.state = { kind: 'preparing', attempt: 'csrf-refresh' };
          continue;
        }
        if (
          delivery.state.kind === 'preparing' &&
          !signal.aborted &&
          failure.status !== 401 &&
          failure.status !== 403 &&
          (failure as { reason?: string }).reason !== 'cloudflare'
        ) {
          Object.assign(failure, { safeToRetry: true });
        }
        throw error;
      }
    }
  };
}
