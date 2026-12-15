import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { renderHook, waitFor } from '@testing-library/react-native';
import { actAndWait } from '../../helpers/actAndWait';
import { useSearchController } from '@/features/search/useSearchController';
import type { Source } from '@/domain/forum/models';
import { isSessionSource, type SessionSource } from '@/domain/forum/sourceCatalog';
import { projectContentSourcePreferences } from '@/domain/reader/contentSourcePreferences';
import { resolveForumReadPlan, type ForumReadOperation } from '@/domain/forum/readPlan';
import { appQueryClient } from '@/platform/query/serverState';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import type { ReadGateway } from '@/sources/readGateway';
import {
  confirmedSessionSnapshot,
  createLoggedInSession,
  projectTestAccountSessions,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { QueryTestWrapper } from '../QueryTestWrapper';

jest.mock('@react-native-async-storage/async-storage', () => require('../storageMock').createEmptyAsyncStorageMock());

const defaultSearchSources = projectContentSourcePreferences(undefined).enabledSources;
const sessions = projectTestAccountSessions(
  createSiteSessionStates({
    linuxdo: createLoggedInSession('linuxdo', { cookieSummary: ['session-present'] }),
    nodeseek: createLoggedInSession('nodeseek', { cookieSummary: ['session-present'] })
  })
);

function createGateway(searchTopics: ReadGateway['searchTopics']) {
  return {
    getReadPlan: (source: Source, operation: ForumReadOperation) =>
      resolveForumReadPlan(
        source,
        operation,
        true,
        isSessionSource(source) ? confirmedSessionSnapshot(source, `${source}:test`, 0) : undefined
      ),
    searchSemanticTopics: jest.fn(async () => ({ items: [], errors: {}, hasMore: false, nextPage: null })),
    searchTagOptions: jest.fn(async () => []),
    searchUserOptions: jest.fn(async () => []),
    searchTopics
  } as unknown as ReadGateway;
}

describe('useSearchController V2EX/SOV2EX query & error handling (#33)', () => {
  afterEach(() => {
    appQueryClient.clear();
  });

  it('rejects pure-exclude queries before calling searchTopics and maps SOV2EX invalid-query errors', async () => {
    const searchTopics = jest.fn<ReadGateway['searchTopics']>(async () => {
      throw Object.assign(new Error('too long keyword'), { status: 400, reason: 'invalid-query' });
    });
    const notify = jest.fn<(message: string) => void>();
    const readGateway = createGateway(searchTopics);

    const { result } = await renderHook(
      () =>
        useSearchController({
          active: true,
          categories: [],
          enabledSearchSources: defaultSearchSources,
          linuxDoVerificationActive: false,
          notify,
          readGateway,
          reconcileIdentityStatus: jest.fn(async (source: SessionSource) => ({
            status: 'same' as const,
            session: createLoggedInSession(source, { cookieSummary: ['session-present'] })
          })),
          sessionEpochs: initialForumSessionEpochs,
          sessionViewModels: sessions,
          showLinuxDoVerification: jest.fn<() => void>(),
          showNodeSeekVerification: jest.fn<() => void>(),
          showYaohuoLogin: jest.fn<() => void>()
        }),
      { wrapper: QueryTestWrapper }
    );

    await actAndWait(() => result.current.runSearch({ source: 'v2ex', query: '-excludeonly' }));

    expect(notify).toHaveBeenCalledWith('请输入至少一个搜索关键词');
    expect(searchTopics).not.toHaveBeenCalled();

    await actAndWait(() => result.current.runSearch({ source: 'v2ex', query: 'android' }));

    await waitFor(() => {
      const group = result.current.searchGroups.find((item) => item.source === 'v2ex');
      expect(group).toMatchObject({
        error: 'too long keyword',
        errorKind: 'invalid-query'
      });
    });
  });
});
