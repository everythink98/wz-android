import type { Source, SessionSource } from '@/domain/forum/sourceCatalog';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { Fetcher } from '@/platform/network/request';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { TopicReadGateway } from '@/sources/readGateway';
import type { ReaderView, ReaderCommand } from '@/domain/reader/readerRecordState';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { LinuxDoPacketAuthorization, RequestAccountRecheck } from '@/domain/session/sessionContracts';
import type { LinuxDoVerificationRequest, ReadRecovery } from '@/platform/query/readRecovery';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import type { ReaderStyleContextValue } from '@/ui/theme/ReaderStyleProvider';

import type { TopicEntryPrefetch } from './model/topicEntryQuery';

export type TopicRouteRuntimeValue = {
  entryPrefetch?: TopicEntryPrefetch;
  enabledSources: Source[];
  account: {
    beginLinuxDoPacketAuthorization?: () => LinuxDoPacketAuthorization | null;
    sessionEpochs: ForumSessionEpochs;
    sessionViewModels: SiteSessionViewModels;
    ensureNodeImageApiKey: () => Promise<string | null>;
    ensureWritableSession: (source: SessionSource) => Promise<WritableSessionTicket>;
    isWritableSessionTicketCurrent: (ticket: WritableSessionTicket) => boolean;
    getLinuxDoUserAgent: () => string;
    getNodeSeekUserAgent: () => string;
    nodeSeekUserId: number | null;
    onSessionExpired: (source: SessionSource, requestSessionEpoch: number) => void;
    requestAccountRecheck: RequestAccountRecheck;
    readGateway: TopicReadGateway;
    reconcileAccountStatus: (source: SessionSource) => Promise<unknown>;
    openLogin: (site: SessionSource, message?: string) => void;
    requestNodeSeekVerification: (message: string, recovery: ReadRecovery) => void;
    showLinuxDoVerification: (
      message?: string,
      request?: LinuxDoVerificationRequest
    ) => void | boolean | Promise<void | boolean>;
    showYaohuoLogin: (message?: string) => void;
    requestYaohuoVerification: (message: string, recovery: ReadRecovery) => boolean | void;
  };
  appActive: boolean;
  contentWidth: number;
  ensureNetworkProxyReady: () => Promise<void>;
  fetcher: Fetcher;
  networkProxyWebViewBlockMessage: string;
  nodeSeekMediaUserAgent: string;
  notify: (message: string) => void;
  reader: {
    commit: (command: ReaderCommand) => void;
    data: ReaderView;
    dataRef: { current: ReaderView };
  };
  readerStyle: ReaderStyleContextValue;
};

export const { Provider: TopicRouteRuntimeProvider, useRuntime: useTopicRouteRuntime } =
  createRouteRuntime<TopicRouteRuntimeValue>('TopicRouteRuntimeProvider');
