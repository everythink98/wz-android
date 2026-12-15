import { QueryClient } from '@tanstack/react-query';
import type { Source } from '@/domain/forum/models';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { initialForumSessionEpochs as scope } from '@/platform/query/sessionEpochs';
import { forumQueryKeys } from '@/platform/query/serverState';

export const sources = ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'] as const;
export const sourceSelection = (disabled?: Source) =>
  projectContentSourcePreferences(sources.map((source) => ({ source, enabled: source !== disabled })));
export const topicKey = (source: Source, topicId: string) => forumQueryKeys.topic({ source, topicId, scope });
export const feedKey = (enabledSourcesKey: string) => forumQueryKeys.feed({ source: 'all', scope, enabledSourcesKey });
export const sourceQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
