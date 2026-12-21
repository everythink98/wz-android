import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import type { Source, SourceErrors } from '@/domain/forum/models';
import { RequestCanceledError, withAbortableTimeout } from '@/platform/network/request';
import { markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { sourceErrorFromUnknown } from './sourceErrors';

export const AGGREGATE_SOURCE_BUDGET_MS = 5_000;
export const READ_PREPARATION_BUDGET_MS = 10_000;

export type ReadPreparation = {
  deadline: number;
  beforeRequest?: () => Promise<void>;
};

export function prepareReadUserAgent(
  source: Source,
  operation: 'feed' | 'categories',
  nodeSeekUserAgent: string | undefined,
  linuxDoUserAgent?: string
) {
  if (source === 'v2ex' || (source === 'yaohuo' && operation === 'categories')) return;
  if (source === 'nodeseek' && nodeSeekUserAgent?.trim()) return;
  if (source === 'linuxdo' && linuxDoUserAgent?.trim()) return;
  return (signal: AbortSignal) => resolveWebViewUserAgent(undefined, signal);
}

export async function readWithinAggregateSourceBudget<T>(
  source: Source,
  parentSignal: AbortSignal | undefined,
  read: (signal: AbortSignal) => Promise<T>,
  {
    prepare,
    preparation,
    trace,
    timeoutMs = AGGREGATE_SOURCE_BUDGET_MS
  }: {
    prepare?: (signal: AbortSignal) => Promise<unknown>;
    preparation?: ReadPreparation;
    trace?: DiagnosticTrace;
    timeoutMs?: number;
  } = {}
) {
  if (parentSignal?.aborted) {
    return Promise.reject(new RequestCanceledError());
  }
  if (prepare || preparation?.beforeRequest) {
    const startedAt = Date.now();
    const remaining = (preparation?.deadline ?? startedAt + READ_PREPARATION_BUDGET_MS) - startedAt;
    const timeoutError = () =>
      Object.assign(new Error('读取准备超时，请重试'), { source, reason: 'preparation_timeout', retryable: true });
    if (trace) markDiagnosticStage(trace, 'guard', { source, state: 'pending', timeoutMs: Math.max(0, remaining) });
    try {
      if (remaining <= 0) throw timeoutError();
      await withAbortableTimeout(
        async (signal) => {
          if (signal.aborted) throw new RequestCanceledError();
          await preparation?.beforeRequest?.();
          if (signal.aborted) throw new RequestCanceledError();
          if (trace)
            markDiagnosticStage(trace, 'guard', { source, state: 'network-ready', latencyMs: Date.now() - startedAt });
          await prepare?.(signal);
          if (signal.aborted) throw new RequestCanceledError();
        },
        { signal: parentSignal, timeoutMs: remaining, timeoutError }
      );
      if (trace) markDiagnosticStage(trace, 'guard', { source, state: 'ready', latencyMs: Date.now() - startedAt });
    } catch (error) {
      if (trace)
        markDiagnosticStage(trace, 'guard', {
          source,
          state: 'failure',
          reason: normalizeDiagnosticReason(error),
          latencyMs: Date.now() - startedAt
        });
      throw error;
    }
  }
  if (parentSignal?.aborted) throw new RequestCanceledError();
  if (trace) markDiagnosticStage(trace, 'transport', { source, state: 'start', timeoutMs });
  return withAbortableTimeout(
    (signal) => {
      if (signal.aborted) throw new RequestCanceledError();
      return read(signal);
    },
    {
      signal: parentSignal,
      timeoutMs,
      canceledError: () => new RequestCanceledError(),
      timeoutError: () =>
        Object.assign(new Error(`${source} 聚合读取超过 ${timeoutMs / 1_000} 秒`), {
          source,
          reason: 'aggregate_timeout'
        })
    }
  );
}

export function collectSourceResults<T extends { errors?: SourceErrors }>(
  results: PromiseSettledResult<T>[],
  sources: readonly Source[]
) {
  const errors: SourceErrors = {};
  const fulfilled: T[] = [];
  const facts = { droppedCount: 0, partialErrorCount: 0, missingFloorCount: 0, hasRepeatedCursor: false };
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      errors[sources[index]] = sourceErrorFromUnknown(sources[index], result.reason);
      facts.partialErrorCount += 1;
      return;
    }
    fulfilled.push(result.value);
    Object.assign(errors, result.value.errors);
    const summary = sourceDiagnosticSummary(result.value);
    facts.droppedCount += summary?.droppedCount || 0;
    facts.partialErrorCount += (summary?.partialErrorCount || 0) + Object.keys(result.value.errors || {}).length;
    facts.missingFloorCount += summary?.missingFloorCount || 0;
    facts.hasRepeatedCursor ||= summary?.hasRepeatedCursor === true;
  });
  return { errors, facts, fulfilled };
}

export function unsupportedSourceRead(_source: never): never {
  throw new Error('来源不支持');
}

export function unavailableSourceRead(source: Source) {
  return Promise.reject(
    Object.assign(new Error(`${source} 凭据暂不可用`), {
      source,
      reason: 'credential_unavailable'
    })
  );
}

const useSyncRequire = typeof require === 'function' && !(typeof process !== 'undefined' && process.env?.VITEST);

export function lazyModule<T>(sync: () => unknown, asyncLoad: () => Promise<T>): () => Promise<T> {
  return useSyncRequire ? () => Promise.resolve(sync() as T) : asyncLoad;
}
