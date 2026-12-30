import type { Source, SessionSource } from '@/domain/forum/sourceCatalog';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
import type { Category } from '@/domain/forum/models';
import type { TopicListItemStateSource } from '@/domain/forum/topicListItemState';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { RequestReadVerification } from '@/forum/readRecovery';
import type { AccountCheckAction, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type { SearchReadGateway } from '@/sources/readGateway';

export type SearchRouteRuntimeValue = {
  enabledSources: Source[];
  account: {
    linuxDoVerificationVisible: boolean;
    readGateway: SearchReadGateway;
    reconcileAccountStatus: (source: SessionSource, action?: AccountCheckAction) => Promise<AccountReconcileResult>;
    requestReadVerification: RequestReadVerification;
    sessionViewModels: SiteSessionViewModels;
    showYaohuoLogin: (message?: string) => void;
  };
  catalogCategories: Category[];
  notify: (message: string) => void;
  topicStateIndex: TopicListItemStateSource;
};

export const { Provider: SearchRouteRuntimeProvider, useRuntime: useSearchRouteRuntime } =
  createRouteRuntime<SearchRouteRuntimeValue>('SearchRouteRuntimeProvider');
