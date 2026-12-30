import { describe, expect, it, vi } from 'vitest';

const { emptySecureStore } = await vi.hoisted(() => import('../../tests/helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);

import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { searchTopics } from './searchRead';

describe('search read', () => {
  it.each([0, -1e20, 1.5, Infinity])('does not dispatch an invalid search page %j', async (page) => {
    const fetcher = vi.fn(async () => new Response(''));
    await expect(searchTopics({ source: 'yaohuo', query: 'test', page, fetcher })).resolves.toMatchObject({
      items: [],
      hasMore: false,
      nextPage: null
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('uses the positive query for Yaohuo and filters excluded or blank titles', async () => {
    const read = (rows: string[]) =>
      searchTopics({
        source: 'yaohuo',
        query: 'keep -excluded',
        filter: { source: 'yaohuo', category: '177' },
        fetcher: async (input) => {
          expect(new URL(input).searchParams.get('key')).toBe('keep');
          return new Response(
            '<ul class="post-items">' +
              rows.map((row, i) => `<li class="post-item"><a href="/bbs-${i + 1}.html">${row}</a></li>`).join('') +
              '</ul>'
          );
        }
      });
    const blank = '<span class="post-flag">置顶</span>';
    const result = await read(['keep first', blank, 'keep excluded']);
    expect(result.items).toMatchObject([{ title: 'keep first', categoryId: '177' }]);
    expect(sourceDiagnosticSummary(result)).toMatchObject({ missingTitleCount: 1, hasDegradation: true });
    await expect(read([blank])).rejects.toThrow('搜索结果缺少标题');
  });

  it('keeps partial SOV2EX hits, timeout and raw page position when one title is blank', async () => {
    const result = await searchTopics({
      source: 'v2ex',
      query: 'match',
      limit: 2,
      fetcher: async () =>
        Response.json({
          hits: [{ _source: { id: 1, title: '  ' } }, { _source: { id: 2, title: 'match' } }],
          timed_out: true,
          total: 3
        })
    });
    expect(result).toMatchObject({ items: [{ id: '2' }], timedOut: true, hasMore: true, nextPage: 2 });
    expect(sourceDiagnosticSummary(result)).toMatchObject({
      candidateCount: 2,
      validCount: 1,
      droppedCount: 1,
      missingTitleCount: 1,
      isParseEmpty: false
    });
  });

  it.each(['v2ex', 'linuxdo'] as const)(
    'keeps all matching %s results across pages with an excluded search term',
    async (source) => {
      const pageSize = 2;
      const hits = Array.from({ length: 8 }, (_, index) => ({
        _source: {
          id: index + 1,
          title: index === 2 || index === 3 ? 'keep excluded' : 'keep match',
          member: 'alice',
          created: '2026-09-01T00:00:00.000Z',
          replies: 0
        }
      }));
      const fetcher = async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/session/csrf.json') return Response.json({ csrf: 'fixture-token' });
        if (url.hostname === 'linux.do') {
          const offset = (Number(url.searchParams.get('page')) - 1) * pageSize;
          return Response.json({
            topics: hits.slice(offset, offset + pageSize).map(({ _source: hit }) => ({
              id: hit.id,
              title: hit.title,
              created_at: hit.created,
              posts_count: 1
            })),
            grouped_search_result: { more_full_page_results: offset + pageSize < hits.length }
          });
        }
        const from = Number(url.searchParams.get('from'));
        const size = Number(url.searchParams.get('size'));
        return Response.json({ hits: hits.slice(from, from + size), total: hits.length });
      };
      const ids: string[] = [];
      let page: number | null = 1;
      for (let request = 0; page !== null && request < hits.length + 1; request += 1) {
        const result = await searchTopics({
          source,
          query: 'keep -excluded',
          limit: source === 'v2ex' ? pageSize : undefined,
          page,
          fetcher,
          discourseAuth: { authenticated: true, userAgent: 'fixture' }
        });
        if (page === 2) {
          expect(result).toMatchObject({ items: [], hasMore: true, nextPage: 3 });
          expect(sourceDiagnosticSummary(result)).toMatchObject({ isExpectedEmpty: true, isParseEmpty: false });
        }
        ids.push(...result.items.map((item) => item.id));
        page = result.hasMore ? (result.nextPage ?? null) : null;
      }
      expect(page).toBeNull();
      expect(ids).toEqual(['1', '2', '5', '6', '7', '8']);
    }
  );

  it('stops on an empty V2EX search page even if the cached total is larger than its offset', async () => {
    const result = await searchTopics({
      source: 'v2ex',
      query: 'match',
      page: 2,
      limit: 10,
      fetcher: async () => Response.json({ hits: { total: 200, hits: [] } })
    });
    expect(result).toMatchObject({ items: [], hasMore: false, nextPage: null });
  });

  it('rejects a malformed SOV2EX page even if the server reports more matches', async () => {
    await expect(
      searchTopics({
        source: 'v2ex',
        query: 'partial',
        fetcher: async () => Response.json({ hits: [{ _source: { title: 'missing id' } }], total: 42 })
      })
    ).rejects.toMatchObject({ reason: 'parse_empty' });
  });

  it('rejects blank V2EX titles at the searchRead boundary', async () => {
    await expect(
      searchTopics({
        source: 'v2ex',
        query: 'codex',
        fetcher: async () =>
          Response.json({
            hits: [
              {
                _source: {
                  id: 1001,
                  title: '   ',
                  member: 'tester',
                  created: '2026-08-06T00:00:00.000Z',
                  replies: 0
                }
              }
            ],
            total: 1
          })
      })
    ).rejects.toThrow('搜索结果缺少标题');
  });

  it('rejects pure-exclude V2EX queries before calling SOV2EX and preserves SOV2EX JSON error messages (#33)', async () => {
    const fetcher = vi.fn(async () => Response.json({ message: 'missing keyword' }, { status: 400 }));
    await expect(searchTopics({ source: 'v2ex', query: '-foo -bar', fetcher })).rejects.toMatchObject({
      message: '请输入至少一个搜索关键词',
      reason: 'invalid-query'
    });
    expect(fetcher).not.toHaveBeenCalled();

    await expect(
      searchTopics({
        source: 'v2ex',
        query: 'x'.repeat(120),
        fetcher: async () => Response.json({ message: 'too long keyword' }, { status: 400 })
      })
    ).rejects.toMatchObject({
      message: 'too long keyword',
      status: 400,
      reason: 'invalid-query'
    });

    await expect(
      searchTopics({
        source: 'v2ex',
        query: 'android',
        fetcher: async () => Response.json({ message: 'Elasticsearch error' }, { status: 503 })
      })
    ).rejects.toMatchObject({
      message: 'Elasticsearch error',
      status: 503
    });
  });
});
