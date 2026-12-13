import type { Topic } from '@/domain/forum/models';

export function lastTopicPage<T extends Topic>(items: T[]) {
  return { items, errors: {}, hasMore: false as const, nextPage: null };
}

export function verificationRequiredPage(source: 'linuxdo' | 'nodeseek', message: string) {
  return {
    ...lastTopicPage([]),
    errors: { [source]: { kind: 'verification-required', message, verificationRequired: true } as const }
  };
}
