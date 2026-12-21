import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { Source } from '@/domain/forum/sourceCatalog';
import type { TopicCreationSource } from '@/domain/forum/topicComposer';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { AccountVerificationRequest } from '@/platform/query/readRecovery';
import type { Fetcher } from '@/platform/network/request';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadGateway } from '@/sources/readGateway';

export type TopicComposerRouteRuntimeValue = {
  enabledSources: Source[];
  sessions: SiteSessionViewModels;
  sessionEpochs: ForumSessionEpochs;
  appActive: boolean;
  fetcher: Fetcher;
  ensureNetworkProxyReady: () => Promise<void>;
  ensureWritableSession: (source: TopicCreationSource) => Promise<WritableSessionTicket>;
  isWritableSessionTicketCurrent: (ticket: WritableSessionTicket) => boolean;
  onSessionExpired: (source: TopicCreationSource, requestSessionEpoch: number) => void;
  requestAccountRecheck: (source: TopicCreationSource, requestSessionEpoch: number, parentTraceId?: string) => void;
  ensureNodeImageApiKey: () => Promise<string | null>;
  getUserAgent: (source: TopicCreationSource) => string;
  getEmojiUrls: ReadGateway['getEmojiUrls'];
  getReadPlan: ReadGateway['getReadPlan'];
  getLinuxDoTopicCreationContext: ReadGateway['getLinuxDoTopicCreationContext'];
  getTopicEditContext: ReadGateway['getTopicEditContext'];
  getTopic: ReadGateway['getTopic'];
  checkAccount: (source: TopicCreationSource) => void;
  openAccount: (
    source: TopicCreationSource,
    message?: string,
    request?: AccountVerificationRequest
  ) => void | Promise<boolean>;
  notify: (message: string) => void;
};

export const { Provider: TopicComposerRouteRuntimeProvider, useRuntime: useTopicComposerRouteRuntime } =
  createRouteRuntime<TopicComposerRouteRuntimeValue>('TopicComposerRouteRuntimeProvider');
