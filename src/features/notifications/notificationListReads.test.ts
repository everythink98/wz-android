import { describe, expect, it } from 'vitest';
import {
  createNotificationListReads,
  type NotificationListReadFilter,
  type NotificationSourceAccessCheck
} from './notificationListReads';
import { mergeRefreshedNotificationPages, refreshPage } from './notificationRefreshMerge';

describe('notification list read manager', () => {
  const aggregateFilter: NotificationListReadFilter = {
    source: 'all',
    categoryId: '',
    unreadOnly: false,
    queryKey: ['forum', 'all', 'notifications', 'list', { identityKey: 'ns:1|ld:2', unreadOnly: false }]
  };

  const accessFor = (
    identityKey: string,
    sessionEpoch = 0,
    overrides: Partial<NotificationSourceAccessCheck> = {}
  ) => ({
    focused: true,
    appFocused: true,
    ready: true,
    queryKey: aggregateFilter.queryKey,
    enabled: true,
    active: true,
    identityKey,
    sessionEpoch,
    ...overrides
  });

  function listReads() {
    const reads = createNotificationListReads();
    const linuxdo = { identityKey: 'linuxdo:2', sessionEpoch: 0 };
    const nodeseek = { identityKey: 'nodeseek:1', sessionEpoch: 0 };
    const aggregate = (requestedSources: ('linuxdo' | 'nodeseek')[], signal = new AbortController().signal) =>
      reads.beginQueryRead({
        mode: 'full-chain',
        signal,
        filter: aggregateFilter,
        requestedSources,
        sourceAuthorities: {
          ...(requestedSources.includes('linuxdo') && { linuxdo }),
          ...(requestedSources.includes('nodeseek') && { nodeseek })
        },
        cursor: {}
      });
    const retryLinuxDo = (pageIndex = 0, cursor?: string) =>
      reads.beginSourceRetry({ source: 'linuxdo', authority: linuxdo, filter: aggregateFilter, pageIndex, cursor });
    return { reads, aggregate, retryLinuxDo, linuxdo };
  }

  it('preserves linuxdo backfill commit ownership when a newer 60s aggregate poll skips linuxdo', () => {
    const { reads, retryLinuxDo, aggregate } = listReads();
    const backfill = retryLinuxDo();
    const poll = aggregate(['nodeseek']);

    expect(poll.seq).toBeGreaterThan(backfill.seq);
    expect(poll.requestedSources).toEqual(['nodeseek']);
    expect(backfill.signal.aborted).toBe(false);
    expect(reads.ownsSourceRead(backfill, 'linuxdo', accessFor('linuxdo:2'))).toBe(true);
    expect(reads.ownsSourceRead(poll, 'nodeseek', accessFor('nodeseek:1'))).toBe(true);
    expect(reads.ownsSourceRead(poll, 'linuxdo', accessFor('linuxdo:2'))).toBe(false);
  });

  it('supersedes an older read for the same source regardless of read kind and aborts older retries', () => {
    const { reads, retryLinuxDo, aggregate } = listReads();
    const olderAggregate = aggregate(['nodeseek', 'linuxdo']);
    const newerRetry = retryLinuxDo();

    expect(reads.ownsSourceRead(olderAggregate, 'nodeseek', accessFor('nodeseek:1'))).toBe(true);
    expect(reads.ownsSourceRead(olderAggregate, 'linuxdo', accessFor('linuxdo:2'))).toBe(false);
    expect(reads.ownsSourceRead(newerRetry, 'linuxdo', accessFor('linuxdo:2'))).toBe(true);

    const page = (nodeseek: string, linuxdo: string) => ({
      items: [],
      errors: {},
      hasMore: true,
      nextPage: { allCursors: { nodeseek, linuxdo } }
    });
    const committed = { pages: [page('old-ns', 'retried-ld')], pageParams: [{}] };
    const refresh = {
      pages: [
        { ...page('fresh-ns', 'old-ld'), [refreshPage]: { ticket: olderAggregate, retaining: new Set(), failures: {} } }
      ],
      pageParams: [{}]
    };
    expect(mergeRefreshedNotificationPages(committed, refresh, 'all', reads.newerSourceRetry)).toMatchObject({
      pages: [{ nextPage: { allCursors: { nodeseek: 'fresh-ns', linuxdo: 'retried-ld' } } }]
    });

    const newerRefresh = aggregate(['nodeseek', 'linuxdo']);

    expect(newerRetry.signal.aborted).toBe(true);
    expect(reads.ownsSourceRead(newerRetry, 'linuxdo', accessFor('linuxdo:2'))).toBe(false);
    expect(reads.ownsSourceRead(newerRefresh, 'linuxdo', accessFor('linuxdo:2'))).toBe(true);
  });

  it('rejects old commits after blur, background, account switch, session epoch bump, or scope invalidation', () => {
    const { reads, retryLinuxDo } = listReads();
    const retry = retryLinuxDo(2, 'ld-3');

    const rebuiltKey = [...aggregateFilter.queryKey.slice(0, -1), { unreadOnly: false, identityKey: 'ns:1|ld:2' }];
    const sameList = accessFor('linuxdo:2', 0, { queryKey: rebuiltKey });
    expect(reads.ownsSourceRead(retry, 'linuxdo', sameList)).toBe(true);
    expect(reads.ownsSourceRead(retry, 'linuxdo', accessFor('linuxdo:2', 0, { focused: false }))).toBe(false);
    expect(reads.ownsSourceRead(retry, 'linuxdo', accessFor('linuxdo:2', 0, { appFocused: false }))).toBe(false);
    expect(reads.ownsSourceRead(retry, 'linuxdo', accessFor('linuxdo:9', 0))).toBe(false);
    expect(reads.ownsSourceRead(retry, 'linuxdo', accessFor('linuxdo:2', 1))).toBe(false);
    expect(reads.ownsSourceRead(retry, 'linuxdo', accessFor('linuxdo:2', 0, { queryKey: ['other'] }))).toBe(false);
    expect(reads.ownsSourceRead(retry, 'linuxdo', accessFor('linuxdo:2', 0, { active: false }))).toBe(false);
    expect(reads.ownsSourceRead(retry, 'linuxdo', accessFor('linuxdo:2', 0, { enabled: false }))).toBe(false);

    reads.invalidateScope();
    expect(retry.signal.aborted).toBe(true);
    expect(reads.ownsSourceRead(retry, 'linuxdo', sameList)).toBe(false);
    expect(reads.ownsSourceRead(retry, 'linuxdo', accessFor('linuxdo:2', 0))).toBe(false);
  });

  it('rejects an aborted Query read even while its list scope is still current', () => {
    const { reads, aggregate } = listReads();
    const controller = new AbortController();
    const access = accessFor('linuxdo:2');
    const ticket = aggregate(['linuxdo'], controller.signal);

    expect(reads.ownsSourceRead(ticket, 'linuxdo', access)).toBe(true);
    controller.abort();
    expect(reads.isScopeCurrent(ticket, access)).toBe(false);
    expect(reads.ownsSourceRead(ticket, 'linuxdo', access)).toBe(false);
  });

  it('keeps one sequence across a refresh and leaves newer retries and different pagination cursors intact', () => {
    const { reads, retryLinuxDo, linuxdo } = listReads();
    const signal = new AbortController().signal;
    const query = (cursor: string | undefined, mode: 'full-chain' | 'pagination', operationSignal: AbortSignal) =>
      reads.beginQueryRead({
        mode,
        signal: operationSignal,
        filter: aggregateFilter,
        requestedSources: ['linuxdo'],
        sourceAuthorities: { linuxdo },
        cursor: cursor ? { allCursors: { linuxdo: cursor } } : {}
      });

    const refreshHead = query(undefined, 'full-chain', signal);
    const retry = retryLinuxDo(1, 'page-two');
    const refreshTail = query('page-two', 'full-chain', signal);
    const unrelatedPage = query('page-three', 'pagination', new AbortController().signal);

    expect(refreshTail.seq).toBe(refreshHead.seq);
    expect(retry.signal.aborted).toBe(false);
    expect(reads.ownsSourceRead(retry, 'linuxdo', accessFor('linuxdo:2'))).toBe(true);
    expect(reads.ownsSourceRead(refreshTail, 'linuxdo', accessFor('linuxdo:2'))).toBe(false);
    expect(reads.ownsSourceRead(unrelatedPage, 'linuxdo', accessFor('linuxdo:2'))).toBe(true);
  });
});
