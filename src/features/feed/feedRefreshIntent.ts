import type { FeedResponse, Source } from '@/domain/forum/models';
import type { TopicListItemStateIndex } from '@/domain/forum/topicListItemState';

type Origin = 'pull' | 'foreground' | { retry: Source };
export type FeedAnchor = { key: string; offset: number };
type PageReading = { page: FeedResponse; reading: TopicListItemStateIndex['reading'] };
type Request = { origin: Origin; anchor?: FeedAnchor; original?: PageReading };
type Focus = { phase: 'visible' | 'due' } | { phase: 'away'; since: number };

export function createFeedRefreshIntent() {
  let pending: Request | undefined;
  let landing: { anchor: FeedAnchor; page: FeedResponse } | undefined;
  let focus: Focus = { phase: 'visible' };
  return {
    begin(origin: Origin = 'pull', original?: PageReading) {
      landing = undefined;
      pending = { origin, original };
      return pending;
    },
    // A refresh can publish server reading evidence before it delivers the
    // replacement. Keep the old page's evidence even if the user changes
    // filter mid-request. Local history and favorites stay live.
    filterIndex(page: FeedResponse | undefined, current: TopicListItemStateIndex) {
      const original = pending?.original;
      return original && original.page === page && original.reading !== current.reading
        ? { ...current, reading: original.reading }
        : current;
    },
    owns: (request: Request) => request === pending,
    preserve(anchor: FeedAnchor) {
      if (pending) pending.anchor = anchor;
    },
    finished(request: Request, page?: FeedResponse) {
      if (request !== pending) return;
      if (request.anchor && page) landing = { anchor: request.anchor, page };
      pending = undefined;
    },
    takeAnchor(page?: FeedResponse) {
      if (!landing || landing.page !== page) return;
      const { anchor } = landing;
      landing = undefined;
      return anchor;
    },
    invalidate() {
      landing = undefined;
      pending = undefined;
    },
    get refreshing() {
      return !!pending;
    },
    get retrying() {
      return typeof pending?.origin === 'object' ? pending.origin.retry : undefined;
    },
    get automatic() {
      return pending?.origin === 'foreground';
    },
    focus(focused: boolean) {
      if (!focused && focus.phase !== 'away') focus = { phase: 'away', since: Date.now() };
      if (focused && focus.phase === 'away')
        focus = { phase: Date.now() - focus.since > 30 * 60_000 ? 'due' : 'visible' };
    },
    takeDueRefresh() {
      if (focus.phase !== 'due') return false;
      focus = { phase: 'visible' };
      return true;
    }
  };
}
