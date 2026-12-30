import { describe, expect, it } from 'vitest';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import type { ForumNotification } from '@/domain/notifications/models';
import {
  commitNotificationSourceRetry,
  findNotificationSourceRetryTarget,
  notificationPageFeedback,
  resolveNotificationNextPage,
  retainNotificationSourceChains,
  type NotificationListPage,
  type NotificationPageParam
} from './notificationPagination';
import { informationNotification } from '../../../tests/helpers/notificationFixtures';

function page(
  allCursors: NonNullable<NotificationPageParam['allCursors']>,
  items: ForumNotification[] = [],
  errors: NotificationListPage['errors'] = {}
): NotificationListPage {
  return {
    items,
    errors,
    hasMore: Object.values(allCursors).some((cursor) => cursor != null),
    nextPage: { allCursors }
  };
}

const item = (source: ForumNotification['source'], id: string, title = id) =>
  informationNotification({ source, id, actor: { name: 'author' }, title, unread: true });

describe('notification pagination', () => {
  it.each(['all', 'linuxdo'] as const)('locates a late cursor cycle in %s without rescanning earlier pages', (list) => {
    const count = 256;
    let reads = 0;
    const pageParams: NotificationPageParam[] = Array.from({ length: count }, (_, index) => ({
      get allCursors() {
        reads++;
        return index ? { linuxdo: String(index) } : undefined;
      },
      get sourceCursor() {
        reads++;
        return index ? String(index) : undefined;
      }
    }));
    const pages: NotificationListPage[] = pageParams.map((_, index) => {
      const next = index === count - 1 ? '7' : String(index + 1);
      return {
        items: [],
        errors: {},
        hasMore: true,
        nextPage: list === 'all' ? { allCursors: { linuxdo: next } } : { sourceCursor: next }
      };
    });

    const target = findNotificationSourceRetryTarget({ pages, pageParams }, list, 'linuxdo');
    expect(target).toMatchObject({ pageIndex: count - 1, cursor: String(count - 1) });
    expect(reads).toBeLessThanOrEqual(2 * count);
    reads = 0;
    const feedback = notificationPageFeedback({ pages, pageParams }, list);
    expect(Object.keys(feedback.errors)).toEqual(['linuxdo']);
    expect(reads).toBeLessThanOrEqual(2 * notificationSources.length * count);
  });

  it('shows the latest site error but retries a retained refresh before an earlier cursor cycle', () => {
    const error = { kind: 'login-expired' as const, message: '请登录' };
    const data = {
      pages: [
        { ...page({ linuxdo: 'A' }), historyNotices: { linuxdo: '旧提示', yaohuo: '另一站提示' } },
        page({ linuxdo: 'A' }),
        {
          ...page({ linuxdo: 'B' }),
          errors: { linuxdo: error },
          historyNotices: { linuxdo: '新提示' },
          retryTargets: { linuxdo: { cursor: 'retry', seq: 9 } }
        }
      ],
      pageParams: [{}, { allCursors: { linuxdo: 'A' } }, { allCursors: { linuxdo: 'old' } }]
    };

    expect(notificationPageFeedback(data, 'all')).toEqual({
      errors: { linuxdo: error },
      historyNotices: { linuxdo: '新提示', yaohuo: '另一站提示' }
    });
    expect(findNotificationSourceRetryTarget(data, 'all', 'linuxdo')).toMatchObject({
      pageIndex: 2,
      cursor: 'retry',
      retainedFailure: { seq: 9 }
    });
  });

  it('continues each aggregate source independently across offered, consumed and retry states', () => {
    type SourceCase = { source: NotificationSource; consumed: boolean; offered: boolean; retrying: boolean };
    let combinations: SourceCase[][] = [[]];
    for (const source of notificationSources) {
      const cases = Array.from({ length: 8 }, (_, bits) => ({
        source,
        consumed: Boolean(bits & 1),
        offered: Boolean(bits & 2),
        retrying: Boolean(bits & 4)
      }));
      combinations = combinations.flatMap((previous) => cases.map((entry) => [...previous, entry]));
    }

    for (const entries of combinations) {
      const consumed: NonNullable<NotificationPageParam['allCursors']> = {};
      const offered: NonNullable<NotificationPageParam['allCursors']> = {};
      const retryTargets: NonNullable<NotificationListPage['retryTargets']> = {};
      for (const entry of entries) {
        if (entry.consumed) consumed[entry.source] = 'A';
        if (entry.offered) offered[entry.source] = 'A';
        if (entry.retrying) retryTargets[entry.source] = { seq: 1 };
      }
      const result = resolveNotificationNextPage({
        source: 'all',
        hasMore: true,
        nextPage: { allCursors: offered },
        consumedPages: [{ allCursors: consumed }],
        retainedFailures: [{ items: [], errors: {}, hasMore: false, nextPage: {}, retryTargets }]
      });
      const continuing = entries
        .filter((entry) => entry.offered && !entry.retrying && !entry.consumed)
        .map((entry) => entry.source);
      const label = JSON.stringify(entries);
      expect(
        notificationSources.filter((source) => result?.allCursors?.[source]),
        label
      ).toEqual(continuing);
      expect(Boolean(result), label).toBe(continuing.length > 0);
    }
  });

  it.each(['refresh', 'partial retry', 'complete retry'] as const)(
    'keeps a newer row when %s overlaps a retained page',
    (read) => {
      const old = item('linuxdo', 'moved', 'old');
      const updated = { ...old, title: 'new', unread: false };
      const other = { ...old, source: 'nodeseek' as const };
      const retained = { ...old, id: 'retained' };
      const error = { kind: 'ordinary' as const, message: '部分消息内容无法解析' };
      const failure = { pageIndex: 0, error, seq: 1 };
      const cached = {
        pages: [
          { ...page({ linuxdo: '20' }, [other], { linuxdo: error }), retryTargets: { linuxdo: { seq: 1 } } },
          page({ linuxdo: '40' }, [old, retained])
        ],
        pageParams: [{}, { allCursors: { linuxdo: '20' } }]
      };
      const result =
        read === 'refresh'
          ? retainNotificationSourceChains(
              cached,
              { pages: [{ ...cached.pages[0]!, items: [updated, other] }], pageParams: [{}] },
              new Map([['linuxdo', 0]]),
              new Map([['linuxdo', failure]])
            )
          : commitNotificationSourceRetry(cached, findNotificationSourceRetryTarget(cached, 'all', 'linuxdo'), {
              page: {
                items: [updated],
                cursor: '20',
                hasMore: true,
                quality: read === 'partial retry' ? 'partial' : 'complete'
              },
              ...(read === 'partial retry' ? { error } : {})
            });

      expect(result?.pages[0]?.items).toHaveLength(2);
      expect(result?.pages[0]?.items).toEqual(expect.arrayContaining([updated, other]));
      expect(result?.pages[1]?.items).toEqual([retained]);
      expect(result?.pages[1]?.nextPage.allCursors?.linuxdo).toBe('40');
      expect(result?.pageParams).toEqual(cached.pageParams);
    }
  );

  it('preserves the actual failed refreshed cursor independently of retained rows', () => {
    const error = { kind: 'ordinary' as const, message: 'linux.do unreadable page' };
    const result = retainNotificationSourceChains(
      {
        pages: [page({ linuxdo: null, nodeseek: 'ns:old2' }), page({ linuxdo: null, nodeseek: null })],
        pageParams: [{}, { allCursors: { linuxdo: null, nodeseek: 'ns:old2' } }]
      },
      {
        pages: [page({ linuxdo: 'ld:new2', nodeseek: 'ns:new2' }), page({ nodeseek: 'ns:new3' })],
        pageParams: [{}, { allCursors: { linuxdo: 'ld:new2', nodeseek: 'ns:new2' } }]
      },
      new Map([['linuxdo', 0]]),
      new Map([['linuxdo', { pageIndex: 1, error, cursor: 'ld:new2', seq: 1 }]])
    );

    expect(result.pages[0]?.errors.linuxdo).toBeUndefined();
    expect(result.pages[1]?.errors.linuxdo).toBe(error);
    expect(result.pages[1]?.retryTargets?.linuxdo).toEqual({ cursor: 'ld:new2', seq: 1 });
    expect(result.pages[1]?.nextPage.allCursors).toEqual({ linuxdo: null, nodeseek: 'ns:new3' });
    expect(result.pageParams[1]?.allCursors).toEqual({ linuxdo: null, nodeseek: 'ns:new2' });
  });

  it('stops a source when its cursor cycles back to an already consumed page', () => {
    expect(
      resolveNotificationNextPage({
        source: 'yaohuo',
        hasMore: true,
        nextPage: { sourceCursor: 'A' },
        consumedPages: [{}, { sourceCursor: 'A' }, { sourceCursor: 'B' }]
      })
    ).toBeUndefined();
  });

  function aggregateNext(nextPage: NotificationPageParam, consumedPages: NotificationPageParam[]) {
    return resolveNotificationNextPage({ source: 'all', hasMore: true, nextPage, consumedPages });
  }

  it('does not confuse equal cursor values belonging to different sources', () => {
    expect(
      aggregateNext({ allCursors: { nodeseek: null, linuxdo: 'shared' } }, [
        { allCursors: { nodeseek: 'shared', linuxdo: 'previous' } }
      ])
    ).toEqual({ allCursors: { nodeseek: null, linuxdo: 'shared' } });
  });
});
