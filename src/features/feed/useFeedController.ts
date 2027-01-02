import { useEffect, useLayoutEffect, useMemo, useRef, useState, useReducer, useSyncExternalStore } from 'react';
import { focusManager, hashKey, useQuery, useQueryClient, type InfiniteData, type Query } from '@tanstack/react-query';
import { topicKey } from '@/domain/forum/entityKeys';
import { createFeedFilter, mergeCategories } from '@/domain/forum/feed';
import {
  shouldAllowFeedRemotePagination,
  shouldUseReadingFilter,
  shouldLoadCategoriesForSource
} from '@/domain/forum/feedOptions';
import { mapChanged } from '@/domain/forum/mapChanged';
import { sourceLabel } from '@/domain/forum/presentation';
import { aggregateForumReadPlan, forumReadSites, sameReadAccess, type ForumReadPlan } from '@/domain/forum/readPlan';
import { nextPagePosition, type PagePosition } from '@/domain/forum/pagination';
import {
  isSessionSource,
  sessionSources,
  sourcesInCatalogOrder,
  type SessionSource,
  type Source
} from '@/domain/forum/sourceCatalog';
import { YAOHUO_CATEGORIES } from '@/domain/forum/yaohuoCategories';
import type {
  Category,
  FeedCursor,
  FeedResponse,
  FeedSource,
  SourceErrors,
  SourceLoadOutcomeKind,
  SourceErrorInfo,
  SourceFeedFilter,
  Topic
} from '@/domain/forum/models';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import { accountCheck, type SiteSessionViewModel } from '@/domain/session/siteSessionState';
import type { AccountReconcileResult, ReadResumeOutcome } from '@/domain/session/sessionContracts';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { isCanceledRequest } from '@/platform/network/errors';
import { claimReadError, getQueryEntry, projectReadResult } from '@/platform/query/queryEntry';
import type { ReadRecovery, RequestReadVerification } from '@/forum/readRecovery';
import { forumQueryKeys } from '@/platform/query/serverState';
import {
  useFirstPageInfiniteQuery,
  resumeExactQuery,
  resumeInfiniteQueryPage,
  samePageParam,
  type FirstPageInfiniteQueryOptions
} from '@/platform/query/useFirstPageInfiniteQuery';
import { createFeedPageReads, isOrdinaryHome } from '@/sources/feedPageReads';
import {
  createFeedPageProjection,
  carryFeed,
  feedSourceErrors,
  retainFeedWindow,
  startFeed,
  type FeedPage
} from '@/sources/feedPages';
import type { FeedReadGateway } from '@/sources/readGateway';
import {
  formatSourceErrorMessages,
  sourceErrorFromUnknown,
  siteReadVerificationRequired,
  sourceReadRecoveryOutcome
} from '@/sources/sourceErrors';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useStableQueryValue } from '@/ui/hooks/useStableQueryValue';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit, type ScopedVisit } from '@/ui/hooks/useScopedVisit';

import { categoryQuery } from './categoryQuery';
import { createFeedVerification, type FeedChallenge } from './feedVerification';
import { createFeedRefreshIntent, type FeedAnchor, type FeedRefreshOrigin } from './feedRefreshIntent';
import { useFeedSelection } from './useFeedSelection';
import { useLinuxDoNewTopics } from './useLinuxDoNewTopics';
import type { FeedPageTiming } from './newTopicBatch';

type Position = PagePosition<FeedCursor>;
type Page = FeedPage & FeedPageTiming;
type Pages = InfiniteData<Page, Position>;
type Previous = { sites: readonly ForumReadPlan[]; visit: number; entry: Query<Pages> };

export type FeedAccount = {
  sessions: Partial<Record<SessionSource, SiteSessionViewModel>>;
  sessionsReady?: boolean;
  retrySiteRestore?: (site: SessionSource) => Promise<void>;
  checkRestoredAccount: (site: SessionSource, action?: 'retry') => Promise<AccountReconcileResult> | undefined;
};

