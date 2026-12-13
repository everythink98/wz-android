import type { Topic } from '@/domain/forum/models';

type LinuxDoAiSearchStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'unavailable' | 'error';

export type LinuxDoAiSearchState = {
  status: LinuxDoAiSearchStatus;
  enabled: boolean;
  count: number;
  noExactMatches?: true;
  message?: string;
};

export function mergeLinuxDoAiTopics(standardTopics: Topic[], aiTopics: Topic[], enabled: boolean) {
  if (!enabled || !aiTopics.length) return standardTopics;
  // Only the short AI list needs an index. Consume each unmatched ID on its first appearance.
  const pending: Partial<Record<Topic['source'], Set<string>>> = Object.create(null);
  aiTopics.forEach(({ source, id }) => (pending[source] ??= new Set<string>()).add(String(id)));
  standardTopics.forEach(({ source, id }) => pending[source]?.delete(String(id)));
  return [...standardTopics, ...aiTopics.filter(({ source, id }) => pending[source]?.delete(String(id)))];
}

export function linuxDoAiFailureState(error: unknown): LinuxDoAiSearchState {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
  const status = Number(record.status ?? record.statusCode) || 0;
  if (status === 403 || status === 404) {
    return { status: 'unavailable', enabled: false, count: 0, message: '当前不可用' };
  }
  return { status: 'error', enabled: false, count: 0, message: 'AI 搜索失败，可重试' };
}
