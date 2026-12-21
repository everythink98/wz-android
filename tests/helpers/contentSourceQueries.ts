import { queryPlan, aggregateQueryPlan } from './readPlans';
import { QueryClient } from '@tanstack/react-query';
import type { Source } from '@/domain/forum/models';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { forumQueryKeys } from '@/platform/query/serverState';

export const sources = ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'] as const;
export const sourceSelection = (disabled?: Source) =>
  projectContentSourcePreferences(sources.map((source) => ({ source, enabled: source !== disabled })));
export const topicKey = (source: Source, topicId: string) => forumQueryKeys.topic(queryPlan(source, 'topic'), topicId);
export const feedKey = (enabledSources: readonly Source[]) =>
  forumQueryKeys.feed(aggregateQueryPlan('feed', enabledSources));
export const sourceQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
