import { createTopicPageProjection, TopicMerge } from '@/domain/forum/feed';
import type { FeedResponse, FeedSource, Source, SourceErrors, Topic } from '@/domain/forum/models';
import { authenticatedReadAt, sameHomeAccess, sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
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

export function previewFeed(items: Topic[]) {
  return { phase: 'preview' as const, items, errors: {} };
}

export function retainFeedWindow(pages: readonly FeedResponse[], sources: readonly Source[]) {
  const { items, errors } = createFeedPageProjection()(pages, 'all');
  const retainedErrors: SourceErrors = {};
  for (const source of sources) if (errors[source]) retainedErrors[source] = errors[source];
  const cursor = pages.at(-1)?.nextCursor;
  const nextCursor =
    typeof cursor === 'object' && cursor?.kind === 'aggregate'
      ? { ...cursor, states: cursor.states.filter(({ source }) => sources.includes(source)) }
      : undefined;
  return {
    phase: 'joining' as const,
    sources,
    items: items.filter((item) => sources.includes(item.source)),
    errors: retainedErrors,
    nextCursor,
    aggregatePage: pages.at(-1)?.aggregatePage ?? pages.length
  };
}

type Preview = ReturnType<typeof previewFeed>;
type OpeningPage = Preview | ReturnType<typeof retainFeedWindow>;
export type FeedPage = FeedResponse & ({ phase?: undefined } | OpeningPage);

export function startFeed(publish: (page: Preview) => void, pending?: OpeningPage) {
  if (pending?.phase === 'joining') return pending;
  return { phase: 'preview' as const, items: pending?.items ?? [], publish };
}

// Only a confirmation in the same session can carry pagination. A preview
// can preserve row order, but has no settled provider positions to pass on.
export function carryFeed(
  pages: readonly FeedPage[],
  previous: readonly ForumReadPlan[],
  sites: readonly ForumReadPlan[]
) {
  const head = pages[0];
  if (!head) return;
  const retained: Source[] = [];
  let confirmed = head.phase !== 'preview' && previous.length === sites.length;
  for (const prior of previous) {
    const current = sites.find((site) => site.source === prior.source);
    if (!current || !(sameReadAccess(prior, current, 'all') || authenticatedReadAt(current, prior.sessionEpoch)))
      confirmed = false;
    if (prior.state !== 'ready' || !sameHomeAccess(prior, current)) continue;
    // Two accounts may finish in succession. The first addition is still pending.
    if (head.phase !== 'joining' || head.sources.includes(prior.source)) retained.push(prior.source);
  }
  if (!retained.length) return;
  const window = retainFeedWindow(pages, retained);
  if (window.items.length) return confirmed ? window : previewFeed(window.items);
}
