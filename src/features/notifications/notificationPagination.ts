import type { InfiniteData } from '@tanstack/react-query';
import type { SourceErrorInfo } from '@/domain/forum/models';
import { notificationSources, type NotificationSource } from '@/domain/forum/sourceCatalog';
import type { ForumNotification, NotificationPage } from '@/domain/notifications/models';

export type NotificationPageParam = {
  sourceCursor?: string | null;
  allCursors?: Partial<Record<NotificationSource, string | null>>;
};

type NotificationRetryCursor = { cursor?: string; seq: number };

export type NotificationListPage = {
  items: ForumNotification[];
  errors: Partial<Record<NotificationSource, SourceErrorInfo>>;
  hasMore: boolean;
  nextPage: NotificationPageParam;
  historyNotices?: Partial<Record<NotificationSource, string>>;
  retryTargets?: Partial<Record<NotificationSource, NotificationRetryCursor>>;
};

export type NotificationListData = InfiniteData<NotificationListPage, NotificationPageParam>;
export type NotificationListSource = 'all' | NotificationSource;
type NotificationRetryTarget = {
  listSource: NotificationListSource;
  source: NotificationSource;
  pageIndex: number;
  cursor: string | null | undefined;
  retainedFailure?: NotificationRetryCursor;
};

export function notificationPageCursor(
  page: NotificationPageParam | undefined,
  listSource: NotificationListSource,
  source: NotificationSource
) {
  return listSource === 'all' ? page?.allCursors?.[source] : page?.sourceCursor;
}

export function notificationItemKey(item: ForumNotification) {
  return `${item.source}:${item.id}`;
}

export function previousAggregateSourcePage(
  previous: NotificationListData | undefined,
  requested: NotificationPageParam,
  source: NotificationSource
) {
  if (!previous?.pages.length) return undefined;
  if (!requested.allCursors) return previous.pages[0];
  const cursor = requested.allCursors[source];
  let fallback: NotificationListPage | undefined;
  for (const [index, param] of previous.pageParams.entries()) {
    if (!param.allCursors || param.allCursors[source] !== cursor) continue;
    if (
      param.sourceCursor === requested.sourceCursor &&
      notificationSources.every((site) => param.allCursors![site] === requested.allCursors![site])
    )
      return previous.pages[index];
    if (cursor != null) fallback ??= previous.pages[index];
  }
  return fallback;
}

function retainUnmatchedNotifications(
  previous: readonly ForumNotification[],
  replacedKeys: ReadonlySet<string>,
  retainsSource?: (source: NotificationSource) => boolean
) {
  return previous.filter(
    (item) => (!retainsSource || retainsSource(item.source)) && !replacedKeys.has(notificationItemKey(item))
  );
}

