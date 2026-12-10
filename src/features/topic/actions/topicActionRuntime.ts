import type { InfiniteData, QueryKey } from '@tanstack/react-query';

import type { Reply, Source, Topic, TopicDetail } from '@/domain/forum/models';
import type { RequestAccountRecheck } from '@/domain/session/sessionContracts';
import type { SessionSite, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import type { Fetcher, RequestDispatchState } from '@/platform/network/request';
import type { LinuxDoVerificationRequest } from '@/platform/query/readRecovery';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadGateway } from '@/sources/readGateway';
import type { ReplyEditTarget, ReplyRefreshCommand } from '../model/types';
import type { TopicSessionController } from '../useTopicSessionController';
import type { TopicActionDecisionRequest } from './topicActionDecision';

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

export type ReplyDelivery = { dispatchState: RequestDispatchState; status?: number };

export type TopicActionsRuntime = {
  active: boolean;
  openOriginalPage?: (url: string) => void;
  isRouteFocused?: () => boolean;
  sessionEpochs: ForumSessionEpochs;
  linuxDoUserAgent: () => string;
  showLinuxDoVerification: (message?: string, request?: LinuxDoVerificationRequest) => void;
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

export type TopicActionExecutor = (topic: TopicDetail, variables: MutationInput) => Promise<boolean>;

export type TopicActionView = Pick<TopicActionsRuntime, 'active' | 'topicDetail' | 'topicReplies'> & { scope: string };

export type TopicWriteControls = {
  assertWritableTicket(ticket: WritableSessionTicket, serverConfirmed?: boolean): void;
  assertReplyNotEnded(): void;
  authenticatedFetcher: Fetcher;
  cacheKeys(topic: Topic, ticket?: WritableSessionTicket, quotedFloor?: number): ActionCacheKeys;
  captureConfirmation(): () => boolean;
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
