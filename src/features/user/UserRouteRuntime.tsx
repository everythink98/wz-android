import type { Source, SessionSource } from '@/domain/forum/sourceCatalog';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import type { ReaderView, ReaderCommand } from '@/domain/reader/readerRecordState';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadGateway } from '@/sources/readGateway';

export type UserRouteRuntimeValue = {
  enabledSources: Source[];
  account: {
    readGateway: ReadGateway;
    reconcileAccountStatus: (source: SessionSource) => Promise<unknown>;
    openLogin: (site: SessionSource, message?: string) => void;
    requestNodeSeekVerification: (message: string, recovery: ReadRecovery) => void;
    sessionEpochs: ForumSessionEpochs;
    showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
    showYaohuoLogin: (message?: string, recovery?: ReadRecovery) => void;
  };
  nodeSeekMessaging: { identityKey: string | undefined; available: boolean };
  notify: (message: string) => void;
  topicStateIndex: TopicListItemStateSource;
  reader: {
    commit: (command: ReaderCommand) => void;
    data: ReaderView;
    dataRef: { current: ReaderView };
  };
};

export const { Provider: UserRouteRuntimeProvider, useRuntime: useUserRouteRuntime } =
  createRouteRuntime<UserRouteRuntimeValue>('UserRouteRuntimeProvider');
