import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import type { RefObject } from 'react';

import type { Reply, Source, Topic, TopicDetail } from '@/domain/forum/models';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import type { SessionSite, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { Fetcher } from '@/platform/network/request';
import type { LinuxDoVerificationRequest } from '@/platform/query/readRecovery';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadGateway } from '@/sources/readGateway';
import type { ReplyEditTarget, ReplyRefreshCommand } from '../model/types';
import type { TopicSessionController } from '../useTopicSessionController';
import type { TopicActionDecisionFor, TopicActionDecisionRequest } from './topicActionDecision';

export type ReplyCache = InfiniteData<{ items: Reply[]; [key: string]: unknown }, unknown>;

export type MutationCompletion = {
  applyResult?: (variables: MutationVariables) => void | Promise<void>;
  afterSuccess?: (variables: MutationVariables) => Promise<boolean>;
  successMessage?: string | ((refreshed: boolean | undefined) => string);
};

export type ActionCacheKeys = {
  detailKey: QueryKey;
  replyKeys: readonly QueryKey[];
  repliesKey: QueryKey;
  repliesReadPlanScope: string;
  quotedReplyKey?: QueryKey;
};

export type MutationVariables = ActionCacheKeys & {
  actionKey: string;
  busy: boolean;
  decision: TopicActionDecisionRequest;
  ticket: WritableSessionTicket;
  source: Source;
  task: (ticket: WritableSessionTicket) => Promise<MutationCompletion>;
  topicId: string;
  trace: DiagnosticTrace;
  isCurrent?: () => boolean;
  editTarget?: ReplyEditTarget;
  applyOptimistic?: (keys: ActionCacheKeys) => void | (() => void);
};

export type MutationInput = Omit<MutationVariables, keyof ActionCacheKeys | 'ticket' | 'source' | 'topicId'>;

export type TopicActionsRuntime = {
  active: boolean;
  openOriginalPage?: (url: string) => void;
  isRouteFocused?: () => boolean;
  sessionEpochs: ForumSessionEpochs;
  linuxDoUserAgent: () => string;
  openLogin: (site: SessionSite, message?: string) => void;
  showLinuxDoVerification: (message: string, request: LinuxDoVerificationRequest) => void;
  ensureNodeImageApiKey: () => Promise<string | null>;
  ensureWritableSession: (source: SessionSite) => Promise<WritableSessionTicket>;
  fetcher: Fetcher;
  isWritableSessionTicketCurrent: (ticket: WritableSessionTicket) => boolean;
  getNodeSeekUserAgent: () => string;
  notify: (message: string) => void;
  onSessionExpired: (source: SessionSite, requestSessionEpoch: number) => void;
  requestAccountRecheck: RequestAccountRecheck;
  readGateway: Pick<
    ReadGateway,
    'getReadPlan' | 'getTopic' | 'getReplies' | 'getReply' | 'getLinuxDoInteractionConfig' | 'getEmojiUrls'
  >;
  replyWindowOwner?: string;
  refreshTopicReplies: (command?: ReplyRefreshCommand, trace?: DiagnosticTrace) => Promise<unknown>;
  refreshWholeTopic: () => Promise<unknown>;
  siteSessionViewModels: SiteSessionViewModels;
  topicDetail: TopicDetail | null;
  topicReplies: Reply[];
  topicSession: TopicSessionController;
};

type TopicActionExecutor = (topic: Topic, variables: MutationInput) => Promise<boolean>;

type TopicActionView = Pick<TopicActionsRuntime, 'active' | 'topicDetail' | 'topicReplies'> & { scope: string };

// Actions can start from a selected summary while the detail is still loading.
type ActionTopic = Topic &
  Pick<TopicDetail, 'commentId' | 'bookmarked' | 'bookmarkId' | 'collected' | 'collectionCount'>;

export type TopicActionContext = TopicActionsRuntime &
  TopicWriteControls & {
    actionTopic: ActionTopic | null;
    actionDialogSignal(): AbortSignal | null;
    scope: string;
    currentViewRef: RefObject<TopicActionView>;
    queryClient: QueryClient;
    decisionFor: TopicActionDecisionFor;
    assertCurrentReplyEdit(
      target: ReplyEditTarget,
      ticket: WritableSessionTicket,
      source: Source,
      topicId: string,
      repliesKey: QueryKey,
      serverConfirmed?: boolean
    ): void;
    isActionReserved(key: string): boolean;
    refreshRepliesAfterWrite(topic: Topic, trace: DiagnosticTrace, command: ReplyRefreshCommand): Promise<boolean>;
  };

export type TopicWriteControls = {
  assertWritableTicket(ticket: WritableSessionTicket, serverConfirmed?: boolean): void;
  assertReplyNotEnded(): void;
  authenticatedFetcher: Fetcher;
  cacheKeys(topic: Topic, ticket?: WritableSessionTicket, quotedFloor?: number): ActionCacheKeys;
  ownsActionVisit(): boolean;
  currentWritableTicket(ticket: WritableSessionTicket): boolean;
  executeMutation: TopicActionExecutor;
  getReplyComposerIntent(): TopicSessionController['state']['replyComposerIntent'];
  needsActionCheck(actionKey: string): boolean;
  reportAccountError(
    error: unknown,
    ticket: WritableSessionTicket | undefined,
    trace: DiagnosticTrace,
    ownsRoute?: () => boolean
  ): void;
  setUnknownAction(actionKey: string, unknown: boolean): void;
};