type FeedOptions = {
  active: boolean;
  availableNetwork?: string | null;
  isAtTop?: () => boolean;
  visibleAnchor?: (rows: Topic[]) => FeedAnchor | undefined;
  restoreAnchor?: (index: number, offset: number) => void;
  enabledSources: Source[];
  feedLayoutKey?: string;
  catalogCategories: Category[];
  accountSurfaceActive: boolean;
  account?: FeedAccount;
  notify: (message: string) => void;
  topicStateIndex: TopicListItemStateSource;
  readerDataLoaded: boolean;
  requestReadVerification: RequestReadVerification;
  showYaohuoLogin: (message?: string) => void;
  readGateway: FeedReadGateway;
};

const first: Position = { page: 1 };
const noSubscription = () => () => {};

function after(page: Page, position: Position) {
  return nextPagePosition(page, position, samePageParam);
}

function lastPosition(data?: Pages) {
  const page = data?.pages.at(-1);
  return page && after(page, data!.pageParams.at(-1) ?? first);
}

function isAuth(error: SourceErrorInfo | undefined) {
  return error?.kind === 'verification-required' || error?.kind === 'login-required' || error?.kind === 'login-expired';
}

function feedOutcomeKind(
  count: number,
  errors: SourceErrors,
  options?: { partialAuth?: boolean; queryFailed?: boolean }
): SourceLoadOutcomeKind {
  const issues = Object.values(errors);
  if (issues.some(isAuth) && !(count && options?.partialAuth)) return 'auth';
  if (issues.length || options?.queryFailed) return count ? 'partial' : 'error';
  return count ? 'data' : 'empty';
}

type FirstRead = { access: ScopedVisit; network: ScopedVisit };

function isNetworkInterruption(error: SourceErrorInfo) {
  return (
    error.kind === 'ordinary' &&
    (error.reason === 'preparation_timeout' ||
      error.reason === 'aggregate_timeout' ||
      error.reason === 'network_error' ||
      error.reason === 'timeout')
  );
}

class RejectedFeedPage extends Error {
  readonly interruptedFirstRead?: FirstRead;

  constructor(
    readonly errors: SourceErrors,
    readonly next?: Position,
    firstRead?: FirstRead
  ) {
    super(
      Object.keys(errors).length === 1
        ? Object.values(errors)[0]?.message
        : formatSourceErrorMessages(errors, sourceLabel)
    );
    if (firstRead && Object.values(errors).every(isNetworkInterruption)) this.interruptedFirstRead = firstRead;
  }
}

function validate(page: FeedResponse, allowPartial: boolean, next?: Position, firstRead?: FirstRead) {
  const failed = Object.keys(page.errors);
  if (sourceDiagnosticSummary(page)?.isParseEmpty) {
    if (failed.length) throw new RejectedFeedPage(page.errors, next, firstRead);
    throw new Error('列表解析失败，请重试');
  }
  if (!failed.length) return;
  const usable =
    allowPartial &&
    page.items.length &&
    (!next || failed.every((site) => site === 'linuxdo' && page.errors.linuxdo?.kind === 'verification-required'));
  if (!usable) throw new RejectedFeedPage(page.errors, next, firstRead);
}

function openingPage(data?: Pages) {
  const head = data?.pages[0];
  return head?.phase ? head : undefined;
}

function firstPage(page: Page): Pages {
  return { pages: [page], pageParams: [first] };
}

function announce(errors: SourceErrors, notify: FeedOptions['notify'], rejected: boolean) {
  const ordinary: SourceErrors = {};
  for (const key of Object.keys(errors) as FeedSource[]) {
    if (!isAuth(errors[key])) ordinary[key] = errors[key];
  }
  if (!Object.keys(ordinary).length) return;
  const single =
    rejected && Object.keys(errors).length === Object.keys(ordinary).length ? Object.values(ordinary)[0] : undefined;
  notify(single?.message ?? formatSourceErrorMessages(ordinary, sourceLabel));
}

