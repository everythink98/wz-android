import type { Source, SessionSource } from '@/domain/forum/sourceCatalog';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { Category } from '@/domain/forum/models';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '@/platform/query/readRecovery';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { ForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadGateway } from '@/sources/readGateway';

export type SearchRouteRuntimeValue = {
  enabledSources: Source[];
  account: {
    linuxDoVerificationVisible: boolean;
    readGateway: ReadGateway;
    reconcileAccountStatus: (source: SessionSource) => Promise<AccountReconcileResult>;
    requestNodeSeekVerification: (message: string, recovery?: ReadRecovery) => void;
    sessionEpochs: ForumSessionEpochs;
    sessionViewModels: SiteSessionViewModels;
    showLinuxDoVerification: (message?: string, recovery?: ReadRecovery) => void | boolean | Promise<void | boolean>;
    showYaohuoLogin: (message?: string, recovery?: ReadRecovery) => void;
  };
  catalogCategories: Category[];
  notify: (message: string) => void;
  topicStateIndex: TopicListItemStateSource;
};

export const { Provider: SearchRouteRuntimeProvider, useRuntime: useSearchRouteRuntime } =
  createRouteRuntime<SearchRouteRuntimeValue>('SearchRouteRuntimeProvider');
