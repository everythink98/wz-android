import type { Source, SourceErrors } from '@/domain/forum/models';
import { RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { AGGREGATE_SOURCE_BUDGET_MS } from './readContract';
import { sourceErrorFromUnknown } from './sourceErrors';

export const READ_PREPARATION_BUDGET_MS = 10_000;

type BudgetOptions = {
  prepare?: (signal: AbortSignal) => Promise<unknown>;
  preparation?: { deadline: number; beforeRequest?: () => Promise<void> };
  trace?: DiagnosticTrace;
  timeoutMs?: number;
};

function requireActive(signal?: AbortSignal) {
  if (signal?.aborted) throw new RequestCanceledError();
}

// 网络就绪和站点身份共用准备期限，站点真正发起请求后再单独计时。
export async function readWithinAggregateSourceBudget<T>(
  source: Source,
  parent: AbortSignal | undefined,
  read: (signal: AbortSignal) => Promise<T>,
  { prepare, preparation, trace, timeoutMs = AGGREGATE_SOURCE_BUDGET_MS }: BudgetOptions = {}
): Promise<T> {
  requireActive(parent);
  const start = Date.now();
  if (prepare || preparation?.beforeRequest) {
    const timeoutError = () =>
      Object.assign(new Error('读取准备超时'), { source, reason: 'preparation_timeout', retryable: true });
    const remaining = (preparation?.deadline ?? start + READ_PREPARATION_BUDGET_MS) - start;
    try {
      if (remaining <= 0) throw timeoutError();
      await withAbortableTimeout(
        async (signal) => {
          if (preparation?.beforeRequest) {
            await preparation.beforeRequest();
            requireActive(signal);
            if (trace)
              markDiagnosticStage(trace, 'guard', { source, state: 'network-ready', latencyMs: Date.now() - start });
          }
          await prepare?.(signal);
        },
        { signal: parent, timeoutMs: remaining, timeoutError }
      );
    } catch (error) {
      if (trace)
        markDiagnosticStage(trace, 'guard', {
          source,
          reason: normalizeDiagnosticReason(error),
          latencyMs: Date.now() - start
        });
      throw error;
    }
  }
  requireActive(parent);
  const sent = Date.now();
  try {
    const value = await withAbortableTimeout(read, {
      signal: parent,
      timeoutMs,
      timeoutError: () =>
        Object.assign(new Error('来源读取超时'), { source, reason: 'aggregate_timeout', retryable: true })
    });
    if (trace) markDiagnosticStage(trace, 'transport', { source, state: 'success', latencyMs: Date.now() - sent });
    return value;
  } catch (error) {
    const reason = normalizeDiagnosticReason(error);
    if (trace)
      markDiagnosticStage(trace, 'transport', {
        source,
        state: parent?.aborted ? 'canceled' : reason === 'timeout' ? 'timeout' : 'failure',
        reason,
        latencyMs: Date.now() - sent
      });
    throw error;
  }
}

export function collectSourceResults<T extends { errors?: SourceErrors }>(
  results: PromiseSettledResult<T>[],
  sources: readonly Source[]
) {
  const errors: SourceErrors = {};
  const fulfilled: T[] = [];
  const facts = { droppedCount: 0, partialErrorCount: 0, missingFloorCount: 0, hasRepeatedCursor: false };
  results.forEach((result, i) => {
    const source = sources[i];
    if (result.status === 'rejected') {
      errors[source] = sourceErrorFromUnknown(source, result.reason);
      facts.partialErrorCount++;
      return;
    }
    fulfilled.push(result.value);
    const error = result.value.errors?.[source];
    if (error) errors[source] = error;
    const summary = sourceDiagnosticSummary(result.value);
    if (!summary) return;
    facts.droppedCount += summary.droppedCount;
    facts.partialErrorCount += summary.partialErrorCount;
    facts.missingFloorCount += summary.missingFloorCount;
    facts.hasRepeatedCursor ||= summary.hasRepeatedCursor;
  });
  return { fulfilled, errors, facts };
}

export function unsupportedSourceRead(_source: never): never {
  throw new Error('来源不支持');
}