export function retainNotificationSourceChains(
  previous: NotificationListData,
  refreshed: NotificationListData,
  retained: ReadonlyMap<NotificationSource, number>,
  failures: ReadonlyMap<
    NotificationSource,
    { pageIndex: number; error: SourceErrorInfo; cursor?: string; seq: number }
  >,
  listSource: NotificationListSource = 'all'
): NotificationListData {
  const sources = listSource === 'all' ? notificationSources : [listSource];
  const pageParam = (cursors: NonNullable<NotificationPageParam['allCursors']>): NotificationPageParam =>
    listSource === 'all' ? { allCursors: { ...cursors } } : { sourceCursor: cursors[listSource] };
  const retainedSources = [...retained];
  let pageCount = refreshed.pages.length;
  previous.pages.forEach((page, index) => {
    if (
      page.items.some((item) => (retained.get(item.source) ?? Infinity) <= index) ||
      retainedSources.some(
        ([source, first]) =>
          first <= index &&
          (notificationPageCursor(previous.pageParams[index], listSource, source) != null ||
            notificationPageCursor(page.nextPage, listSource, source) != null ||
            page.errors[source] ||
            page.historyNotices?.[source])
      )
    ) {
      pageCount = Math.max(pageCount, index + 1);
    }
  });
  const receivedPages = refreshed.pages.map((page, index) =>
    page.items.filter(
      (item) => index < (retained.get(item.source) ?? Infinity) || failures.get(item.source)?.pageIndex === index
    )
  );
  // A failed refresh retains older cached rows. Without a refresh failure, a retained suffix may contain a newer retry.
  const replacedKeys = new Set(
    receivedPages.flatMap((items) => items.filter((item) => failures.has(item.source)).map(notificationItemKey))
  );
  const pages: NotificationListPage[] = [];
  const pageParams: NotificationPageParam[] = [];
  const nextCursors: Partial<Record<NotificationSource, string | null>> = {};
  for (let index = 0; index < pageCount; index += 1) {
    const oldPage = previous.pages[index];
    const newPage = refreshed.pages[index];
    const keepsPrevious = (source: NotificationSource) => (retained.get(source) ?? Infinity) <= index;
    const requestedCursors: Partial<Record<NotificationSource, string | null>> = {};
    const errors: NotificationListPage['errors'] = {};
    const historyNotices: NonNullable<NotificationListPage['historyNotices']> = {};
    const retryTargets: NonNullable<NotificationListPage['retryTargets']> = {};
    for (const source of sources) {
      const usePrevious = keepsPrevious(source);
      const input = usePrevious ? previous : refreshed;
      const page = usePrevious ? oldPage : newPage;
      const requested = notificationPageCursor(input.pageParams[index], listSource, source);
      if (requested !== undefined) requestedCursors[source] = requested;
      const next = notificationPageCursor(page?.nextPage, listSource, source);
      if (next !== undefined) nextCursors[source] = next;
      const failure = failures.get(source);
      const error = failure ? (failure.pageIndex === index ? failure.error : undefined) : page?.errors[source];
      if (error) errors[source] = error;
      if (failure?.pageIndex === index) retryTargets[source] = { cursor: failure.cursor, seq: failure.seq };
      else if (!failure && page?.retryTargets?.[source]) retryTargets[source] = page.retryTargets[source];
      const notice = page?.historyNotices?.[source];
      if (notice) historyNotices[source] = notice;
    }
    const received = receivedPages[index] ?? [];
    const kept = retainUnmatchedNotifications(oldPage?.items ?? [], replacedKeys, keepsPrevious);
    pages.push({
      items: [...received, ...kept],
      errors,
      hasMore: Object.values(nextCursors).some((cursor) => cursor != null),
      nextPage: pageParam(nextCursors),
      ...(Object.keys(historyNotices).length ? { historyNotices } : {}),
      ...(Object.keys(retryTargets).length ? { retryTargets } : {})
    });
    pageParams.push(index === 0 ? {} : pageParam(requestedCursors));
  }
  return { pages, pageParams };
}

export function compatibleNotificationRefreshPrefix(
  previous: NotificationListData,
  refreshed: NotificationListData,
  source: NotificationSource,
  aggregate: boolean,
  retry: { pageIndex: number; cursor: string | undefined }
) {
  const cursor = (page?: NotificationPageParam) => notificationPageCursor(page, aggregate ? 'all' : source, source);
  if (!retry.cursor || cursor(previous.pageParams[retry.pageIndex]) !== retry.cursor) return 0;
  for (let index = 0; index < retry.pageIndex; index += 1) {
    const nextOld = cursor(previous.pageParams[index + 1]);
    if (!nextOld || cursor(refreshed.pages[index]?.nextPage) !== nextOld) return 0;
  }
  return retry.pageIndex;
}

function firstRepeatedCursorPage(
  data: NotificationListData,
  listSource: NotificationListSource,
  source: NotificationSource
) {
  if (listSource !== 'all' && source !== listSource) return undefined;
  const consumed = new Set<string>();
  for (const [index, page] of data.pages.entries()) {
    const cursor = notificationPageCursor(data.pageParams[index], listSource, source);
    if (cursor) consumed.add(cursor);
    const next = notificationPageCursor(page.nextPage, listSource, source);
    if (page.hasMore && next && consumed.has(next)) return index;
  }
  return undefined;
}

