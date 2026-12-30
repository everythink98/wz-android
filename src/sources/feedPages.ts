import { createTopicPageProjection, TopicMerge } from '@/domain/forum/feed';
import { topicKey } from '@/domain/forum/entityKeys';
import type { FeedResponse, FeedSource, Source, SourceErrors } from '@/domain/forum/models';
import { applyFeedTopicUpdate } from '@/sources/linuxdo/feedReadingEvidence';

export function feedSourceErrors(pages: readonly FeedResponse[]) {
  const errors: SourceErrors = {};
  for (const page of pages) {
    // A buffered item can predate a failure. Only another provider read can clear it.
    for (const source of page.validSources ?? []) delete errors[source];
    Object.assign(errors, page.errors);
  }
  return errors;
}

export function createFeedPageProjection() {
  const merge = createTopicPageProjection(true);
  return (pages: readonly FeedResponse[], source: FeedSource) => {
    let items = merge(pages.map((page) => page.items));
    if (pages.some((page) => page.topicUpdates?.length)) {
      const updated = new TopicMerge(items);
      for (const page of pages) {
        for (const change of page.topicUpdates ?? []) updated.update(change, applyFeedTopicUpdate);
      }
      items = updated.items;
    }
    if (source === 'all' && items.some((item) => item.pinned)) items = items.filter((item) => !item.pinned);
    return { items, errors: feedSourceErrors(pages) };
  };
}

// When a new aggregate includes a previously committed window, its first
// result represents all pages through this point. Later pages append normally.
export type FeedPage = FeedResponse & { throughPage?: number };
export function feedPageCount(pages: readonly FeedPage[]) {
  return pages.length + (pages[0]?.throughPage ?? 1) - 1;
}

export function retainFeedWindow(pages: readonly FeedPage[], retainedSources: readonly Source[]) {
  const { items, errors } = createFeedPageProjection()(pages, 'all');
  const retainedErrors: SourceErrors = {};
  for (const source of retainedSources) if (errors[source]) retainedErrors[source] = errors[source];
  const cursor = pages.at(-1)?.nextCursor;
  const nextCursor =
    typeof cursor === 'object' && cursor?.kind === 'aggregate'
      ? {
          ...cursor,
          states: cursor.states.filter(({ source }) => retainedSources.includes(source)),
          pinnedKeys: cursor.pinnedKeys.filter((key) =>
            retainedSources.some((source) => key.startsWith(topicKey({ source, id: '' })))
          )
        }
      : undefined;
  return {
    retainedSources,
    items: items.filter((item) => retainedSources.includes(item.source)),
    errors: retainedErrors,
    nextCursor,
    throughPage: feedPageCount(pages)
  };
}

export type RetainedFeedWindow = ReturnType<typeof retainFeedWindow>;
