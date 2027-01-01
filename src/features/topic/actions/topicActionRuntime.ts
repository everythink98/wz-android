import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { RefObject } from 'react';

import type { Reply, Source, Topic, TopicDetail, TopicPoll } from '@/domain/forum/models';
import type { ForumReadPlans } from '@/domain/forum/readPlan';
import type { ReadResumeOutcome, RequestAccountRecheck } from '@/domain/session/sessionContracts';
import type { SessionSite, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { Fetcher } from '@/platform/network/request';
import type { NetworkReads } from '@/platform/network/networkProxySession';
import type { WriteFailureReceipt } from '@/platform/network/writeOutcome';
import type { LinuxDoVerificationRequest } from '@/forum/readRecovery';
import type { ForumWrites, PostVoteCheck } from '@/forum/forumWrites';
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
  applyResult?: () => void | Promise<void>;
  refresh?: 'failed' | (() => Promise<ReadResumeOutcome>);
  successMessage?: string | ((sync: CompletedMutation['sync']) => string);
};

export type MutationInput = {
  intent: 'write' | 'verify';
  actionKey: string;
  // A session reservation spans topics and reconciles its own in-flight reads.
  reservation?: 'session';
  postVote?: PostVoteCheck;
  busy: boolean;
  decision: Omit<TopicActionDecisionRequest, 'pending'>;
  task: (
    ticket: WritableSessionTicket,
    delivery: TopicWriteDelivery,
    target: ReplyViewKeys
  ) => Promise<MutationCompletion>;
  trace: DiagnosticTrace;
  isCurrent?: () => boolean;
  editTarget?: ReplyEditTarget;
};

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
  getReadRouteSignal: NetworkReads['signal'];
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
    | 'getTopicExtras'
    | 'getReplies'
    | 'getReply'
    | 'getLinuxDoInteractionConfig'
    | 'getEmojiUrls'
  >;
  replyView: Pick<ReplyViewKeys, 'detailKey' | 'repliesKey'> & { access: ForumReadPlans<'topic' | 'replies'> };
  refreshTopicReplies: (command?: ReplyRefreshCommand, trace?: DiagnosticTrace) => Promise<ReadResumeOutcome>;
  refreshWholeTopic: () => Promise<ReadResumeOutcome>;
  siteSessionViewModels: SiteSessionViewModels;
  topicDetail: TopicDetail | null;
  topicReplies: Reply[];
  topicSession: TopicSessionController;
};

type TopicActionExecutor = (topic: Topic, variables: MutationInput) => Promise<TopicMutationResult>;

type TopicActionView = Pick<
  TopicActionsRuntime,
  'active' | 'topicDetail' | 'topicReplies' | 'replyView' | 'refreshTopicReplies'
> & {
  scope: string;
  selectedTopicKey: string;
  replyComposerIntent: TopicSessionController['state']['replyComposerIntent'];
};

// Actions can start from a selected summary while the detail is still loading.
type ActionTopic = Topic &
  Pick<TopicDetail, 'commentId' | 'bookmarked' | 'bookmarkId' | 'collected' | 'collectionCount' | 'pendingOpening'>;

export type TopicActionScope = {
  actionTopic: ActionTopic;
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
};

export type TopicWriteControls = {
  assertWritableTicket(ticket: WritableSessionTicket, serverConfirmed?: boolean): void;
  assertReplyNotEnded(): void;
  reject401Fetcher: Fetcher;
  writeTarget(topic: Topic, ticket: WritableSessionTicket, quotedFloor?: number): ReplyViewKeys;
  ownsActionVisit(): boolean;
  currentWritableTicket(ticket: WritableSessionTicket): boolean;
  executeMutation: TopicActionExecutor;
  actionPhase(key: string, live?: ForumWrites, poll?: TopicPoll): 'sending' | 'awaiting-read' | 'accepted' | undefined;
  reportAccountError(
    error: unknown,
    ticket: WritableSessionTicket | undefined,
    trace?: DiagnosticTrace,
    ownsRoute?: () => boolean
  ): void;
};

export type TopicMutationTools = Pick<TopicActionsRuntime, 'notify'> &
  Pick<TopicWriteControls, 'writeTarget' | 'executeMutation'> &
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
  Pick<TopicWriteControls, 'assertReplyNotEnded' | 'reject401Fetcher' | 'currentWritableTicket'> &
  Pick<TopicActionScope, 'actionTopic' | 'assertCurrentReplyEdit' | 'currentViewRef'>;