export function useFeedController(options: FeedOptions) {
  const {
    active,
    enabledSources,
    catalogCategories,
    readGateway,
    notify,
    accountSurfaceActive,
    readerDataLoaded,
    topicStateIndex
  } = options;
  const client = useQueryClient();
  const selection = useFeedSelection(options.feedLayoutKey ?? '');
  const { feedFilter, feedFilters, readingFilter, categoryFilter, visit } = selection;
  const feedSource =
    selection.feedSource !== 'all' && !enabledSources.includes(selection.feedSource) ? 'all' : selection.feedSource;
  const all = feedSource === 'all';
  const category = categoryFilter || undefined;
  const nextPlan = all
    ? aggregateForumReadPlan(
        'feed',
        enabledSources.map((source) => readGateway.getReadPlan(source, 'feed'))
      )
    : readGateway.getReadPlan(feedSource, 'feed');
  const plan = useStableQueryValue(nextPlan);
  const sites = forumReadSites(plan);
  const key = useStableQueryValue(forumQueryKeys.feed(plan, { category, feedFilter }));
  const feedScope = hashKey(key);
  const enabled = active && !!enabledSources.length;
  const target = useScopedVisit(hashKey([visit, feedSource, category, feedFilter]));
  const previous = useRef<Previous | null>(null);
  const access = useScopedVisit(enabled ? hashKey([visit, feedScope]) : null);
  const network = useScopedVisit(options.availableNetwork ?? null);
  const current = useCommittedRef(options);
  const account = options.account;
  const ordinaryHome = isOrdinaryHome({ category, feedFilter });
  const pending: SessionSource[] = [];
  const restoring: SessionSource[] = [];
  const waitingForRestore: SessionSource[] = [];
  if (enabled && !accountSurfaceActive && account) {
    for (const site of sessionSources) {
      if (!enabledSources.includes(site) || (!all && site !== feedSource)) continue;
      const state = account.sessions[site];
      if (!state) continue;
      const checking = state.restoredAccountPending || (state.isVerifying && state.identityTrust === 'unknown');
      if (state.restoredAccountPending) pending.push(site);
      if (!ordinaryHome) continue;
      if (checking) restoring.push(site);
      if (site !== 'yaohuo' && (state.localRestorePending || checking)) waitingForRestore.push(site);
    }
  }
  const { pendingSites, restoringSites, homeAdmission } = useStableQueryValue({
    pendingSites: pending,
    restoringSites: restoring,
    homeAdmission: waitingForRestore
  });

  const yaohuo = sites.find(({ source }) => source === 'yaohuo');
  const session = account?.sessions.yaohuo;
  const yaohuoCheck = accountCheck(session);
  const restricted = yaohuo?.state === 'blocked' && yaohuo.reason !== 'source-disabled';
  const onlyRestricted = restricted && sites.length === 1;
  const checking =
    restricted &&
    (yaohuo.reason === 'identity-pending' ||
      account?.sessionsReady === false ||
      yaohuoCheck.checking ||
      yaohuoCheck.action === 'initial');
  const [, redraw] = useReducer((n) => n + 1, 0);
  const [verification] = useState(() => createFeedVerification(redraw));
  const [handled] = useState(() => new WeakMap<Query, number>());
  const [refresh] = useState(createFeedRefreshIntent);
  const [pageReads] = useState(createFeedPageReads);
  useLayoutEffect(() => pageReads.reset, [pageReads, enabled, target]);
  useLayoutEffect(() => pageReads.retain(forumReadSites(plan)), [pageReads, plan]);
  useLayoutEffect(() => pageReads.waitForRestore(homeAdmission), [pageReads, homeAdmission, target]);
  const [presented] = useState(() => new WeakSet<Page>(client.getQueryData<Pages>(key)?.pages ?? []));
  useLayoutEffect(() => {
    if (!accountSurfaceActive) verification.leaveUnless(feedScope);
  }, [accountSurfaceActive, feedScope, verification]);

  useLayoutEffect(() => {
    if (all && feedSource !== selection.feedSource) selection.selectSource('all');
  }, [all, feedSource, selection]);

  const categoryPlan = readGateway.getReadPlan(all ? 'linuxdo' : feedSource, 'categories');
  const categories = categoryQuery(
    readGateway,
    categoryPlan,
    enabled && !all && !accountSurfaceActive && shouldLoadCategoriesForSource(catalogCategories, feedSource)
  );
  const directory = useQuery(categories);
  const feedCategories = useMemo(
    () =>
      all
        ? catalogCategories
        : mergeCategories(
            directory.data?.items ?? [],
            catalogCategories,
            feedSource === 'yaohuo' ? YAOHUO_CATEGORIES : []
          ),
    [all, catalogCategories, directory.data, feedSource]
  );

  useLayoutEffect(() => {
    if (!enabled) return;
    return () => {
      refresh.invalidate();
      void client.cancelQueries({ queryKey: key, exact: true });
    };
  }, [client, access, enabled, key, refresh]);

  useEffect(() => {
    for (const site of pendingSites) void current.current.account?.checkRestoredAccount(site);
  }, [pendingSites, current]);
  const prepareRestored = useLatestCallback((site: SessionSource) => {
    const staged = readGateway.prepareRestoredFeed?.(site, pageReads, {
      source: feedSource,
      categories: feedCategories,
      category,
      feedFilter
    });
    if (!staged) pageReads.release(site);
  });
  useEffect(() => {
    for (const site of restoringSites) prepareRestored(site);
  }, [restoringSites, prepareRestored, target]);

  const prior = client.getQueryState<Pages>(key);
  const priorError = prior?.error;
  const awaitingAction =
    priorError instanceof RejectedFeedPage &&
    priorError.next &&
    Object.values(priorError.errors).some((e) => e?.kind === 'verification-required');
  // Account checks can change the query while the tab is hidden. Rows carried
  // into the new query need the same subscription as rows already in cache.
  const previousList = previous.current;
  const carried =
    all && !prior?.data && previousList?.visit === visit && previousList.entry.state.data
      ? carryFeed(previousList.entry.state.data.pages, previousList.sites, sites)
      : undefined;
  const feed: FirstPageInfiniteQueryOptions<Page, Position> = {
    queryKey: key,
    initialPageParam: first,
    initialData: carried && firstPage(carried),
    // Rows can be visible while the first read still needs to run or resume.
    staleTime: ({ state }) => (openingPage(state.data) ? 0 : Infinity),
    refetchOnMount: ({ state }) => !!openingPage(state.data),
    enabled: enabled && !awaitingAction && !onlyRestricted,
    subscribed: enabled || !!prior?.data || !!carried,
    getNextPageParam: (page, _, position) => after(page, position),
    queryFn: async ({ signal, pageParam }) => {
      const cached = client.getQueryData<Pages>(key);
      const pending = openingPage(cached);
      const saved = pending ? undefined : cached;
      const next = saved && samePageParam(pageParam, lastPosition(saved)) ? pageParam : undefined;
      const firstRead = !saved && !refresh.refreshing ? { access, network } : undefined;
      let opening;
      if (all && firstRead) {
        opening = startFeed((page) => {
          if (!signal.aborted) client.setQueryData(key, projectReadResult(client, key, firstPage(page)));
        }, pending);
      } else if (refresh.retrying && saved) {
        opening = retainFeedWindow(
          saved.pages,
          enabledSources.filter((site) => site !== refresh.retrying)
        );
      } else if (!next && !firstRead) {
        pageReads.reset();
      }
      const trace = beginDiagnosticTrace('feed', next ? 'load-more' : saved ? 'refresh' : 'load', {
        source: feedSource,
        page: pageParam.page
      });
      try {
        const response = await readGateway.getFeed(
          {
            source: feedSource,
            ...pageParam,
            limit: 30,
            opening,
            previousPins:
              !next && feedSource === 'linuxdo' ? saved?.pages[0]?.items.filter((row) => row.pinned) : undefined,
            category,
            feedFilter,
            categories: feedCategories,
            signal
          },
          {
            plan,
            trace,
            pageReads,
            acceptAggregate: acceptRefresh,
            getSelectedFeedTopicIds: () =>
              new Set(
                (saved?.pages ?? []).flatMap((page) =>
                  page.items.filter((item) => item.source === 'linuxdo').map((item) => item.id)
                )
              )
          }
        );
        validate(response, all, next, firstRead);
        if (!all && !signal.aborted && !acceptRefresh(response))
          await client.cancelQueries({ queryKey: key, exact: true });
        if (!signal.aborted) pageReads.finishPage();
        markDiagnosticStage(trace, 'apply', { itemCount: response.items.length });
        finishDiagnosticTrace(trace, Object.keys(response.errors).length ? 'partial' : 'success');
        return { ...response, readStartedAt: trace.startedAt };
      } catch (error) {
        const canceled = signal.aborted || isCanceledRequest(error);
        finishDiagnosticTrace(trace, canceled ? 'canceled' : 'failure', {
          reason: normalizeDiagnosticReason(error)
        });
        if (canceled && saved && !signal.aborted) await client.cancelQueries({ queryKey: key, exact: true });
        if (error instanceof RejectedFeedPage || canceled) throw error;
        throw new RejectedFeedPage({ [feedSource]: sourceErrorFromUnknown(feedSource, error) }, next, firstRead);
      }
    }
  };
  const [query, reload] = useFirstPageInfiniteQuery(feed);
  useLayoutEffect(() => {
    const entry = getQueryEntry<Pages>(client, key);
    if (entry) previous.current = { sites, visit, entry };
  });
  // A scope may recur immediately. Only rows carried across every intervening
  // change in access may be shown while waiting for the new result.
  useEffect(
    () => () => {
      if (openingPage(client.getQueryData<Pages>(key))) client.removeQueries({ queryKey: key, exact: true });
    },
    [client, key]
  );
  const shown = enabledSources.length ? query.data : undefined;
  const data = openingPage(shown) ? undefined : shown;
  const project = useMemo(() => createFeedPageProjection(), []);
  const { items: rows, errors: pageErrors } = useMemo(
    () => project(shown?.pages ?? [], feedSource),
    [shown, project, feedSource]
  );
  const items = useMemo(() => {
    const labels = new Map(feedCategories.filter((c) => c.source === 'yaohuo').map((c) => [c.id, c.name]));
    return mapChanged(rows, (item) => {
      const category = item.source === 'yaohuo' && item.categoryId && labels.get(item.categoryId);
      return category && item.category !== category ? { ...item, category } : item;
    });
  }, [rows, feedCategories]);
  const error = query.error;
  const failure = error instanceof RejectedFeedPage ? error : undefined;
  const errors = { ...pageErrors, ...failure?.errors };
  const hasData = !!items.length;
  const blocked = verification.blocked(feedScope);
  const next = lastPosition(data);
  const loadingMore = query.isFetchingNextPage;
  const canPage = shouldAllowFeedRemotePagination(feedSource, readingFilter);
  const waiting = shouldUseReadingFilter(feedSource) && readingFilter !== 'all' && !readerDataLoaded;
  const needsRetry = restricted && (yaohuoCheck.action === 'retry' || session?.restoreFailed);
  const accountRecovery =
    restricted && !checking && (needsRetry || !hasData)
      ? {
          message: needsRetry ? '暂时无法确认妖火登录状态' : '登录妖火后查看',
          actionLabel: needsRetry ? '重试' : '登录妖火',
          onAction: () => {
            if (!access.isCurrent()) return;
            if (session?.restoreFailed && account?.retrySiteRestore) void account.retrySiteRestore('yaohuo');
            else if (needsRetry) void current.current.account?.checkRestoredAccount('yaohuo', 'retry');
            else options.showYaohuoLogin();
          }
        }
      : undefined;
  const feedBusy =
    !!enabledSources.length &&
    (waiting || (!hasData && (checking || (!onlyRestricted && (query.isPending || query.isFetching)))));
  const outcome = !enabledSources.length
    ? 'empty'
    : feedBusy
      ? undefined
      : accountRecovery && !hasData
        ? needsRetry
          ? 'error'
          : 'auth'
        : !data && !error
          ? undefined
          : feedOutcomeKind(items.length, errors, {
              queryFailed: !!error || !!blocked || !!accountRecovery,
              partialAuth: all && enabledSources.some((source) => !isAuth(errors[source]))
            });
  const filter = shouldUseReadingFilter(feedSource) ? readingFilter : 'all';
  const select = useMemo(() => filter !== 'all' && createFeedFilter(items, filter), [filter, items]);
  const shownFeedItems = useSyncExternalStore(select ? topicStateIndex.subscribe : noSubscription, () =>
    select ? select(topicStateIndex.getSnapshot()) : items
  );
  const acceptRefresh = useLatestCallback((page: FeedResponse) => {
    if (!refresh.refreshing || options.isAtTop?.() !== false) return true;
    const anchor = !refresh.automatic && options.restoreAnchor && options.visibleAnchor?.(shownFeedItems);
    if (!anchor || !createFeedPageProjection()([page], feedSource).items.some((row) => topicKey(row) === anchor.key)) {
      // A partial page can only count as success when we can actually publish it.
      validate(page, false);
      return false;
    }
    refresh.preserve(anchor);
    return true;
  });
  useLayoutEffect(() => {
    const anchor = refresh.takeAnchor(data?.pages[0]);
    if (!anchor || !access.isCurrent()) return;
    const index = shownFeedItems.findIndex((row) => topicKey(row) === anchor.key);
    if (index >= 0) options.restoreAnchor?.(index, anchor.offset);
  });
  const { newTopics, canResume } = useLinuxDoNewTopics({
    active: enabled && feedSource === 'linuxdo' && feedFilter === 'latest',
    paused: accountSurfaceActive || outcome === 'auth',
    categories: feedCategories,
    requestReadVerification: options.requestReadVerification,
    scope: feedScope,
    queryKey: key,
    category,
    plan: plan.source === 'linuxdo' && plan.state === 'ready' ? plan : undefined,
    data,
    busy: query.isFetching,
    readGateway,
    notify
  });
  const prompt = (challenge: FeedChallenge, explicit = false) => {
    const { source, message } = challenge;
    const group = verification.show(feedScope, challenge, explicit);
    if (!group) return;
    const owner = getQueryEntry(client, key);
    const isCurrent = () =>
      target.isCurrent() &&
      owner === getQueryEntry(client, key) &&
      sites.every((site) =>
        sameReadAccess(site, current.current.readGateway.getReadPlan(site.source, 'feed'), feedSource)
      ) &&
      verification.owns(group);
    const recovery: ReadRecovery = {
      queryKey: challenge.categories ? categories.queryKey : key,
      plans: challenge.categories ? [categoryPlan] : sites,
      dismissalGroup: group,
      ...(explicit ? { explicit: true } : {}),
      isCurrent,
      resume: async (signal) => {
        if (!isCurrent()) return 'stale';
        const check = (failure: unknown) => {
          const detail = failure instanceof RejectedFeedPage ? failure.errors[source] : failure;
          return sourceReadRecoveryOutcome(source, detail);
        };
        const head = () => getQueryEntry<Pages>(client, key)?.state;
        const getCategoryError = () => getQueryEntry(client, categories.queryKey)?.state.error;
        const loadCategories =
          challenge.categories || (!all && siteReadVerificationRequired(source, getCategoryError()));
        const sibling = head()?.error;
        const loadFeed =
          !challenge.categories ||
          (sibling instanceof RejectedFeedPage && sibling.errors[source]?.kind === 'verification-required');
        if (loadFeed) {
          const resumed = await resumeInfiniteQueryPage(
            client,
            feed,
            (state) => {
              const position = challenge.next;
              if (position && samePageParam(position, lastPosition(state.data)))
                return { kind: 'next', pageParam: position };
              if (
                state.data &&
                !state.error &&
                state.data !== data &&
                !feedSourceErrors(state.data.pages)[source] &&
                state.data.pages.at(-1)?.validSources?.includes(source)
              )
                return { kind: 'settled' };
              return { kind: 'first' };
            },
            isCurrent,
            signal
          );
          if (resumed.kind === 'stale' || !target.isCurrent()) return 'stale';
          if (resumed.kind === 'failed') return check(resumed.error);
          const pages = head()?.data?.pages ?? [];
          const problem = feedSourceErrors(pages)[source];
          if (problem) return check(problem);
          const latest = pages.at(-1);
          if (latest?.validSources && !latest.validSources.includes(source)) return 'failed';
        }
        if (loadCategories) {
          const resumed = await resumeExactQuery(client, categories, isCurrent, signal);
          if (resumed.kind === 'stale') return 'stale';
          if (resumed.kind === 'failed') return check(resumed.error);
        }
        if (verification.owns(group)) verification.reset(feedScope);
        return 'completed';
      }
    };

    if (isSessionSource(source)) void options.requestReadVerification(source, message, recovery);
  };

  const categoryError = all ? null : directory.error;
  const last = data?.pages.at(-1);
  // The old request may fail on either side of a network change. Only replace
  // that failure, once on this connection, without canceling a newer read.
  const recoverFirstRead = useLatestCallback(() => {
    const read = failure?.interruptedFirstRead;
    if (!read || read.access !== access || read.network === network || !network.isCurrent()) return;
    if (!access.isCurrent() || !focusManager.isFocused() || accountSurfaceActive || blocked) return;
    if (hasData || refresh.refreshing) return;
    const state = getQueryEntry<Pages>(client, key)?.state;
    if (state?.error === failure && state.fetchStatus === 'idle' && (!state.data || openingPage(state.data)))
      void reload();
  });
  useEffect(() => {
    recoverFirstRead();
  }, [recoverFirstRead, failure, network, accountSurfaceActive]);

  const observeResponse = useLatestCallback(() => {
    if (!enabled || accountSurfaceActive) return;
    const issue = failure?.errors ?? last?.errors ?? {};
    const report = error ? claimReadError(client, handled, key, error) : !!last && !presented.has(last);
    if (last) presented.add(last);
    if (report) announce(issue, notify, !!failure);
    const cat = categoryError ? sourceErrorFromUnknown(feedSource, categoryError) : undefined;
    if (cat && claimReadError(client, handled, categories.queryKey, categoryError) && !isAuth(cat))
      notify('分类读取失败，' + cat.message);
    const source = all ? 'linuxdo' : feedSource;
    const message = issue[source];
    const listBlocked = message && message.kind === 'verification-required';
    const catBlocked = cat && cat.kind === 'verification-required';
    if (listBlocked || catBlocked) {
      const challenge: FeedChallenge = listBlocked
        ? { source, message: message.message, next: failure?.next }
        : { source, message: cat!.message, categories: true };
      if (report || catBlocked) prompt(challenge);
    } else if (
      blocked &&
      !error &&
      !categoryError &&
      last &&
      (last.validSources?.includes(blocked.source) ?? !last.errors[blocked.source])
    ) {
      verification.reset(feedScope);
    }
  });
  useEffect(() => {
    observeResponse();
  }, [observeResponse, enabled, feedScope, accountSurfaceActive, error, last, categoryError]);
  const ld = errors.linuxdo;
  const verify =
    blocked ?? (ld?.kind === 'verification-required' ? { source: 'linuxdo' as const, message: ld.message } : undefined);

  // Retrying a denied public read cannot confirm a restored account. A full
  // refresh of a readable aggregate must still update its other sources.
  const accountRetries = (origin: FeedRefreshOrigin) => {
    if (!account || accountSurfaceActive || origin === 'foreground' || (origin === 'pull' && all && hasData)) return [];
    return sites.flatMap((site) => {
      const { source } = site;
      if (typeof origin === 'object' && source !== origin.retry) return [];
      if (!isSessionSource(source) || site.state !== 'ready' || site.lane !== 'public') return [];
      if (!isAuth(errors[source]) && errors[source]?.kind !== 'permission-denied') return [];
      const check = accountCheck(account.sessions[source]);
      return check.action === 'retry' || check.checking ? [source] : [];
    });
  };

  const refreshFeed = async (origin: FeedRefreshOrigin = 'pull') => {
    if (!access.isCurrent()) return;
    const mine = refresh.begin(origin);
    let replacement: Page | undefined;

    try {
      const recheck = accountRetries(origin);
      if (recheck.length) {
        redraw();
        await Promise.all(
          recheck.map(async (source) => {
            const result = await account?.checkRestoredAccount(source, 'retry');
            if (result?.status === 'unknown' && access.isCurrent() && refresh.owns(mine))
              notify(`${sourceLabel(source)} 账号核对失败，${result.error}`);
          })
        );
        // A confirmed identity changes the read plan, which owns the new query.
        return;
      }
      verification.reset(feedScope, verify);
      if (origin === 'pull' && needsRetry && !checking) {
        const check = current.current.account?.checkRestoredAccount('yaohuo', 'retry');
        if (onlyRestricted) await check;
      }
      if (onlyRestricted) return;
      await client.cancelQueries({ queryKey: key, exact: true });
      if (!access.isCurrent() || !refresh.owns(mine)) return;
      const [result] = await Promise.all([reload(), categoryError && directory.refetch()]);
      replacement = result.data?.pages[0];
    } finally {
      if (refresh.owns(mine)) {
        refresh.finished(mine, replacement);
        redraw();
      }
    }
  };

  const loadFeed = async (): Promise<ReadResumeOutcome> => {
    if (!access.isCurrent() || !canPage || !next || refresh.refreshing) return 'stale';
    const loaded = getQueryEntry<Pages>(client, key)?.state;
    if (!loaded || loaded.fetchStatus !== 'idle' || !samePageParam(lastPosition(loaded.data), next)) return 'stale';
    const result = await query.fetchNextPage({ cancelRefetch: false });
    if (!access.isCurrent()) return 'stale';
    return result.isError ? 'failed' : 'completed';
  };

  const onFocus = useLatestCallback((focused: boolean) => {
    refresh.focus(focused);
    if (focused) recoverFirstRead();
    if (
      !focused ||
      !access.isCurrent() ||
      !refresh.takeDueRefresh() ||
      !data ||
      canResume ||
      query.isFetching ||
      (outcome !== 'data' && outcome !== 'empty') ||
      accountSurfaceActive ||
      !options.isAtTop?.()
    )
      return;
    void refreshFeed('foreground');
  });
  useEffect(() => focusManager.subscribe(onFocus), [onFocus]);
  useEffect(() => {
    if (enabled) onFocus(focusManager.isFocused());
  }, [enabled, onFocus]);

  const changeFeedSource = (source: FeedSource) => {
    if (!target.isCurrent() || source === feedSource || (source !== 'all' && !enabledSources.includes(source))) return;
    client.removeQueries({ queryKey: forumQueryKeys.feedPrefix(source) });
    selection.selectSource(source);
  };
  const failedFeedSources = sourcesInCatalogOrder(
    enabledSources.filter((site) => errors[site] || blocked?.source === site)
  );
  const page = last?.aggregatePage ?? data?.pages.length ?? 1;
  const feedRefreshFailed =
    !!data &&
    !!error &&
    !failure?.next &&
    (!all ||
      !failure?.errors.linuxdo ||
      Object.values(failure.errors).some((issue) => !isAuth(issue) && issue.reason !== 'parse_empty'));
  return {
    activeFeedState: {
      items,
      hasMore: !!next,
      nextCursor: next?.cursor,
      manualContinuation: !!last?.manualContinuation,
      loadingMore,
      page,
      loadMoreFailureSignal: query.isFetchNextPageError ? query.errorUpdatedAt : 0,
      loadMoreErrorMessage: query.isFetchNextPageError ? error?.message : undefined,
      refreshing: refresh.refreshing
    },
    accountRecovery,
    pinIndex: data?.pages[0]?.pinIndex,
    carouselTopics: data?.pages[0]?.carouselTopics,
    categoryFilter,
    changeFeedSource,
    feedAllowsRemotePagination: canPage,
    feedBusy,
    feedCategories,
    enabledFeedSources: enabledSources,
    failedFeedSources,
    feedFilter,
    feedFilters,
    feedOutcomeKind: outcome as SourceLoadOutcomeKind | undefined,
    feedRefreshFailed,
    feedSource,
    feedScope,
    loadFeed,
    newTopics,
    readingFilter,
    refreshFeed: () => refreshFeed(),
    retrySource:
      all && data && page === 1 && !failure?.next && (!failure || failedFeedSources.length < enabledSources.length)
        ? (site: Source) => refreshFeed({ retry: site })
        : undefined,
    setCategoryFilter: (value: string) => {
      if (target.isCurrent()) selection.selectCategory(value);
    },
    setFeedFilter: (value: SourceFeedFilter) => {
      if (target.isCurrent()) selection.setFeedFilter(value);
    },
    setReadingFilter: selection.setReadingFilter,
    shownFeedItems,
    verifyLinuxDoFeed:
      all && hasData && verify
        ? () => {
            if (access.isCurrent()) prompt(verify, true);
          }
        : undefined
  };
}