export function notificationPageFeedback(data: NotificationListData | undefined, listSource: NotificationListSource) {
  const errors: NotificationListPage['errors'] = {};
  const historyNotices: NonNullable<NotificationListPage['historyNotices']> = {};
  if (data) {
    for (const page of data.pages) {
      Object.assign(errors, page.errors);
      Object.assign(historyNotices, page.historyNotices);
    }
    for (const source of listSource === 'all' ? notificationSources : [listSource]) {
      if (!errors[source] && firstRepeatedCursorPage(data, listSource, source) !== undefined) {
        errors[source] = { kind: 'ordinary', message: '来源返回了重复的消息分页，请重试该站。' };
      }
    }
  }
  return { errors, historyNotices };
}

export function findNotificationSourceRetryTarget(
  cached: NotificationListData | undefined,
  listSource: NotificationListSource,
  source: NotificationSource
): NotificationRetryTarget {
  // Retained refresh failures carry the exact cursor to replay, ahead of any older cached errors.
  const pages = cached?.pages ?? [];
  let pageIndex = pages.findIndex((page) => page.retryTargets?.[source]);
  if (pageIndex < 0) {
    const repeatedPage = cached && firstRepeatedCursorPage(cached, listSource, source);
    const firstFailure = pages.findIndex((page, index) => page.errors[source] || index === repeatedPage);
    pageIndex = Math.max(0, firstFailure);
  }
  const retainedFailure = cached?.pages[pageIndex]?.retryTargets?.[source];
  const cursor = retainedFailure
    ? retainedFailure.cursor
    : notificationPageCursor(cached?.pageParams[pageIndex], listSource, source);
  return { listSource, source, pageIndex, cursor, retainedFailure };
}

