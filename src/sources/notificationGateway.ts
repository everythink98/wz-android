import { accountUserIdentityKey } from '@/domain/session/siteSessionState';
/* eslint-disable @typescript-eslint/no-require-imports -- Defer detail/upload module evaluation across Metro, Jest, and Vitest. */
import type { SourceErrorInfo } from '@/domain/forum/models';
import type { NodeSeekNotificationSearchIncomplete } from '@/domain/forum/replySearchContinuation';
import { nextPageCursor } from '@/domain/forum/pagination';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import type { NotificationSource } from '@/domain/forum/sourceCatalog';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import type {
  ForumNotification,
  NotificationDetail,
  NotificationLaterMessagePage,
  NotificationMessagePage,
  NotificationPage
} from '@/domain/notifications/models';
import { notificationPageError } from '@/domain/notifications/notificationQuality';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import {
  annotateSourceDiagnosticSummary,
  sourceDiagnosticSummary
} from '@/platform/diagnostics/sourceDiagnosticSummary';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import type { NotificationAdapter, NotificationAdapterAccess } from './notificationAdapter';
import { errorRequiresAccountRecheck, sourceErrorFromUnknown } from './sourceErrors';
import { notificationAdapters } from './notificationAdapters';
import type { NormalizedReplyImageAsset } from './imageUpload';
import type { YaohuoImageBed } from '@/sources/yaohuo/imageUpload';
import { lazyModule } from './readAggregation';
import {
  rejectUnauthorizedResponse,
  withAbortableTimeout,
  withFetchGuard,
  withRequestBeforeSend,
  type Fetcher,
  type RequestDispatchState,
  type UploadProgressEvent
} from '@/platform/network/request';

const loadImageUpload = lazyModule(
  () => require('./imageUpload'),
  () => import('./imageUpload')
);
const loadComposerMedia = lazyModule(
  () => require('./composerMedia'),
  () => import('./composerMedia')
);
const loadLinuxDoPolicy = lazyModule(
  () => require('@/sources/linuxdo/policy'),
  () => import('@/sources/linuxdo/policy')
);
const loadLinuxDoUploadUrls = lazyModule(
  () => require('@/sources/linuxdo/uploadUrls'),
  () => import('@/sources/linuxdo/uploadUrls')
);
const loadLinuxDoPollCapabilitiesModule = lazyModule(
  () => require('@/sources/linuxdo/pollCapabilities'),
  () => import('@/sources/linuxdo/pollCapabilities')
);
const loadLinuxDoTemplatesModule = lazyModule(
  () => require('@/sources/linuxdo/templates'),
  () => import('@/sources/linuxdo/templates')
);

export type NotificationAccessReader = (
  source: NotificationSource
) => NotificationAdapterAccess | Promise<NotificationAdapterAccess>;
type NotificationSourceAllowed = (source: NotificationSource) => boolean;
type NotificationPrivateAccessAllowed = (source: NotificationSource, identityKey: string) => boolean;

interface NotificationBatchResult {
  items: ForumNotification[];
  errors: Partial<Record<NotificationSource, SourceErrorInfo>>;
}

interface NotificationBatchPage extends NotificationBatchResult {
  qualities: Partial<Record<NotificationSource, NotificationPage['quality']>>;
  nextCursors: Partial<Record<NotificationSource, string | null>>;
  hasMore: boolean;
}

function assertConfirmedAccess(source: NotificationSource, access: NotificationAdapterAccess) {
  if (!access.userId || access.identityKey !== accountUserIdentityKey(source, access.userId)) {
    const error = new Error('账号身份尚未确认');
    Object.assign(error, { source, loginRequired: true });
    throw error;
  }
  return access;
}

function assertNotAborted(signal?: AbortSignal) {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error('操作已取消');
  error.name = 'AbortError';
  throw error;
}

function staleNotificationAccess(source: NotificationSource) {
  return Object.assign(new Error('账号状态已变化'), { loginRequired: true, reason: 'private-access-stale', source });
}

