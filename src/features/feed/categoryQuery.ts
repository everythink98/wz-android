import type { ForumReadPlan } from '@/domain/forum/readPlan';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { beginDiagnosticTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { forumQueryKeys } from '@/platform/query/serverState';
import type { ReadGateway } from '@/sources/readGateway';
import { siteReadVerificationRequired } from '@/sources/sourceErrors';

// The shared catalog and the selected Feed decide when they need this directory.
// Neither observer may automatically replay a challenged request.
export function categoryQuery(readGateway: Pick<ReadGateway, 'getCategories'>, plan: ForumReadPlan, active: boolean) {
  const { source } = plan;
  return {
    queryKey: forumQueryKeys.categories(plan),
    enabled: (query: { state: { error: unknown } }) =>
      active && plan.state === 'ready' && !siteReadVerificationRequired(source, query.state.error),
    ...(source === 'yaohuo' && plan.state === 'ready' && plan.lane === 'authenticated'
      ? { refetchOnReconnect: true }
      : {}),
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const trace = beginDiagnosticTrace('feed', 'categories', { source });
      try {
        const data = await readGateway.getCategories({ source, signal }, { plan, trace });
        const error = Object.values(data.errors || {}).find(Boolean);
        if (error) throw Object.assign(new Error(error.message), error);
        finishDiagnosticTrace(trace, 'success', { source, itemCount: data.items.length });
        return data;
      } catch (error) {
        finishDiagnosticTrace(trace, signal.aborted ? 'canceled' : 'failure', {
          source,
          reason: signal.aborted ? 'canceled' : normalizeDiagnosticReason(error)
        });
        throw error;
      }
    }
  };
}