export function commitNotificationSourceRetry(
  data: NotificationListData | undefined,
  { listSource, source, pageIndex, cursor, retainedFailure }: NotificationRetryTarget,
  result: { page: NotificationPage; error?: SourceErrorInfo } | { page?: undefined; error: SourceErrorInfo }
): NotificationListData | undefined {
  const currentPage = data?.pages[pageIndex];
  if (!data || !currentPage) return data;
  const currentFailure = currentPage.retryTargets?.[source];
  if (currentFailure || retainedFailure) {
    if (currentFailure?.seq !== retainedFailure?.seq || currentFailure?.cursor !== retainedFailure?.cursor) return data;
  } else if (pageIndex !== 0 && notificationPageCursor(data.pageParams[pageIndex], listSource, source) !== cursor) {
    return data;
  }

  const { page, error } = result;
  const replacedKeys = new Set(page?.items.map(notificationItemKey));
  const dropReplacedRows = (previous: NotificationListPage) => {
    if (!replacedKeys.size) return previous;
    const items = retainUnmatchedNotifications(previous.items, replacedKeys);
    return items.length === previous.items.length ? previous : { ...previous, items };
  };
  if (!page || (error && retainedFailure)) {
    const updated = {
      ...currentPage,
      errors: { ...currentPage.errors, [source]: error },
      ...(page && { items: [...dropReplacedRows(currentPage).items, ...page.items] })
    };
    return {
      ...data,
      pages: data.pages.map((oldPage, index) => (index === pageIndex ? updated : dropReplacedRows(oldPage)))
    };
  }

  const aggregate = listSource === 'all';
  const pageHasMore = page.hasMore && !error;
  const nextCursor = pageHasMore ? page.cursor : null;
  const withCursor = (oldPage: NotificationListPage, value = nextCursor): NotificationListPage => {
    if (!aggregate) return { ...oldPage, hasMore: pageHasMore, nextPage: { sourceCursor: value } };
    const allCursors = { ...oldPage.nextPage.allCursors, [source]: value };
    return {
      ...oldPage,
      hasMore: Object.values(allCursors).some((cursor) => cursor != null),
      nextPage: { allCursors }
    };
  };
  const discardSourceSuffix =
    retainedFailure &&
    data.pageParams
      .slice(pageIndex + 1)
      .map((param) => notificationPageCursor(param, listSource, source))
      .find((value) => value != null) !== nextCursor;
  const truncate = !aggregate && discardSourceSuffix;
  const pages = (truncate ? data.pages.slice(0, pageIndex + 1) : data.pages).map((oldPage, index) => {
    const discardSource = index > pageIndex && discardSourceSuffix;
    if (index !== pageIndex && !discardSource) return dropReplacedRows(oldPage);
    const errors = { ...oldPage.errors };
    const retryTargets = { ...oldPage.retryTargets };
    const historyNotices = { ...oldPage.historyNotices };
    const otherSourceItems = oldPage.items.filter((item) => item.source !== source);
    if (discardSource) {
      delete errors[source];
      delete retryTargets[source];
      delete historyNotices[source];
      return withCursor({ ...oldPage, errors, retryTargets, historyNotices, items: otherSourceItems }, null);
    }
    if (page.historyNotice) historyNotices[source] = page.historyNotice;
    else delete historyNotices[source];
    if (error) errors[source] = error;
    else {
      delete errors[source];
      delete retryTargets[source];
    }
    return withCursor({
      ...oldPage,
      errors,
      retryTargets,
      historyNotices,
      items: [...(error ? dropReplacedRows(oldPage).items : otherSourceItems), ...page.items]
    });
  });
  if (!aggregate) return { pages, pageParams: truncate ? data.pageParams.slice(0, pageIndex + 1) : data.pageParams };
  const sourceAdvancedAfterPage =
    !retainedFailure &&
    data.pages.some(
      (laterPage, index) =>
        index > pageIndex &&
        (data.pageParams[index]?.allCursors?.[source] != null ||
          laterPage.nextPage.allCursors?.[source] != null ||
          Boolean(laterPage.errors[source]) ||
          laterPage.items.some((item) => item.source === source))
    );
  if (pageIndex !== pages.length - 1 && !sourceAdvancedAfterPage) {
    let tailCursor = nextCursor;
    if (retainedFailure && !discardSourceSuffix) {
      // Other sources can append pages while this source is paused.
      for (let index = pages.length - 1; index > pageIndex; index -= 1) {
        if (data.pageParams[index]?.allCursors?.[source] == null) continue;
        tailCursor = pages[index]?.nextPage.allCursors?.[source] ?? null;
        break;
      }
    }
    pages[pages.length - 1] = withCursor(pages[pages.length - 1]!, tailCursor);
  }
  const pageParams = retainedFailure
    ? data.pageParams.map((param, index) => {
        if (index === pageIndex && index !== 0)
          return { ...param, allCursors: { ...param.allCursors, [source]: cursor } };
        if (index > pageIndex && discardSourceSuffix)
          return { ...param, allCursors: { ...param.allCursors, [source]: null } };
        return param;
      })
    : data.pageParams;
  return { ...data, pages, pageParams };
}

export function resolveNotificationNextPage({
  source,
  hasMore,
  nextPage,
  consumedPages,
  retainedFailures = []
}: {
  source: NotificationListSource;
  hasMore: boolean;
  nextPage: NotificationPageParam;
  consumedPages: readonly NotificationPageParam[];
  retainedFailures?: readonly NotificationListPage[];
}): NotificationPageParam | undefined {
  if (!hasMore) return undefined;
  if (source !== 'all') {
    const cursor = nextPage.sourceCursor;
    if (
      !cursor ||
      retainedFailures.some((page) => page.retryTargets?.[source]) ||
      consumedPages.some((page) => page.sourceCursor === cursor)
    )
      return undefined;
    return nextPage;
  }

  const allCursors = { ...nextPage.allCursors };
  let hasNextPage = false;
  for (const candidate of notificationSources) {
    const cursor = allCursors[candidate];
    if (!cursor) continue;
    if (
      retainedFailures.some((page) => page.retryTargets?.[candidate]) ||
      consumedPages.some((page) => page.allCursors?.[candidate] === cursor)
    )
      allCursors[candidate] = null;
    else hasNextPage = true;
  }
  return hasNextPage ? { allCursors } : undefined;
}
