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

  it('rejects results for a different account, a replacement session or a canceled request', () => {
    const { reads, aggregate } = listReads();
    const controller = new AbortController();
    const access = accessFor('linuxdo:2');
    const ticket = aggregate(['linuxdo'], controller.signal);

    expect(reads.ownsSourceRead(ticket, 'linuxdo', access)).toBe(true);
    expect(reads.ownsSourceRead(ticket, 'linuxdo', accessFor('linuxdo:9'))).toBe(false);
    expect(reads.ownsSourceRead(ticket, 'linuxdo', accessFor('linuxdo:2', 1))).toBe(false);
    controller.abort();
    expect(reads.isScopeCurrent(ticket, access)).toBe(false);
    expect(reads.ownsSourceRead(ticket, 'linuxdo', access)).toBe(false);
  });
});