const notificationAccess = {
  'image-load': 'read',
  'notification-list': 'read',
  'notification-categories': 'read',
  'notification-unread': 'read',
  'notification-detail': 'read',
  'notification-history': 'read',
  'notification-mark-read': 'write',
  'notification-policy': 'write',
  'notification-reply': 'write',
  'notification-upload': 'write',
  'notification-mark-all-read': 'write',
  'notification-poll-capabilities': 'read',
  'notification-templates': 'read',
  'notification-template-use': 'write'
} as const;

type NotificationWriteRequest = {
  expectedIdentityKey: string;
  expectedSessionEpoch: number;
  signal: AbortSignal;
  dispatchState: RequestDispatchState;
};

function trackNotificationWrite(
  access: NotificationAdapterAccess,
  dispatchState: RequestDispatchState
): NotificationAdapterAccess {
  const write = withRequestBeforeSend(access.fetcher, () => assertNotAborted(access.signal), dispatchState);
  return {
    ...access,
    fetcher: (url, init) => (/^(GET|HEAD)$/i.test(init?.method ?? 'GET') ? access.fetcher : write)(url, init)
  };
}

function linuxDoRequestOptions(access: NotificationAdapterAccess, signal?: AbortSignal) {
  return { fetcher: access.fetcher, signal, userAgent: access.userAgent || '' };
}

function confirmationSummary({ confirmed }: { confirmed: boolean }) {
  return { isConfirmed: confirmed };
}

const blockedNotificationReasons = {
  'login-required': 'login_required',
  'login-expired': 'login_required',
  'permission-denied': 'permission_denied',
  'verification-required': 'verification_required',
  ordinary: undefined
} satisfies Record<SourceErrorInfo['kind'], DiagnosticFields['reason']>;

function finishNotificationFailure(trace: DiagnosticTrace, source: NotificationSource, error: unknown) {
  const sourceError = sourceErrorFromUnknown(source, error);
  const blockedReason = blockedNotificationReasons[sourceError.kind];
  const reason =
    sourceError.reason === 'private-access-stale' ? 'stale' : (blockedReason ?? normalizeDiagnosticReason(error));
  const outcome = reason === 'canceled' || reason === 'stale' ? reason : blockedReason ? 'blocked' : 'failure';
  finishDiagnosticTrace(trace, outcome, { source, reason });
}

