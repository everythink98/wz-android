import { afterEach, describe, expect, it } from '@jest/globals';
import { waitFor } from '@testing-library/react-native';
import { appQueryClient } from '@/platform/query/serverState';
import { groupOf, renderSearch, runSearch } from './searchControllerFixture';

describe('useSearchController V2EX/SOV2EX query & error handling (#33)', () => {
  afterEach(() => {
    appQueryClient.clear();
  });

  it('rejects pure-exclude queries before calling searchTopics and maps SOV2EX invalid-query errors', async () => {
    const { hook, notify, searchTopics } = await renderSearch({
      categories: [],
      preserveGatewayReadPlan: true,
      searchTopics: async () => {
        throw Object.assign(new Error('too long keyword'), { status: 400, reason: 'invalid-query' });
      }
    });
    await runSearch(hook, { source: 'v2ex', query: '-excludeonly' });

    expect(notify).toHaveBeenCalledWith('请输入至少一个搜索关键词');
    expect(searchTopics).not.toHaveBeenCalled();

    await runSearch(hook, { source: 'v2ex', query: 'android' });

    await waitFor(() => {
      const group = groupOf(hook, 'v2ex');
      expect(group).toMatchObject({
        error: 'too long keyword',
        errorKind: 'invalid-query'
      });
    });
  });
});
