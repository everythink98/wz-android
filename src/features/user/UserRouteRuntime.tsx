import type { Source, SessionSource } from '@/domain/forum/sourceCatalog';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import type { ReaderView, ReaderCommand } from '@/domain/reader/readerRecordState';
import type { RequestReadVerification } from '@/forum/readRecovery';
import type { UserReadGateway } from '@/sources/readGateway';
import type { AccountCheckAction, SiteSessionViewModel } from '@/domain/session/siteSessionState';

export type UserRouteRuntimeValue = {
  enabledSources: Source[];
  account: {
    readGateway: UserReadGateway;
    yaohuoSession?: Pick<SiteSessionViewModel, 'restoredAccountPending'>;
    reconcileAccountStatus: (source: SessionSource, action?: AccountCheckAction) => Promise<unknown>;
    openLogin: (site: SessionSource, message?: string) => void;
    requestReadVerification: RequestReadVerification;
    showYaohuoLogin: (message?: string) => void;
  };
  nodeSeekMessaging: { identityKey: string | undefined; available: boolean };
  notify: (message: string) => void;
  topicStateIndex: TopicListItemStateSource;
  reader: {
    commit: (command: ReaderCommand) => void;
    data: Pick<ReaderView, 'followedUsers'>;
    dataRef: { current: Pick<ReaderView, 'followedUsers'> };
  };
};

export const { Provider: UserRouteRuntimeProvider, useRuntime: useUserRouteRuntime } =
  createRouteRuntime<UserRouteRuntimeValue>('UserRouteRuntimeProvider');
