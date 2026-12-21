import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { RefObject } from 'react';

import type { Reply, Source, Topic, TopicDetail } from '@/domain/forum/models';
import type { ReadResumeOutcome, RequestAccountRecheck } from '@/domain/session/sessionContracts';
import type { SessionSite, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { Fetcher } from '@/platform/network/request';
import type { WriteFailureReceipt } from '@/platform/network/writeOutcome';
import type { LinuxDoVerificationRequest } from '@/platform/query/readRecovery';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadGateway } from '@/sources/readGateway';
import type { ReplyEditTarget, ReplyRefreshCommand } from '../model/types';
import type { TopicSessionController } from '../useTopicSessionController';
import type { TopicActionDecisionFor, TopicActionDecisionRequest } from './topicActionDecision';

import type { TopicWriteDelivery } from './topicActionDelivery';
import type { ReplyViewKeys } from '../model/topicReplyViews';

export type CompletedMutation = {
  receipt: 'confirmed' | 'enqueued' | 'checked';
  sync: 'applied' | 'refresh-failed' | 'skipped';
  page: 'current' | 'stale';
};

export type TopicMutationResult =
  | CompletedMutation
  | { receipt: 'not-sent'; page: 'current' | 'stale'; reason?: 'canceled' }
  | { receipt: Exclude<WriteFailureReceipt, 'confirmed' | 'not-sent'>; page: 'current' | 'stale' };

export type MutationCompletion = {
  receipt: CompletedMutation['receipt'];
  // The original account's cache can still be reconciled when its page has lost focus.
  reconcileCache?: () => void;
  applyResult?: (variables: MutationVariables) => void | Promise<void>;
  refresh?: 'failed' | ((variables: MutationVariables) => Promise<ReadResumeOutcome>);
  successMessage?: string | ((sync: CompletedMutation['sync']) => string);
};

export type ActionCacheKeys = ReplyViewKeys;

export type MutationVariables = ActionCacheKeys & {
  intent: 'write' | 'verify';
  actionKey: string;
  busy: boolean;
  decision: TopicActionDecisionRequest;
  ticket: WritableSessionTicket;
  source: Source;
  task: (ticket: WritableSessionTicket, delivery: TopicWriteDelivery) => Promise<MutationCompletion>;
  topicId: string;
  trace: DiagnosticTrace;
  isCurrent?: () => boolean;
  editTarget?: ReplyEditTarget;
  applyOptimistic?: (keys: ActionCacheKeys) => void | (() => void);
};

export type MutationInput = Omit<MutationVariables, keyof ActionCacheKeys | 'ticket' | 'source' | 'topicId'>;

export type TopicActionsRuntime = {
  active: boolean;
  isRouteFocused: () => boolean;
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
    | 'getReadPlan'
    | 'getReadPlans'
    | 'getTopic'
    | 'getReplies'
    | 'getReply'
    | 'getLinuxDoInteractionConfig'
    | 'getEmojiUrls'
  >;
  replyWindowOwner?: string;
  refreshTopicReplies: (command?: ReplyRefreshCommand, trace?: DiagnosticTrace) => Promise<ReadResumeOutcome>;
  refreshWholeTopic: () => Promise<ReadResumeOutcome>;
  siteSessionViewModels: SiteSessionViewModels;
  topicDetail: TopicDetail | null;
  topicReplies: Reply[];
  topicSession: TopicSessionController;
};

type TopicActionExecutor = (topic: Topic, variables: MutationInput) => Promise<TopicMutationResult>;

type TopicActionView = Pick<TopicActionsRuntime, 'active' | 'topicDetail' | 'topicReplies'> & { scope: string };

// Actions can start from a selected summary while the detail is still loading.
type ActionTopic = Topic &
  Pick<TopicDetail, 'commentId' | 'bookmarked' | 'bookmarkId' | 'collected' | 'collectionCount'>;

export type TopicActionScope = {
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
  refreshRepliesAfterWrite(
    topic: Topic,
    trace: DiagnosticTrace,
    command: ReplyRefreshCommand
  ): Promise<ReadResumeOutcome>;
};

export type TopicWriteControls = {
  assertWritableTicket(ticket: WritableSessionTicket, serverConfirmed?: boolean): void;
  assertReplyNotEnded(): void;
  reject401Fetcher: Fetcher;
  cacheKeys(topic: Topic, ticket?: WritableSessionTicket, quotedFloor?: number): ActionCacheKeys;
  ownsActionVisit(): boolean;
  currentWritableTicket(ticket: WritableSessionTicket): boolean;
  executeMutation: TopicActionExecutor;
  getReplyComposerIntent(): TopicSessionController['state']['replyComposerIntent'];
  needsActionCheck(actionKey: string): boolean;
  reportAccountError(
    error: unknown,
    ticket: WritableSessionTicket | undefined,
    trace?: DiagnosticTrace,
    ownsRoute?: () => boolean
  ): void;
};

export type TopicMutationTools = Pick<TopicActionsRuntime, 'notify'> &
  Pick<TopicWriteControls, 'cacheKeys' | 'executeMutation'> &
  Pick<TopicActionScope, 'queryClient'>;

export type ReplyEditingTools = Pick<
  TopicActionsRuntime,
  | 'active'
  | 'sessionEpochs'
  | 'linuxDoUserAgent'
  | 'ensureWritableSession'
  | 'siteSessionViewModels'
  | 'topicReplies'
  | 'topicSession'
> &
  Pick<
    TopicWriteControls,
    'assertReplyNotEnded' | 'reject401Fetcher' | 'currentWritableTicket' | 'getReplyComposerIntent'
  > &
  Pick<TopicActionScope, 'actionTopic' | 'assertCurrentReplyEdit'>;