export function createNotificationGateway({
  adapters = notificationAdapters,
  onSessionExpired,
  privateAccessAllowed,
  privateWriteAllowed,
  readAccess,
  requestAccountRecheck,
  requestSessionEpoch,
  sourceAllowed
}: {
  adapters?: Record<NotificationSource, NotificationAdapter>;
  onSessionExpired: (source: NotificationSource, requestSessionEpoch: number) => void;
  privateAccessAllowed: NotificationPrivateAccessAllowed;
  privateWriteAllowed: NotificationPrivateAccessAllowed;
  readAccess: NotificationAccessReader;
  requestAccountRecheck: RequestAccountRecheck;
  requestSessionEpoch: (source: NotificationSource) => number;
  sourceAllowed: NotificationSourceAllowed;
}) {
  const runWithAccess = async <T, Operation extends keyof typeof notificationAccess>(
    source: NotificationSource,
    operation: Operation,
    {
      signal,
      expectedIdentityKey,
      expectedSessionEpoch
    }: (typeof notificationAccess)[Operation] extends 'write'
      ? NotificationWriteRequest
      : { signal?: AbortSignal; expectedIdentityKey?: string; expectedSessionEpoch?: number },
    run: (access: NotificationAdapterAccess, adapter: NotificationAdapter) => Promise<T>,
    summarize: (result: T) => DiagnosticFields = () => ({}),
    parentTrace?: DiagnosticTrace
  ) => {
    const trace = beginDiagnosticTrace('source', operation, { source, parentTraceId: parentTrace?.traceId });
    const read = notificationAccess[operation] === 'read';
    const requestEpoch = read ? (expectedSessionEpoch ?? requestSessionEpoch(source)) : expectedSessionEpoch;
    const accessAllowed = read ? privateAccessAllowed : privateWriteAllowed;
    let identityKey = expectedIdentityKey;
    const assertCurrent = () => {
      assertNotAborted(signal);
      if (!sourceAllowed(source)) throw Object.assign(new Error('内容源已停用'), { reason: 'source-disabled', source });
      if (requestSessionEpoch(source) !== requestEpoch || (identityKey && !accessAllowed(source, identityKey)))
        throw staleNotificationAccess(source);
    };
    try {
      if (requestEpoch === undefined || (!read && !expectedIdentityKey)) throw staleNotificationAccess(source);
      assertCurrent();
      const access = assertConfirmedAccess(source, await readAccess(source));
      if (expectedIdentityKey && access.identityKey !== expectedIdentityKey) throw staleNotificationAccess(source);
      identityKey = access.identityKey;
      assertCurrent();
      const authenticatedTransport = rejectUnauthorizedResponse(source, access.fetcher);
      let accountRecheck: Promise<boolean | void> | undefined;
      const linuxDoTransport: Fetcher = async (input, init) => {
        try {
          return await authenticatedTransport(input, init);
        } catch (error) {
          if (sourceErrorFromUnknown(source, error).reason !== 'http-401') throw error;
          assertCurrent();
          accountRecheck ??= Promise.resolve(requestAccountRecheck(source, requestEpoch, trace.traceId));
          if (/^(GET|HEAD)$/i.test(init?.method ?? 'GET')) {
            const confirmed = await withAbortableTimeout(accountRecheck, { signal: init?.signal ?? signal });
            if (confirmed) {
              assertCurrent();
              return authenticatedTransport(input, init);
            }
          }
          throw error;
        }
      };
      const fetcher = withFetchGuard(
        withDiagnosticFetcher(
          trace,
          withRequestBeforeSend(source === 'linuxdo' ? linuxDoTransport : authenticatedTransport, assertCurrent)
        ),
        assertCurrent
      );
      let result: T;
      try {
        result = await run({ ...access, fetcher, ...(signal ? { signal } : {}) }, adapters[source]);
      } catch (error) {
        assertCurrent();
        if (!accountRecheck) {
          if ((source === 'linuxdo' || source === 'nodeseek') && errorRequiresAccountRecheck(error)) {
            requestAccountRecheck(source, requestEpoch, trace.traceId);
          } else if (sourceErrorFromUnknown(source, error).reason === 'http-401') {
            onSessionExpired(source, requestEpoch);
          }
        }
        throw error;
      }
      // Stale views cannot consume private data. Receipts still belong to the original write.
      if (operation !== 'notification-reply' && operation !== 'notification-policy') assertCurrent();

      const summary = sourceDiagnosticSummary(result);
      const fields = summarize(result);
      if (summary) markDiagnosticStage(trace, 'parse', { source, ...summary });
      const unconfirmed = fields.isConfirmed === false;
      finishDiagnosticTrace(
        trace,
        summary?.isParseEmpty
          ? summary.validCount
            ? 'partial'
            : 'failure'
          : unconfirmed || summary?.hasDegradation
            ? 'partial'
            : 'success',
        {
          source,
          ...fields,
          ...(summary?.isParseEmpty ? { reason: 'parse_empty' } : unconfirmed ? { reason: 'unconfirmed' } : {})
        }
      );
      return result;
    } catch (error) {
      finishNotificationFailure(trace, source, error);
      throw error;
    }
  };

  const listPage = async (
    source: NotificationSource,
    options: {
      cursor?: string | null;
      categoryId?: string;
      expectedIdentityKey?: string;
      expectedSessionEpoch?: number;
      limit?: number;
      signal?: AbortSignal;
      unreadOnly?: boolean;
    } = {}
  ) =>
    runWithAccess(
      source,
      'notification-list',
      options,
      async (access, adapter) => {
        const page = await adapter.listPage({
          ...access,
          categoryId: options.categoryId,
          cursor: options.cursor,
          limit: options.limit,
          unreadOnly: options.unreadOnly
        });
        const nextCursor = nextPageCursor(page.hasMore, page.cursor, options.cursor);
        const hasMore = nextCursor !== undefined;
        const summary = sourceDiagnosticSummary(page);
        const quality = page.hasMore && !hasMore && page.quality === 'complete' ? 'partial' : page.quality;
        return annotateSourceDiagnosticSummary(
          { ...page, quality, cursor: nextCursor ?? null, hasMore },
          {
            parserVariant:
              source === 'nodeseek'
                ? 'nodeseek-notifications'
                : source === 'linuxdo'
                  ? 'discourse-notifications'
                  : 'yaohuo-notifications',
            ...summary,
            hasRepeatedCursor: Boolean(page.hasMore && page.cursor && page.cursor === options.cursor),
            hasDegradation: summary?.hasDegradation || (page.hasMore && !hasMore)
          }
        );
      },
      (page) => ({ itemCount: page.items.length, hasMore: page.hasMore, hasNextCursor: Boolean(page.cursor) })
    );

  return {
    listPage,

    async getCategories(source: NotificationSource, expectedIdentityKey?: string, signal?: AbortSignal) {
      return runWithAccess(
        source,
        'notification-categories',
        { signal, expectedIdentityKey },
        (access, adapter) => adapter.getCategories(access),
        (categories) => ({ itemCount: categories.length })
      );
    },

    async listAllPage(options: {
      cursors?: Partial<Record<NotificationSource, string | null>>;
      limit?: number;
      signal?: AbortSignal;
      sources: readonly NotificationSource[];
      unreadOnly?: boolean;
    }): Promise<NotificationBatchPage> {
      const requests = options.sources
        .filter((source) => options.cursors?.[source] !== null)
        .map((source) => ({ source, epoch: requestSessionEpoch(source) }));
      const settled = await Promise.allSettled(
        requests.map(({ source, epoch }) =>
          listPage(source, {
            cursor: options.cursors?.[source],
            expectedSessionEpoch: epoch,
            limit: options.limit,
            signal: options.signal,
            unreadOnly: options.unreadOnly
          })
        )
      );
      const pages: Partial<Record<NotificationSource, NotificationPage>> = {};
      const errors: NotificationBatchResult['errors'] = {};
      const nextCursors: NotificationBatchPage['nextCursors'] = Object.fromEntries(
        options.sources.map((source) => [source, null])
      );
      const qualities: NotificationBatchPage['qualities'] = {};
      settled.forEach((result, index) => {
        const { source, epoch } = requests[index]!;
        if (requestSessionEpoch(source) !== epoch) {
          qualities[source] = 'invalid';
          errors[source] = sourceErrorFromUnknown(source, staleNotificationAccess(source));
          return;
        }
        if (result.status === 'fulfilled') {
          qualities[source] = result.value.quality;
          if (result.value.quality !== 'invalid') pages[source] = result.value;
          const error = notificationPageError(result.value.quality);
          if (error) errors[source] = sourceErrorFromUnknown(source, error);
          nextCursors[source] = !error && result.value.hasMore ? result.value.cursor : null;
        } else {
          qualities[source] = 'invalid';
          errors[source] = sourceErrorFromUnknown(source, result.reason);
          nextCursors[source] = null;
        }
      });
      return {
        items: requests.flatMap(({ source }) => pages[source]?.items || []),
        errors,
        qualities,
        nextCursors,
        hasMore: Object.values(nextCursors).some((cursor) => cursor !== null)
      };
    },

    async readUnreadSnapshot(
      source: NotificationSource,
      options: {
        expectedIdentityKey?: string;
        expectedSessionEpoch?: number;
        includeDeliveryRows?: boolean;
        signal?: AbortSignal;
      } = {}
    ) {
      return runWithAccess(
        source,
        'notification-unread',
        options,
        (access, adapter) =>
          adapter.readUnreadSnapshot({ ...access, includeDeliveryRows: options.includeDeliveryRows }),
        (snapshot) => ({ count: snapshot.total })
      );
    },

    async loadDetail(
      item: ForumNotification,
      expectedIdentityKey: string,
      signal?: AbortSignal,
      parentTrace?: DiagnosticTrace,
      nodeSeekScan?: NodeSeekNotificationSearchIncomplete,
      expectedSessionEpoch?: number
    ): Promise<NotificationDetail> {
      return runWithAccess(
        item.source,
        'notification-detail',
        { signal, expectedIdentityKey, expectedSessionEpoch },
        (access, adapter) => adapter.loadDetail(item, nodeSeekScan ? { ...access, nodeSeekScan } : access),
        (detail) => ({
          hasContent: Boolean(detail.contentHtml || detail.contentText || detail.messages?.length),
          itemCount: detail.messages?.length || 0,
          hasTopic: Boolean(detail.topic),
          canReply: Boolean(detail.reply && !detail.reply.disabledReason)
        }),
        parentTrace
      );
    },

    async loadEarlierMessages(
      item: ForumNotification,
      cursor: string,
      expectedIdentityKey: string,
      signal?: AbortSignal,
      expectedSessionEpoch?: number
    ): Promise<NotificationMessagePage> {
      return runWithAccess(
        item.source,
        'notification-history',
        { signal, expectedIdentityKey, expectedSessionEpoch },
        async (access, adapter) => {
          const load = adapter.loadEarlierMessages;
          if (!load) throw new Error('该来源暂不支持会话历史分页');
          if (!cursor) throw new Error('私信历史游标不正确');
          return load(item, cursor, access);
        },
        (page) => ({ itemCount: page.messages.length, hasMore: Boolean(page.olderCursor) })
      );
    },

    async loadLaterMessages(
      item: ForumNotification,
      cursor: string,
      expectedIdentityKey: string,
      signal?: AbortSignal,
      expectedSessionEpoch?: number
    ): Promise<NotificationLaterMessagePage> {
      return runWithAccess(
        item.source,
        'notification-history',
        { signal, expectedIdentityKey, expectedSessionEpoch },
        (access, adapter) => {
          if (!adapter.loadLaterMessages) throw new Error('该来源暂不支持读取更新消息');
          if (!cursor) throw new Error('私信历史游标不正确');
          return adapter.loadLaterMessages(item, cursor, access);
        },
        (page) => ({ itemCount: page.messages.length, hasMore: Boolean(page.newerCursor) })
      );
    },

    async setPolicyAcceptance(
      item: ForumNotification,
      policy: DiscoursePostPolicy,
      accepted: boolean,
      request: NotificationWriteRequest & { assertPolicyCurrent: () => void }
    ) {
      return runWithAccess(
        item.source,
        'notification-policy',
        request,
        async (access) => {
          if (
            item.source !== 'linuxdo' ||
            item.target.type !== 'topic-post' ||
            (item.target.postId && item.target.postId !== policy.postId)
          ) {
            throw new Error('公告帖子信息不匹配，请重新打开公告');
          }
          return (await loadLinuxDoPolicy()).setLinuxDoPolicyAcceptance({
            ...access,
            policy,
            accepted,
            assertCurrent: request.assertPolicyCurrent,
            dispatchState: request.dispatchState
          });
        },
        confirmationSummary
      );
    },

    async markRead(
      item: ForumNotification,
      detail: NotificationDetail,
      request: NotificationWriteRequest & { privateTopicTimings?: Parameters<NotificationAdapter['markRead']>[3] }
    ) {
      return runWithAccess(
        item.source,
        'notification-mark-read',
        request,
        (access, adapter) =>
          adapter.markRead(
            item,
            detail,
            trackNotificationWrite(access, request.dispatchState),
            request.privateTopicTimings
          ),
        confirmationSummary
      );
    },

    async replyToConversation(item: ForumNotification, content: string, request: NotificationWriteRequest) {
      return runWithAccess(
        item.source,
        'notification-reply',
        request,
        async (access, adapter) => {
          if (!content.trim()) throw new Error('请输入回复内容');
          assertNotAborted(request.signal);
          return adapter.replyToConversation(item, content, trackNotificationWrite(access, request.dispatchState));
        },
        (receipt) => ({ isConfirmed: receipt.kind === 'confirmed' || receipt.kind === 'enqueued' })
      );
    },

    async uploadReplyImage(
      source: NotificationSource,
      options: NotificationWriteRequest & {
        file: NormalizedReplyImageAsset;
        nodeImageApiKey?: string;
        yaohuoBed?: YaohuoImageBed;
        beforeSend: () => void;
        privateConversationId?: string;
        onProgress?: (event: UploadProgressEvent) => void;
      }
    ) {
      return runWithAccess(source, 'notification-upload', options, async (access) => {
        assertNotAborted(options.signal);
        const fetcher: Fetcher = (input, init) =>
          withRequestBeforeSend(
            access.fetcher,
            () => {
              assertNotAborted(options.signal);
              options.beforeSend();
            },
            init?.method === 'POST' ? options.dispatchState : undefined
          )(input, init);
        const transport = {
          fetcher,
          signal: options.signal,
          onProgress: options.onProgress,
          timeoutMs: access.timeoutMs
        };
        const { uploadHostedForumMedia, uploadLinuxDoReplyImage } = await loadComposerMedia();
        let imageUrl: string;
        if (source === 'linuxdo') {
          if (!options.privateConversationId) throw new Error('无法确认私信上传目标');
          imageUrl = await uploadLinuxDoReplyImage(
            options.file,
            {
              ...transport,
              userAgent: access.userAgent,
              expectedIdentityKey: access.identityKey,
              sessionEpoch: options.expectedSessionEpoch
            },
            { kind: 'private-conversation', conversationId: options.privateConversationId }
          );
        } else {
          const target =
            source === 'nodeseek'
              ? ({ source, apiKey: options.nodeImageApiKey || '' } as const)
              : ({ source, kind: 'image', bed: options.yaohuoBed } as const);
          imageUrl = await uploadHostedForumMedia(options.file, target, transport);
        }
        assertNotAborted(options.signal);
        return { markup: (await loadImageUpload()).replyImageMarkupForSource(source, imageUrl, options.file.name) };
      });
    },

    async resolveLinuxDoUpload(shortUrl: string, expectedIdentityKey: string, signal?: AbortSignal) {
      return runWithAccess('linuxdo', 'image-load', { signal, expectedIdentityKey }, async (access) =>
        (await loadLinuxDoUploadUrls()).resolveLinuxDoUpload({ shortUrl, ...linuxDoRequestOptions(access, signal) })
      );
    },
    async loadLinuxDoPollCapabilities(expectedIdentityKey: string, signal?: AbortSignal) {
      return runWithAccess(
        'linuxdo',
        'notification-poll-capabilities',
        { signal, expectedIdentityKey },
        async (access) =>
          (await loadLinuxDoPollCapabilitiesModule()).fetchLinuxDoPollCapabilities({
            ...linuxDoRequestOptions(access, signal),
            expectedIdentityKey
          })
      );
    },

    async loadLinuxDoTemplates(expectedIdentityKey: string, signal?: AbortSignal) {
      return runWithAccess('linuxdo', 'notification-templates', { signal, expectedIdentityKey }, async (access) =>
        (await loadLinuxDoTemplatesModule()).fetchLinuxDoTemplates(linuxDoRequestOptions(access, signal))
      );
    },

    async recordLinuxDoTemplateUse(id: string, request: NotificationWriteRequest) {
      return runWithAccess('linuxdo', 'notification-template-use', request, async (access) =>
        (await loadLinuxDoTemplatesModule()).recordLinuxDoTemplateUse({
          ...linuxDoRequestOptions(trackNotificationWrite(access, request.dispatchState), request.signal),
          id
        })
      );
    },

    async markAllRead(source: NotificationSource, request: NotificationWriteRequest) {
      return runWithAccess(
        source,
        'notification-mark-all-read',
        request,
        async (access, adapter) => {
          const markAllRead = adapter.markAllRead;
          return markAllRead
            ? markAllRead(trackNotificationWrite(access, request.dispatchState))
            : { confirmed: false, message: '该站点需要逐条打开消息' };
        },
        confirmationSummary
      );
    }
  };
}
