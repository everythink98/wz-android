import type { FeedResponse, Source } from '@/domain/forum/models';

export type FeedRefreshOrigin = 'pull' | 'foreground' | { retry: Source };
export type FeedAnchor = { key: string; offset: number };
type Request = { origin: FeedRefreshOrigin; anchor?: FeedAnchor };
type Focus = { phase: 'visible' | 'due' } | { phase: 'away'; since: number };

export function createFeedRefreshIntent() {
  let pending: Request | undefined;
  let landing: { anchor: FeedAnchor; page: FeedResponse } | undefined;
  let focus: Focus = { phase: 'visible' };
  return {
    begin(origin: FeedRefreshOrigin = 'pull') {
      landing = undefined;
      pending = { origin };
      return pending;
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
