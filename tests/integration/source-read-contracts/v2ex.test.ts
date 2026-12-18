import { jsonResponse, withResponseUrl } from '../../helpers/jsonResponse';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCategories, getFeed } from '@/sources/feedRead';
import { searchTopics } from '@/sources/searchRead';
import { getReplies, getTopic, getUserDetails, getUserReplies, getUserTopics } from '@/sources/sourceRead';
import { type Fetcher, RequestCanceledError, RequestTimeoutError } from '@/platform/network/request';
import {
  getReadNetworkRuntimeSnapshot,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';

const { emptySecureStore } = await vi.hoisted(() => import('../../helpers/storageMocks'));
vi.mock('expo-secure-store', emptySecureStore);

vi.mock('react-native', () => ({ NativeModules: {} }));

import { createReadGateway, htmlFetcher, html, htmlAt, routeFetcher, failingRoute, unexpectedRoute } from './fixtures';
import { expectIncludes } from '../../unit/checks';
import { testForumUser } from '../../helpers/topicFixtures';

function onlyHtmlPage(url: string, body: string) {
  return routeFetcher([[{ exact: url }, html(body)], unexpectedRoute()]);
}

function v2exTopicPages(topic: Response, replies: unknown, url: string, body: string) {
  return routeFetcher([
    ['/api/topics/show.json', topic],
    ['/api/replies/show.json', jsonResponse(replies)],
    [{ exact: url }, html(body)],
    unexpectedRoute()
  ]);
}

function unavailableTopicPage(topic: Parameters<typeof topicResponse>[0], replies: unknown) {
  return routeFetcher([
    ['/api/topics/show.json', topicResponse(topic)],
    failingRoute({ exact: `https://www.v2ex.com/t/${topic.id}` }, 'origin HTML unavailable'),
    ['/api/replies/show.json', jsonResponse(replies)]
  ]);
}

const firstPageFloors = Array.from({ length: 100 }, (_, index) => index + 1);

function replyRows(idBase: number, floors: number[]) {
  return floors
    .map(
      (floor) => `
            <div id="r_${idBase + floor}" class="cell">
              <span class="no">${floor}</span>
              <strong><a href="/member/user-${floor}">user-${floor}</a></strong>
              <div class="reply_content">reply ${floor}</div>
            </div>
          `
    )
    .join('');
}

function replyPage(count: number, rows: string, pager = '') {
  return html(`
    <script type="application/ld+json">{"commentCount":${count},"interactionStatistic":[{"interactionType":"https://schema.org/ReplyAction","userInteractionCount":${count}}]}</script>
    ${rows}
    ${pager}
  `);
}

function firstV2exReplies(id: string, fetcher: Fetcher) {
  return getReplies({ source: 'v2ex', id, order: 'oldest', position: { kind: 'start' }, fetcher });
}

function topicResponse({
  id,
  title,
  replies,
  ...body
}: {
  id: number;
  title: string;
  replies: number;
  content_rendered?: string;
}) {
  return jsonResponse([
    {
      id,
      title,
      url: `https://www.v2ex.com/t/${id}`,
      created: 1780000000,
      replies,
      member: { username: 'neo' },
      ...body
    }
  ]);
}

describe('V2EX topic opening (TOPIC-01)', () => {
  const id = '1259830';
  const api = 'https://www.v2ex.com/api/topics/show.json?id=' + id;
  const page = 'https://www.v2ex.com/t/' + id;
  const body = replyRows(7000, [1]);
  const ok = () => topicResponse({ id: Number(id), title: 'Topic', replies: 1, content_rendered: '<pre>code</pre>' });

  function open(fetcher: Fetcher, signal?: AbortSignal, timeoutMs?: number) {
    return createReadGateway({ anonymousFetcher: fetcher, fetcher: vi.fn(), nodeSeekUserAgent: () => '' }).getTopic({
      source: 'v2ex',
      id,
      signal,
      timeoutMs
    });
  }

  afterEach(() => {
    vi.useRealTimers();
    setDiagnosticWriter(null);
  });

  it('retries only the unanswered JSON two seconds after the complete HTML, ignoring a late first result', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const htmlBody = Promise.withResolvers<string>();
    const response = html('');
    vi.spyOn(response, 'text').mockReturnValue(htmlBody.promise);
    const order: string[] = [];
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      expect(init?.credentials).toBe('omit');
      if (url === page) return response;
      if (!order.length) {
        order.push('first');
        init?.signal?.addEventListener('abort', () => order.push('aborted'));
        return first.promise;
      }
      order.push('retry');
      return second.promise;
    });
    const topic = open(fetcher);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, page]);
    htmlBody.resolve(body);
    await vi.advanceTimersByTimeAsync(1999);
    expect(order).toEqual(['first']);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(['first', 'aborted', 'retry']);
    first.resolve(topicResponse({ id: Number(id), title: 'Stale', replies: 0 }));
    second.resolve(ok());
    await expect(topic).resolves.toMatchObject({
      title: 'Topic',
      contentHtml: expect.stringContaining('<pre'),
      replies: [{ commentId: 7001, floor: 1 }]
    });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, page, api]);
    expect(fetcher.mock.calls[2]?.[1]?.signal?.aborted).toBe(false);
  });

  it('keeps the first JSON when the response arrived but reading the body takes longer', async () => {
    vi.useFakeTimers();
    const data = Promise.withResolvers<string>();
    const json = ok();
    const text = await json.text();
    vi.spyOn(json, 'text').mockReturnValue(data.promise);
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? html(body) : json));
    const topic = open(fetcher);
    await vi.advanceTimersByTimeAsync(3500);
    data.resolve(text);
    await expect(topic).resolves.toMatchObject({ title: 'Topic' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['slow', 'failed', 'empty'])('skips the early retry for %s HTML', async (mode) => {
    vi.useFakeTimers();
    const data = Promise.withResolvers<Response>();
    const doc = Promise.withResolvers<Response>();
    const fetcher = vi.fn<Fetcher>(async (url) => {
      if (url === api) return data.promise;
      if (mode === 'slow') return doc.promise;
      return new Response('', { status: mode === 'failed' ? 503 : 200 });
    });
    const topic = open(fetcher);
    await vi.advanceTimersByTimeAsync(3500);
    data.resolve(ok());
    await vi.advanceTimersByTimeAsync(1);
    doc.resolve(html(body));
    await expect(topic).resolves.toMatchObject({ title: 'Topic' });
    await vi.advanceTimersByTimeAsync(4000);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([403, 429])('does not retry an HTTP %i response', async (status) => {
    vi.useFakeTimers();
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? html(body) : new Response('', { status })));
    await expect(open(fetcher)).rejects.toMatchObject({ status });
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['rejected', 'mismatched'])('cancels a pending HTML request when the JSON is %s', async (mode) => {
    vi.useFakeTimers();
    const json =
      mode === 'rejected' ? new Response('', { status: 429 }) : topicResponse({ id: 1, title: 'Other', replies: 0 });
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? new Promise<Response>(() => {}) : json));
    const settled = open(fetcher).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const htmlSignal = fetcher.mock.calls.find(([url]) => url === page)?.[1]?.signal;
    expect(htmlSignal?.aborted).toBe(true);
    const error = await settled;
    if (mode === 'rejected') expect(error).toMatchObject({ status: 429 });
    else expect(error).toHaveProperty('message', 'V2EX 返回的主题与请求不符');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps only the matching JSON when the V2EX HTML is redirected to another topic (TOPIC-01/03)', async () => {
    const other = '<div class="subtle"><div class="topic_content">other supplement</div></div>' + body;
    const fetcher: Fetcher = async (url) => (url === page ? htmlAt(other, 'https://www.v2ex.com/t/43') : ok());
    const topic = await open(fetcher);
    expect(topic).toMatchObject({ id, title: 'Topic', replies: [], replyCompleteness: 'partial' });
    expect(topic.contentHtml).toContain('code');
    expect(topic.contentHtml).not.toContain('other supplement');
    expect(topic.replyWatermark).toBeUndefined();
    expect(sourceDiagnosticSummary(topic)).toHaveProperty('partialErrorCount', 1);
  });

  it('does not use another V2EX topic to locate a floor or advance the reply cursor (TOPIC-03)', async () => {
    const fetcher = vi.fn<Fetcher>(async () => htmlAt(body, 'https://www.v2ex.com/t/43'));
    for (const position of [
      { kind: 'target', target: { floor: 1 } },
      { kind: 'cursor', page: 2, offset: null }
    ] as const) {
      await expect(getReplies({ source: 'v2ex', id, order: 'oldest', position, fetcher })).rejects.toThrow(
        '主题与请求不符'
      );
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    const samePage: Fetcher = async () => htmlAt(body, page + '?p=1#reply1');
    await expect(firstV2exReplies(id, samePage)).resolves.toMatchObject({ items: [{ commentId: 7001 }] });
  });

  it.each([1600, 2300])('aborts the active JSON on exit at %i ms without a later replay', async (ms) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? html(body) : new Promise<Response>(() => {})));
    const settled = open(fetcher, controller.signal).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(ms);
    controller.abort();
    await vi.advanceTimersByTimeAsync(20000);
    expect(await settled).toBeInstanceOf(RequestCanceledError);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(ms < 2000 ? [api, page] : [api, page, api]);
    expect(fetcher.mock.calls.filter(([url]) => url === api).every(([, init]) => init?.signal?.aborted)).toBe(true);
  });

  it('keeps a JSON that finishes during the grace period, without aborting it later', async () => {
    vi.useFakeTimers();
    const data = Promise.withResolvers<Response>();
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? html(body) : data.promise));
    const topic = open(fetcher);
    await vi.advanceTimersByTimeAsync(1999);
    data.resolve(ok());
    await expect(topic).resolves.toMatchObject({ title: 'Topic' });
    await vi.advanceTimersByTimeAsync(16000);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, page]);
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });

  it('retries the interrupted JSON alone when another request rotates the V2EX connection during the grace period', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<Response>();
    const fetcher = vi
      .fn<Fetcher>(async (url) => (url === page ? html(body) : ok()))
      .mockReturnValueOnce(first.promise);
    const topic = open(fetcher);
    await vi.advanceTimersByTimeAsync(500);
    publishReadNetworkRuntimeRotation(getReadNetworkRuntimeSnapshot().generation + 1, 'v2ex');
    first.reject(new TypeError('Network request failed'));
    await expect(topic).resolves.toMatchObject({ title: 'Topic', replies: [{ floor: 1 }] });
    await vi.advanceTimersByTimeAsync(2500);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, page, api]);
  });

  it('does not spend a third JSON request after the gateway has already retried a failed page', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const fetcher = vi
      .fn<Fetcher>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(html(body));
    const topic = open(fetcher);
    await vi.advanceTimersByTimeAsync(100);
    publishReadNetworkRuntimeRotation(getReadNetworkRuntimeSnapshot().generation + 1, 'v2ex');
    first.reject(new TypeError('Network request failed'));
    await vi.advanceTimersByTimeAsync(3000);
    second.resolve(ok());
    await expect(topic).resolves.toMatchObject({ title: 'Topic', replies: [{ floor: 1 }] });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, page, api, page]);
  });

  it('does not replay an HTTP rejection even if its body stalls before HTML arrives', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    setDiagnosticWriter((event) => {
      events.push(event.operation);
    });
    const json = new Response('', { status: 429 });
    vi.spyOn(json, 'text').mockReturnValue(new Promise<string>(() => {}));
    const web = Promise.withResolvers<Response>();
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? web.promise : json));
    const settled = open(fetcher, undefined, 3000).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    web.resolve(html(body));
    await vi.advanceTimersByTimeAsync(3000);
    expect(await settled).toBeInstanceOf(RequestTimeoutError);
    expect(events).not.toContain('rotate-read-runtime');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending HTML body after the topic JSON has already completed', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const web = html(body);
    const text = Promise.withResolvers<string>();
    vi.spyOn(web, 'text').mockReturnValue(text.promise);
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? web : ok()));
    const settled = open(fetcher, controller.signal).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(250);
    controller.abort();
    await vi.advanceTimersByTimeAsync(10);
    const state = await Promise.race([settled, Promise.resolve('pending')]);
    text.resolve(body);
    expect(state).toBeInstanceOf(RequestCanceledError);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('never replays a successful HTML request when the budget expires before the grace period', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    setDiagnosticWriter((event) => {
      events.push(event.operation);
    });
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? html(body) : new Promise<Response>(() => {})));
    const settled = open(fetcher, undefined, 1200).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await settled).toBeInstanceOf(RequestTimeoutError);
    expect(events).not.toContain('rotate-read-runtime');
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, page]);
  });

  it('never dispatches a JSON retry for a disabled source', async () => {
    vi.useFakeTimers();
    let enabled = true;
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? html(body) : new Promise<Response>(() => {})));
    const reader = createReadGateway({
      anonymousFetcher: fetcher,
      fetcher: vi.fn(),
      nodeSeekUserAgent: () => '',
      getEnabledSources: () => (enabled ? ['v2ex'] : [])
    });
    const settled = reader.getTopic({ source: 'v2ex', id }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    enabled = false;
    await vi.advanceTimersByTimeAsync(16000);
    expect(await settled).toBeInstanceOf(Error);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, page]);
  });

  it('shares the original deadline with the retry and never replays the whole topic', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    setDiagnosticWriter((event) => {
      events.push(event.operation);
    });
    const fetcher = vi.fn<Fetcher>(async (url) => (url === page ? html(body) : new Promise<Response>(() => {})));
    const settled = open(fetcher, undefined, 3000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([api, page, api]);
    expect(fetcher.mock.calls[2]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled).toBeInstanceOf(RequestTimeoutError);
    expect(fetcher.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
    expect(events).not.toContain('rotate-read-runtime');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

describe('Android local sources', () => {
  it('keeps literal markup and entities in unrendered V2EX topic and reply text', async () => {
    const raw = 'Example <widget> &lt;one&gt;\nline two';
    const fetcher = routeFetcher([
      [
        '/api/topics/show.json',
        jsonResponse([
          { id: 121, title: 'Topic', member: { username: 'neo' }, created: 1780000000, replies: 1, content: raw }
        ])
      ],
      [
        '/api/replies/show.json',
        jsonResponse([{ id: 20, member: { username: 'bob' }, created: 1780000200, content: raw }])
      ],
      [/.*/, html('')]
    ]);
    const topic = await getTopic({ source: 'v2ex', id: '121', fetcher });
    const replies = await firstV2exReplies('121', fetcher);
    for (const content of [topic.contentHtml, replies.items[0]?.contentHtml]) {
      expectIncludes(content, '&lt;widget&gt; &amp;lt;one&amp;gt;', '<br');
    }
  });
  afterEach(() => {
    setDiagnosticWriter(null);
  });

  it('reads the full V2EX node directory for search and keeps feed categories limited to recent topics', async () => {
    const fetcher = routeFetcher([
      ['/api/topics/latest.json', jsonResponse([{ node: { name: 'qna', title: '问与答' } }])],
      [
        '/api/nodes/all.json',
        jsonResponse([
          { name: 'rust', title: 'Rust 编程语言', topics: 200 },
          { name: 'qna', title: '问与答', topics: 10000 },
          { name: 'rust', title: '重复节点' },
          { name: '', title: '缺少节点名' },
          { name: 'bad/path', title: '错误节点' }
        ])
      ]
    ]);
    const recent = await getCategories({ source: 'v2ex', fetcher });
    expect(recent.items.map(({ id }) => id)).toEqual(['qna']);
    const directory = await getCategories({ source: 'v2ex', v2exNodeDirectory: true, fetcher });
    expect(directory.items.map(({ id, name }) => [id, name])).toEqual([
      ['qna', '问与答'],
      ['rust', 'Rust 编程语言']
    ]);
  });

  it('reads V2EX Pro labels from the topic API and origin reply badges', async () => {
    const fetcher = v2exTopicPages(
      jsonResponse([
        {
          id: 810,
          title: 'V2EX Pro topic',
          url: 'https://www.v2ex.com/t/810',
          created: 1780000000,
          replies: 1,
          member: { username: 'neo', pro: 1 },
          content_rendered: '<p>detail body</p>'
        }
      ]),
      [
        {
          id: 7001,
          member: { username: 'alice', pro: true },
          content_rendered: '<p>first reply</p>',
          created: 1780000100
        }
      ],
      'https://www.v2ex.com/t/810',
      `
          <script type="application/ld+json">
            {"interactionStatistic":[
              {"interactionType":"https://schema.org/ReplyAction","userInteractionCount":1}
            ]}
          </script>
          <div id="r_7001" class="cell">
            <img class="avatar" src="//cdn.v2ex.com/alice.png" />
            <span class="no">1</span>
            <strong><a href="/member/alice" class="dark">alice</a></strong>
            <div class="badges"><div class="badge pro">PRO</div></div>
            <div class="reply_content">first reply</div>
          </div>
        `
    );

    const topic = await getTopic({ source: 'v2ex', id: '810', fetcher });

    expect(topic.authorLevelLabel).toBe('Pro');
    expect(topic.replies[0].authorLevelLabel).toBe('Pro');
    expect(fetcher.mock.calls.map(([input]) => input)).not.toContain(
      'https://www.v2ex.com/api/replies/show.json?topic_id=810&page=1'
    );
  });

  it('reads V2EX public JSON, HTML pages, topic detail, and SOV2EX search directly', async () => {
    const fetcher = routeFetcher([
      [
        { exact: 'https://www.v2ex.com/?tab=all' },
        html(
          '<div class="cell item"><a href="/member/neo"><img class="avatar" src="//cdn.v2ex.com/a.png" alt="neo"></a><span class="item_title"><a class="topic-link" href="/t/121#reply3">V2EX latest</a></span><span class="topic_info"><a class="node" href="/go/create">分享创造</a> &nbsp;•&nbsp; <strong><a href="/member/neo">neo</a></strong> &nbsp;•&nbsp; <span title="2026-05-28 20:35:00 +08:00"></span></span><td width="70" align="right"><a href="/t/121#reply3" class="count_livid">3</a></td></div><a href="/recent">更多新主题</a>'
        )
      ],
      [
        '/api/topics/latest.json',
        jsonResponse([
          {
            id: 121,
            title: 'V2EX latest',
            url: 'https://www.v2ex.com/t/121',
            created: 1780000000,
            last_touched: 1780000100,
            replies: 3,
            node: { name: 'create', title: '分享创造' },
            member: { username: 'neo', avatar_normal: '//cdn.v2ex.com/a.png' },
            content: 'latest body'
          }
        ])
      ],
      [
        '/recent?p=2',
        html(
          '<div class="cell"><a class="topic-link" href="/t/122#reply1">V2EX page 2</a><a class="node" href="/go/create">分享创造</a><a href="/member/bob">bob</a><span title="2026-05-20 10:00:00"></span><a class="count_livid">1</a></div><a href="/recent?p=3">下一页</a>'
        )
      ],
      [
        '/api/topics/show.json',
        jsonResponse([
          {
            id: 121,
            title: 'V2EX detail',
            url: 'https://www.v2ex.com/t/121',
            created: 1780000000,
            replies: 1,
            node: { name: 'create', title: '分享创造' },
            member: { username: 'neo' },
            content_rendered: '<p>detail</p>'
          }
        ])
      ],
      [
        '/api/replies/show.json',
        jsonResponse([{ member: { username: 'bob' }, content_rendered: '<p>reply</p>', created: 1780000200 }])
      ],
      [
        'sov2ex.com',
        jsonResponse({
          hits: {
            hits: [
              {
                _source: { id: 121, title: 'V2EX search', member: 'neo', created: '2026-05-20T00:00:00', replies: 1 },
                highlight: { title: ['V2EX search'] }
              }
            ]
          }
        })
      ],
      [/.*/, jsonResponse({})]
    ]);

    const first = await getFeed({ source: 'v2ex', fetcher });
    const second = await getFeed({ source: 'v2ex', page: 2, fetcher });
    const topic = await getTopic({ source: 'v2ex', id: '121', fetcher });
    const replies = await firstV2exReplies('121', fetcher);
    const search = await searchTopics({ source: 'v2ex', query: 'V2EX', fetcher });

    expect(first.items[0]).toMatchObject({ id: '121', categoryId: 'create' });
    expect(second.items[0]).toMatchObject({ id: '122', author: 'bob' });
    expect(topic.contentHtml).toContain('detail');
    expect(replies.items[0]).toMatchObject({ author: 'bob' });
    expect(replies.items[0]?.floor).toBeUndefined();
    expect(search.items[0]).toMatchObject({ id: '121', title: 'V2EX search' });
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).not.toMatch(
      /\/api\/feed|http:\/\/10\.0\.2\.2|http:\/\/127\.0\.0\.1:3000/
    );
  });

  it('reads V2EX pin decoration from the topic row rather than ordinary background graphics', async () => {
    const fetcher = htmlFetcher(`
      <div class="cell item" style="background-image: url(//cdn.v2ex.com/static/img/corner_star.png); background-repeat: no-repeat; background-size: 20px 20px;">
        <a class="topic-link" href="/t/802">临时置顶主题</a>
      </div>
      <div class="cell item" style="background-image: url(/background.png);">
        <a class="topic-link" href="/t/803">普通主题</a>
      </div>`);
    const feed = await getFeed({ source: 'v2ex', fetcher });
    expect(feed.items.map(({ id, pinned }) => [id, pinned === true])).toEqual([
      ['802', true],
      ['803', false]
    ]);
  });

  it('reads the V2EX all feed from the origin all tab instead of the latest API', async () => {
    const fetcher = onlyHtmlPage(
      'https://www.v2ex.com/?tab=all',
      `
          <div class="cell item">
            <a href="/member/alice"><img class="avatar" src="//cdn.v2ex.com/a.png" alt="alice"></a>
            <span class="item_title"><a class="topic-link" href="/t/801#reply2">V2EX all active topic</a></span>
            <span class="topic_info">
              <a class="node" href="/go/qna">问与答</a> &nbsp;•&nbsp;
              <strong><a href="/member/alice">alice</a></strong> &nbsp;•&nbsp;
              <span title="2026-05-29 08:30:00 +08:00">Just Now</span> &nbsp;•&nbsp;
              Lastly replied by <strong><a href="/member/bob">bob</a></strong>
            </span>
            <td width="70" align="right"><a href="/t/801#reply2" class="count_livid">2</a></td>
          </div>
        `
    );

    const feed = await getFeed({ source: 'v2ex', limit: 1, fetcher });

    expect(fetcher.mock.calls.map((call) => call[0])).toEqual(['https://www.v2ex.com/?tab=all']);
    expect(feed.items[0]).toMatchObject({
      id: '801',
      title: 'V2EX all active topic',
      author: 'alice',
      categoryId: 'qna',
      replyCount: 2,
      lastReplyAt: '2026-05-29T00:30:00.000Z'
    });
  });

  it('reads the V2EX latest feed from the origin recent page', async () => {
    const fetcher = onlyHtmlPage(
      'https://www.v2ex.com/recent?p=1',
      `
          <div class="cell">
            <span class="item_title"><a class="topic-link" href="/t/821#reply0">V2EX recent topic</a></span>
            <span class="topic_info">
              <a class="node" href="/go/qna">问与答</a> &nbsp;•&nbsp;
              <a href="/member/alice">alice</a> &nbsp;•&nbsp;
              <span title="2026-05-29 09:30:00">Just Now</span>
            </span>
          </div>
          <a href="/recent?p=2">下一页</a>
        `
    );

    const feed = await getFeed({ source: 'v2ex', feedFilter: 'latest', limit: 1, fetcher });

    expect(fetcher.mock.calls.map((call) => call[0])).toEqual(['https://www.v2ex.com/recent?p=1']);
    expect(feed.items[0]).toMatchObject({
      id: '821',
      title: 'V2EX recent topic'
    });
    expect(feed.hasMore).toBe(true);
    expect(feed.nextPage).toBe(2);
  });

  it('reads the V2EX hot feed as a finite origin tab', async () => {
    const fetcher = onlyHtmlPage(
      'https://www.v2ex.com/?tab=hot',
      `
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/822#reply8">V2EX hot topic</a></span>
            <span class="topic_info">
              <a class="node" href="/go/qna">问与答</a> &nbsp;•&nbsp;
              <strong><a href="/member/alice">alice</a></strong> &nbsp;•&nbsp;
              <span title="2026-05-29 10:30:00 +08:00">Just Now</span>
            </span>
            <td width="70" align="right"><a href="/t/822#reply8" class="count_livid">8</a></td>
          </div>
          <div class="cell item"><a class="topic-link" href="/t/821">Tail</a></div>
          <a href="/recent">更多新主题</a>
        `
    );

    const feed = await getFeed({ source: 'v2ex', feedFilter: 'hot', limit: 1, fetcher });

    expect(fetcher.mock.calls.map((call) => call[0])).toEqual(['https://www.v2ex.com/?tab=hot']);
    expect(feed.items[0]).toMatchObject({
      id: '822',
      title: 'V2EX hot topic',
      replyCount: 8
    });
    expect(feed.hasMore).toBe(true);
    const tail = await getFeed({
      source: 'v2ex',
      feedFilter: 'hot',
      limit: 1,
      fetcher,
      page: feed.nextPage ?? undefined,
      cursor: feed.nextCursor ?? undefined
    });
    expect(tail.items.map(({ id }) => id)).toEqual(['821']);
    expect(tail.hasMore).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('delivers the complete V2EX all tab in order before reading and deduplicating /recent', async () => {
    const ids = Array.from({ length: 31 }, (_, index) => String(900 - index));
    const rows = (ids: string[]) =>
      ids.map((id) => `<div class="cell item"><a class="topic-link" href="/t/${id}">主题 ${id}</a></div>`).join('');
    const fetcher = routeFetcher([
      [
        { exact: 'https://www.v2ex.com/?tab=all' },
        html(`<div id="Main"><div class="box">${rows(ids)}<a href="/recent">更多新主题</a></div></div>`)
      ],
      [{ exact: 'https://www.v2ex.com/recent?p=1' }, html(rows(['900', '870', '869']))],
      unexpectedRoute()
    ]);
    const first = await getFeed({ source: 'v2ex', feedFilter: 'all', limit: 30, fetcher });
    const tail = await getFeed({
      source: 'v2ex',
      feedFilter: 'all',
      limit: 30,
      fetcher,
      page: first.nextPage ?? undefined,
      cursor: first.nextCursor ?? undefined
    });
    expect([...first.items, ...tail.items].map(({ id }) => id)).toEqual(ids);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const recent = await getFeed({
      source: 'v2ex',
      feedFilter: 'all',
      limit: 30,
      fetcher,
      page: tail.nextPage ?? undefined,
      cursor: tail.nextCursor ?? undefined
    });
    expect(recent.items.map(({ id }) => id)).toEqual(['869']);
    expect(recent.hasMore).toBe(false);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      'https://www.v2ex.com/?tab=all',
      'https://www.v2ex.com/recent?p=1'
    ]);
  });

  it('ignores malformed V2EX node links without dropping the topic', async () => {
    const fetcher = onlyHtmlPage(
      'https://www.v2ex.com/?tab=all',
      `
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/813#reply0">V2EX malformed node</a></span>
            <span class="topic_info">
              <a class="node" href="/go/%E0%A4%A">坏节点</a> &nbsp;•&nbsp;
              <strong><a href="/member/alice">alice</a></strong> &nbsp;•&nbsp;
              <span title="2026-05-29 08:30:00 +08:00">Just Now</span>
            </span>
          </div>
        `
    );

    const feed = await getFeed({ source: 'v2ex', limit: 1, fetcher });

    expect(feed.items[0]).toMatchObject({
      id: '813',
      title: 'V2EX malformed node',
      category: '坏节点'
    });
    expect(feed.items[0].categoryId).toBeUndefined();
  });

  it('treats V2EX HTML times without a zone as China time', async () => {
    const fetcher = onlyHtmlPage(
      'https://www.v2ex.com/?tab=all',
      `
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/812#reply0">V2EX unzoned time</a></span>
            <span class="topic_info">
              <a class="node" href="/go/create">分享创造</a> &nbsp;•&nbsp;
              <strong><a href="/member/alice">alice</a></strong> &nbsp;•&nbsp;
              <span title="2026-05-29 08:30:00">Just Now</span>
            </span>
          </div>
        `
    );

    const feed = await getFeed({ source: 'v2ex', limit: 1, fetcher });

    expect(feed.items[0]).toMatchObject({
      id: '812',
      lastReplyAt: '2026-05-29T00:30:00.000Z'
    });
  });

  it('uses the V2EX topic reply badge instead of vote counts in HTML lists', async () => {
    const fetcher = routeFetcher([
      [
        '/go/create?p=1',
        html(`
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/802#reply357">V2EX voted topic</a></span>
            <span class="topic_info">
              <div class="votes"><a class="count_orange">1</a></div>
              <a class="node" href="/go/create">分享创造</a> &nbsp;•&nbsp;
              <strong><a href="/member/alice">alice</a></strong> &nbsp;•&nbsp;
              <span title="2026-05-29 08:20:00 +08:00">10 mins ago</span>
            </span>
            <td width="70" align="right"><a href="/t/802#reply357" class="count_livid">357</a></td>
          </div>
        `)
      ],
      unexpectedRoute()
    ]);

    const feed = await getFeed({ source: 'v2ex', category: 'create', limit: 1, fetcher });

    expect(feed.items[0]).toMatchObject({
      id: '802',
      replyCount: 357
    });
  });

  it('does not let stale V2EX last_touched predate topic creation on Android', async () => {
    const fetcher = v2exTopicPages(
      jsonResponse([
        {
          id: 701,
          title: 'Fresh V2EX topic',
          url: 'https://www.v2ex.com/t/701',
          created: 1780000500,
          last_touched: 1780000000,
          replies: 0,
          node: { name: 'create', title: '分享创造' },
          member: { username: 'neo' }
        }
      ]),
      [],
      'https://www.v2ex.com/t/701',
      `
          <script type="application/ld+json">
            {"interactionStatistic":[
              {"interactionType":"https://schema.org/ReplyAction","userInteractionCount":0}
            ]}
          </script>
        `
    );

    const topic = await getTopic({ source: 'v2ex', id: '701', fetcher });

    expect(topic).toMatchObject({
      createdAt: '2026-05-28T20:35:00.000Z',
      lastReplyAt: '2026-05-28T20:35:00.000Z',
      replyCount: 0,
      replies: [],
      replyHasMore: false,
      replyNextPage: null
    });
    expect(fetcher.mock.calls.map(([input]) => input)).not.toContain(
      'https://www.v2ex.com/api/replies/show.json?topic_id=701&page=1'
    );
  });

  it('enriches V2EX topic details from the origin HTML without login-only actions', async () => {
    const fetcher = v2exTopicPages(
      jsonResponse([
        {
          id: 810,
          title: 'V2EX enriched detail',
          url: 'https://www.v2ex.com/t/810',
          created: 1780000000,
          last_touched: 1780000200,
          replies: 1,
          node: { name: 'create', title: '分享创造' },
          member: { username: 'neo' },
          content_rendered: '<p>detail body</p>'
        }
      ]),
      [
        { id: 7001, member: { username: 'alice' }, content_rendered: '<p>first reply</p>', created: 1780000100 },
        {
          id: 7002,
          member: { username: 'neo' },
          content_rendered: '@<a href="/member/alice">alice</a> answer',
          created: 1780000200
        }
      ],
      'https://www.v2ex.com/t/810',
      `
          <script type="application/ld+json">
            {"interactionStatistic":[
              {"interactionType":"https://schema.org/ViewAction","userInteractionCount":743},
              {"interactionType":"https://schema.org/ReplyAction","userInteractionCount":2}
            ]}
          </script>
          <div id="topic_810_votes" class="votes">
            <a href="javascript:" onclick="upVoteTopic(810);" class="vote">▲ 27</a>
            <a href="javascript:" onclick="downVoteTopic(810);" class="vote">▼</a>
          </div>
          <a href="/tag/开户" class="tag">开户</a>
          <a href="/tag/券商" class="tag"><span></span> 券商</a>
          <div class="subtle">
            <span class="fade">Supplement 1 &nbsp;·&nbsp; <span title="2026-05-28 10:24:10 +08:00">23h ago</span></span>
            <div class="topic_content"><p>补充正文 <img src="/supplement.svg" /></p></div>
          </div>
          <div id="r_7001" class="cell"><img class="avatar" src="//cdn.v2ex.com/alice.png"><span class="no">1</span><strong><a href="/member/alice">alice</a></strong><span class="ago" title="2026-05-28 10:01:40 +08:00">1h ago</span><div class="reply_content">first reply</div></div>
          <div id="r_7002" class="cell"><img class="avatar" src="//cdn.v2ex.com/neo.png"><span class="no">2</span><strong><a href="/member/neo">neo</a></strong><span class="ago" title="2026-05-28 10:03:20 +08:00">1h ago</span><span class="small fade"><img src="/static/img/heart_20250818.png" alt="heart"> 2</span><div class="reply_content">@<a href="/member/alice">alice</a> answer</div></div>
        `
    );

    const topic = await getTopic({ source: 'v2ex', id: '810', fetcher });

    expect(topic.replyCount).toBe(2);
    expect(topic.viewCount).toBe(743);
    expect(topic.upvoteCount).toBe(27);
    expect(topic.tags).toEqual(['开户', '券商']);
    expectIncludes(topic.contentHtml, '补充 1', '补充正文', 'https://www.v2ex.com/supplement.svg');
    expect(topic.replies[0]).toMatchObject({ commentId: 7001, floor: 1 });
    expect(topic.replies[1]).toMatchObject({
      author: 'neo',
      commentId: 7002,
      floor: 2,
      replyTarget: { author: { name: 'alice', username: 'alice' } },
      thanksCount: 2
    });
  });

  it('preserves an explicit zero view count in V2EX structured HTML', async () => {
    const fetcher = routeFetcher([
      ['/api/topics/show.json', jsonResponse([{ id: 42, title: 'Topic', replies: 0 }])],
      [
        '/t/42',
        html(
          '<script type="application/ld+json">{"interactionStatistic":[{"interactionType":"ViewAction","userInteractionCount":0}]}</script>'
        )
      ]
    ]);
    expect(await getTopic({ source: 'v2ex', id: '42', fetcher })).toMatchObject({ id: '42', viewCount: 0 });
  });

  it('rejects a V2EX API topic belonging to a different detail or reply collection', async () => {
    const fetcher = routeFetcher([
      ['/api/topics/show.json', jsonResponse([{ id: 43, title: 'Other topic', replies: 0 }])],
      ['/api/replies/show.json', jsonResponse([])],
      ['/t/42', html('')]
    ]);
    await expect(getTopic({ source: 'v2ex', id: '42', fetcher })).rejects.toThrow('主题');
    await expect(firstV2exReplies('42', fetcher)).rejects.toThrow('主题');
  });

  it('trusts a complete V2EX origin reply snapshot over stale public JSON caches', async () => {
    const fetcher = v2exTopicPages(
      topicResponse({ id: 817, title: 'V2EX active reply race', replies: 2, content_rendered: '<p>detail body</p>' }),
      [
        { id: 8201, member: { username: 'alice' }, content_rendered: '<p>first stale reply</p>' },
        { id: 8202, member: { username: 'bob' }, content_rendered: '<p>second stale reply</p>' }
      ],
      'https://www.v2ex.com/t/817',
      `
          <script type="application/ld+json">
            {"interactionStatistic":[
              {"interactionType":"https://schema.org/ReplyAction","userInteractionCount":3}
            ]}
          </script>
          <div id="r_8201" class="cell"><span class="no">1</span><strong><a href="/member/alice">alice</a></strong><div class="reply_content">first current reply</div></div>
          <div id="r_8202" class="cell"><span class="no">2</span><strong><a href="/member/bob">bob</a></strong><div class="reply_content">second current reply</div></div>
          <div id="r_8203" class="cell"><span class="no">3</span><strong><a href="/member/carol">carol</a></strong><div class="reply_content">third current reply</div></div>
        `
    );

    const topic = await getTopic({ source: 'v2ex', id: '817', fetcher });

    expect(topic.replyCount).toBe(3);
    expect(topic.replies.map(({ commentId, floor }) => [commentId, floor])).toEqual([
      [8201, 1],
      [8202, 2],
      [8203, 3]
    ]);
    expect(sourceDiagnosticSummary(topic)).toMatchObject({ parserVariant: 'html-topic', partialErrorCount: 0 });
    expect(fetcher.mock.calls.map(([input]) => input)).not.toContain(
      'https://www.v2ex.com/api/replies/show.json?topic_id=817&page=1'
    );
  });

  it('exposes V2EX body and usable first-page rows without reading linked pages in the Topic query', async () => {
    const api = 'https://www.v2ex.com/api/topics/show.json?id=1232881';
    const page = 'https://www.v2ex.com/t/1232881';
    const fetcher = routeFetcher([
      [
        { exact: api },
        topicResponse({
          id: 1232881,
          title: 'V2EX reply snapshot race',
          replies: 105,
          content_rendered: '<p>body remains available</p>'
        })
      ],
      [{ exact: page }, replyPage(106, replyRows(92000, firstPageFloors), '<a href="?p=2">2</a>')],
      unexpectedRoute()
    ]);

    const topic = await getTopic({ source: 'v2ex', id: '1232881', fetcher });
    expect(topic.contentHtml).toContain('body remains available');
    expect(topic.replies.map(({ floor }) => floor)).toEqual(firstPageFloors);
    expect(topic).toMatchObject({
      replyCount: 106,
      replyCompleteness: 'complete',
      replyHasMore: true,
      replyNextPage: 2
    });
    expect(sourceDiagnosticSummary(topic)).toMatchObject({ parserVariant: 'html-topic' });
    expect(fetcher.mock.calls.map(([input]) => input).sort()).toEqual([api, page]);
  });

  it('reads a linked V2EX page only when its cursor is requested and preserves its retry', async () => {
    const fetcher = routeFetcher([
      [
        { exact: 'https://www.v2ex.com/t/1233404' },
        html(`
          <script type="application/ld+json">{"commentCount":147}</script>
          <div id="r_93401" class="cell"><span class="no">1</span><strong><a href="/member/alice">alice</a></strong><div class="reply_content">first</div></div>
          <a href="?p=2">2</a>
        `)
      ],
      failingRoute({ exact: 'https://www.v2ex.com/t/1233404?p=2' }, 'page two unavailable')
    ]);

    const firstPage = await firstV2exReplies('1233404', fetcher);
    expect(firstPage).toMatchObject({
      completeness: 'partial',
      currentPage: 1,
      hasMore: true,
      nextPage: 2,
      totalCount: 147
    });
    await expect(
      getReplies({
        source: 'v2ex',
        id: '1233404',
        order: 'oldest',
        position: { kind: 'cursor', page: 2, offset: null },
        replyCount: 147,
        fetcher
      })
    ).rejects.toThrow('page two unavailable');
  });

  it('keeps every parsed V2EX page row when a later declaration changes', async () => {
    const fetcher = routeFetcher([
      [
        { exact: 'https://www.v2ex.com/t/1232881' },
        replyPage(106, replyRows(93000, firstPageFloors), '<a href="?p=2">2</a>')
      ],
      [{ exact: 'https://www.v2ex.com/t/1232881?p=2' }, replyPage(105, replyRows(93000, [101, 102, 103, 104, 105]))],
      unexpectedRoute()
    ]);

    const firstPage = await firstV2exReplies('1232881', fetcher);
    const replies = await getReplies({
      source: 'v2ex',
      id: '1232881',
      order: 'oldest',
      position: { kind: 'cursor', page: 2, offset: null },
      replyCount: firstPage.totalCount,
      fetcher
    });

    expect(firstPage.items.map(({ floor }) => floor)).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
    expect(firstPage).toMatchObject({ completeness: 'complete', nextPage: 2, totalCount: 106 });
    expect(replies.items.map(({ floor }) => floor)).toEqual(Array.from({ length: 5 }, (_, index) => index + 101));
    expect(replies).toMatchObject({ completeness: 'partial', totalCount: 106 });
  });

  it.each([
    { declaration: '<script type="application/ld+json">{"commentCount":1}</script>', name: 'stale-low' },
    { declaration: '', name: 'missing' }
  ])('follows an explicit V2EX page link when the first declaration is $name', async ({ declaration }) => {
    let pageCalls = 0;
    const fetcher = vi.fn(async (input: string) => {
      if (input === 'https://www.v2ex.com/t/827') {
        return html(`
            ${declaration}
            <div id="r_8271" class="cell"><span class="no">1</span><strong><a href="/member/alice">alice</a></strong><div class="reply_content">first</div></div>
            <a href="?p=2">2</a>
          `);
      }
      if (input === 'https://www.v2ex.com/t/827?p=2') {
        pageCalls += 1;
        return html(`
            <script type="application/ld+json">{"commentCount":101}</script>
            <div id="r_8272" class="cell"><span class="no">101</span><strong><a href="/member/bob">bob</a></strong><div class="reply_content">second</div></div>
          `);
      }
      throw new Error(`unexpected ${input}`);
    });

    const firstPage = await firstV2exReplies('827', fetcher);

    expect(pageCalls).toBe(0);
    expect(firstPage.items.map(({ commentId }) => commentId)).toEqual([8271]);
    expect(firstPage).toMatchObject({ hasMore: true, nextPage: 2 });

    const secondPage = await getReplies({
      source: 'v2ex',
      id: '827',
      order: 'oldest',
      position: { kind: 'cursor', page: 2, offset: null },
      replyCount: firstPage.totalCount,
      fetcher
    });
    expect(pageCalls).toBe(1);
    expect(secondPage.items.map(({ commentId }) => commentId)).toEqual([8272]);
  });

  it('keeps distinct V2EX comment IDs that claim the same floor', async () => {
    const fetcher = onlyHtmlPage(
      'https://www.v2ex.com/t/828',
      `
          <script type="application/ld+json">{"commentCount":2}</script>
          <div id="r_8281" class="cell"><span class="no">1</span><strong><a href="/member/alice">alice</a></strong><div class="reply_content">first</div></div>
          <div id="r_8282" class="cell"><span class="no">1</span><strong><a href="/member/bob">bob</a></strong><div class="reply_content">second</div></div>
        `
    );

    const replies = await firstV2exReplies('828', fetcher);

    expect(replies.items.map(({ commentId, floor }) => ({ commentId, floor }))).toEqual([
      { commentId: 8281, floor: 1 },
      { commentId: 8282, floor: 1 }
    ]);
    expect(replies).toMatchObject({ completeness: 'partial', totalCount: 2 });
  });

  it('exposes each explicitly linked V2EX page as one reply window', async () => {
    const api = 'https://www.v2ex.com/api/topics/show.json?id=1231874';
    const first = 'https://www.v2ex.com/t/1231874';
    const second = first + '?p=2';
    const tail = [101, 102, 103, 104, 105, 106, 107];
    const fetcher = routeFetcher([
      [
        { exact: api },
        topicResponse({
          id: 1231874,
          title: 'V2EX paged replies',
          replies: 107,
          content_rendered: '<p>detail body</p>'
        })
      ],
      [{ exact: first }, replyPage(107, replyRows(90000, firstPageFloors), '<a href="?p=2">2</a>')],
      [{ exact: second }, replyPage(107, replyRows(90000, tail), '<a href="?p=1">1</a>')],
      unexpectedRoute()
    ]);
    const requests = () => fetcher.mock.calls.map(([url]) => url);
    const input = { source: 'v2ex' as const, id: '1231874', fetcher };
    const topic = await getTopic(input);
    expect(topic.replies).toHaveLength(100);
    expect(topic).toMatchObject({
      replyCount: 107,
      replyCompleteness: 'complete',
      replyHasMore: true,
      replyNextPage: 2
    });
    expect(requests().sort()).toEqual([api, first]);

    const read = { ...input, replyCount: topic.replyCount };
    fetcher.mockClear();
    const replies = await getReplies({ ...read, order: 'oldest', position: { kind: 'cursor', page: 2, offset: null } });
    expect(replies.items.map(({ floor }) => floor)).toEqual(tail);
    expect(replies).toMatchObject({
      completeness: 'complete',
      currentPage: 2,
      previousPage: 1,
      hasMore: false,
      nextPage: null,
      totalCount: 107
    });
    expect(requests()).toEqual([second]);

    fetcher.mockClear();
    const newest = await getReplies({ ...read, order: 'newest', position: { kind: 'start' } });
    expect(newest.items.map(({ floor }) => floor)).toEqual([...tail].reverse());
    expect(newest).toMatchObject({ currentPage: 2, hasMore: true, nextPage: 1, totalCount: 107 });
    expect(requests()).toEqual([first, second]);

    fetcher.mockClear();
    const target = await getReplies({ ...read, order: 'oldest', position: { kind: 'target', target: { floor: 105 } } });
    expect(target.items.map(({ floor }) => floor)).toEqual(tail);
    expect(target).toMatchObject({ currentPage: 2, previousPage: 1, hasMore: false, nextPage: null });
    expect(requests()).toEqual([first, second]);
  });

  it.each([
    { name: 'a changed reply declaration on page two', count: 108, floors: [101, 102, 103, 104, 105, 106, 107] },
    {
      name: 'a missing floor after the explicit links are exhausted',
      count: 107,
      floors: [101, 102, 103, 104, 106, 107]
    },
    {
      name: 'a duplicate floor and comment id across pages',
      count: 107,
      floors: [100, 102, 103, 104, 105, 106, 107],
      expected: [102, 103, 104, 105, 106, 107]
    },
    { name: 'an external pagination link', count: 107, floors: [101, 102, 103, 104, 105, 106, 107], external: true }
  ])(
    'keeps every unique parsed row for $name without using the replies API',
    async ({ count, floors, expected, external }) => {
      const first = 'https://www.v2ex.com/t/1231875';
      const second = first + '?p=2';
      const link = external ? 'https://example.com/t/1231875?p=2' : '/t/1231875?p=2';
      const fetcher = routeFetcher([
        ['/api/topics/show.json', topicResponse({ id: 1231875, title: 'V2EX invalid paged replies', replies: 107 })],
        [{ exact: first }, replyPage(107, replyRows(91000, firstPageFloors), `<a href="${link}">2</a>`)],
        [{ exact: second }, replyPage(count, replyRows(91000, floors))],
        unexpectedRoute()
      ]);
      const input = { source: 'v2ex' as const, id: '1231875', fetcher };
      const topic = await getTopic(input);
      expect(topic.replies).toHaveLength(100);
      expect(topic.replyHasMore).toBe(!external);

      const read = { ...input, order: 'oldest' as const, replyCount: topic.replyCount };
      const firstPage = await getReplies({ ...read, position: { kind: 'start' } });
      expect(firstPage.items.map(({ floor }) => floor)).toEqual(firstPageFloors);
      expect(fetcher.mock.calls.map(([input]) => input).sort()).toEqual([
        'https://www.v2ex.com/api/topics/show.json?id=1231875',
        first,
        first
      ]);
      if (external) {
        expect(firstPage).toMatchObject({ completeness: 'partial', hasMore: false, nextPage: null, totalCount: 107 });
        return;
      }
      fetcher.mockClear();
      const secondPage = await getReplies({ ...read, position: { kind: 'cursor', page: 2, offset: null } });
      expect(secondPage.items.map(({ floor }) => floor)).toEqual(expected ?? floors);
      expect(secondPage).toMatchObject({ completeness: 'partial', totalCount: 107 });
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([second]);
    }
  );

  it('keeps valid V2EX rows around a malformed node', async () => {
    const fetcher = v2exTopicPages(
      topicResponse({ id: 820, title: 'V2EX malformed reply node', replies: 2 }),
      [
        { id: 7501, member: { username: 'alice' }, content_rendered: '<p>first</p>' },
        { id: 7503, member: { username: 'carol' }, content_rendered: '<p>third</p>' }
      ],
      'https://www.v2ex.com/t/820',
      `
          <script type="application/ld+json">
            {"commentCount":2,"interactionStatistic":[
              {"interactionType":"https://schema.org/ReplyAction","userInteractionCount":2}
            ]}
          </script>
          <div id="r_7501" class="cell"><span class="no">1</span><strong><a href="/member/alice">alice</a></strong><div class="reply_content">first</div></div>
          <div id="r_7502" class="cell"><span class="no">2</span></div>
          <div id="r_7503" class="cell"><span class="no">3</span><strong><a href="/member/carol">carol</a></strong><div class="reply_content">third</div></div>
          <div id="r_invalid" class="cell"><span class="no">4</span><div class="reply_content"><p>&nbsp;</p></div></div>
          <div id="r_author" class="cell"><span class="no">5</span><strong><a href="/member/dave">dave</a></strong><div class="reply_content"><p>&nbsp;</p></div></div>
          <div id="r_image" class="cell"><span class="no">6</span><div class="reply_content"><img src="/static/reply.png"></div></div>
        `
    );

    const topic = await getTopic({ source: 'v2ex', id: '820', fetcher });
    expect(topic).toMatchObject({
      replies: [
        expect.objectContaining({ commentId: 7501, floor: 1 }),
        expect.objectContaining({ commentId: 7502, floor: 2 }),
        expect.objectContaining({ commentId: 7503, floor: 3 }),
        expect.objectContaining({ author: 'dave', floor: 5 }),
        expect.objectContaining({ floor: 6 })
      ],
      replyCount: undefined,
      replyCompleteness: 'partial',
      replyHasMore: false
    });
    const refreshed = await firstV2exReplies('820', fetcher);
    expect(refreshed.items.map(({ floor }) => floor)).toEqual([1, 2, 3, 5, 6]);
    expect(refreshed).toMatchObject({ completeness: 'partial', totalCount: undefined });
    expect(fetcher.mock.calls.map(([input]) => input)).not.toContain(
      'https://www.v2ex.com/api/replies/show.json?topic_id=820&page=1'
    );
  });

  it('accepts a self-consistent V2EX commentCount-only reply snapshot', async () => {
    const fetcher = routeFetcher([
      ['/api/topics/show.json', topicResponse({ id: 821, title: 'V2EX commentCount reply snapshot', replies: 2 })],
      failingRoute('/api/replies/show.json', 'public replies API must not run'),
      [
        { exact: 'https://www.v2ex.com/t/821' },
        html(`
          <script type="application/ld+json">{"commentCount":"3"}</script>
          <div id="r_7601" class="cell"><span class="no">1</span><strong><a href="/member/alice">alice</a></strong><div class="reply_content">first</div></div>
          <div id="r_7602" class="cell"><span class="no">2</span><strong><a href="/member/bob">bob</a></strong><div class="reply_content">second</div></div>
          <div id="r_7603" class="cell"><span class="no">3</span><strong><a href="/member/carol">carol</a></strong><div class="reply_content">third</div></div>
        `)
      ]
    ]);

    const topic = await getTopic({ source: 'v2ex', id: '821', fetcher });

    expect(topic.replyCount).toBe(3);
    expect(topic.replies.map(({ floor }) => floor)).toEqual([1, 2, 3]);
    expect(sourceDiagnosticSummary(topic)).toMatchObject({ parserVariant: 'html-topic' });
  });

  it('keeps rows with conflicting V2EX declarations', async () => {
    const fetcher = v2exTopicPages(
      topicResponse({ id: 822, title: 'V2EX conflicting reply declarations', replies: 2 }),
      [],
      'https://www.v2ex.com/t/822',
      `
          <script type="application/ld+json">
            {"commentCount":3,"interactionStatistic":[
              {"interactionType":"https://schema.org/ReplyAction","userInteractionCount":2}
            ]}
          </script>
          <div id="r_7701" class="cell"><span class="no">1</span><strong><a href="/member/alice">alice</a></strong><div class="reply_content">first</div></div>
          <div id="r_7702" class="cell"><span class="no">2</span><strong><a href="/member/bob">bob</a></strong><div class="reply_content">second</div></div>
        `
    );

    const topic = await getTopic({ source: 'v2ex', id: '822', fetcher });
    expect(topic.replies.map(({ floor }) => floor)).toEqual([1, 2]);
    expect(topic.replyHasMore).toBe(false);
    expect(topic.replyCount).toBe(2);
    const replies = await getReplies({
      source: 'v2ex',
      id: '822',
      order: 'oldest',
      position: { kind: 'start' },
      replyCount: topic.replyCount,
      fetcher
    });
    expect(replies.items.map(({ floor }) => floor)).toEqual([1, 2]);
    expect(replies).toMatchObject({ completeness: 'partial', totalCount: 2 });
    expect(fetcher.mock.calls.map(([input]) => input)).not.toContain(
      'https://www.v2ex.com/api/replies/show.json?topic_id=822&page=1'
    );
  });

  it('keeps a V2EX reply collection shorter than the declared count', async () => {
    const fetcher = v2exTopicPages(
      topicResponse({ id: 816, title: 'V2EX reply race', replies: 3, content_rendered: '<p>detail body</p>' }),
      [
        { id: 8101, member: { username: 'alice' }, content_rendered: '<p>first</p>', created: 1780000100 },
        { id: 8102, member: { username: 'bob' }, content_rendered: '<p>second</p>', created: 1780000200 }
      ],
      'https://www.v2ex.com/t/816',
      `
          <script type="application/ld+json">
            {"interactionStatistic":[
              {"interactionType":"https://schema.org/ReplyAction","userInteractionCount":3}
            ]}
          </script>
          <div id="r_8101" class="cell"><span class="no">1</span><strong><a href="/member/alice">alice</a></strong><div class="reply_content">first</div></div>
          <div id="r_8102" class="cell"><span class="no">2</span><strong><a href="/member/bob">bob</a></strong><div class="reply_content">second</div></div>
        `
    );

    const topic = await getTopic({ source: 'v2ex', id: '816', fetcher });
    expect(topic.replies.map(({ floor }) => floor)).toEqual([1, 2]);
    expect(topic.replyHasMore).toBe(false);
    const replies = await firstV2exReplies('816', fetcher);
    expect(replies.items.map(({ floor }) => floor)).toEqual([1, 2]);
    expect(replies).toMatchObject({ completeness: 'partial', totalCount: 3 });
    expect(fetcher.mock.calls.map(([input]) => input)).not.toContain(
      'https://www.v2ex.com/api/replies/show.json?topic_id=816&page=1'
    );
  });

  it('keeps the V2EX thanks count when an icon attribute contains a quoted greater-than sign', async () => {
    const fetcher = v2exTopicPages(
      topicResponse({ id: 815, title: 'V2EX quoted icon attribute', replies: 1 }),
      [],
      'https://www.v2ex.com/t/815',
      `
          <div id="r_8015" class="cell">
            <span class="no">1</span>
            <span class="small fade"><img title="1 > 0" src="/static/img/heart.png"> 2</span>
            <div class="reply_content">reply</div>
          </div>
        `
    );

    const topic = await getTopic({ source: 'v2ex', id: '815', fetcher });

    expect(topic.replies[0]).toMatchObject({ commentId: 8015, thanksCount: 2 });
  });

  it('ignores malformed V2EX reply target links without dropping replies', async () => {
    const fetcher = v2exTopicPages(
      topicResponse({ id: 814, title: 'V2EX malformed reply target', replies: 1 }),
      [],
      'https://www.v2ex.com/t/814',
      '<div id="r_8001" class="cell"><span class="no">1</span><div class="reply_content">@<a href="/member/%E0%A4%A">bad</a> reply</div></div>'
    );

    const topic = await getTopic({ source: 'v2ex', id: '814', fetcher });

    expect(topic.replies[0]).toMatchObject({ commentId: 8001, floor: 1 });
    expect(topic.replies[0].replyTarget).toBeUndefined();
  });

  it('uses a complete legacy V2EX HTML reply collection without the replies API', async () => {
    const fetcher = routeFetcher([
      [
        '/api/topics/show.json',
        jsonResponse([
          {
            id: 811,
            title: 'V2EX fallback detail',
            url: 'https://www.v2ex.com/t/811',
            created: 1780000000,
            replies: 2,
            node: { name: 'create', title: '分享创造' },
            member: { username: 'neo' },
            content_rendered: '<p>detail body</p>'
          }
        ])
      ],
      failingRoute('/api/replies/show.json', '请求超时，请稍后重试'),
      [
        { exact: 'https://www.v2ex.com/t/811' },
        html(`
          <div id="r_7101" class="cell">
            <img class="avatar" src="//cdn.v2ex.com/a.png" />
            <span class="no">1</span>
            <strong><a href="/member/alice" class="dark">alice</a></strong>
            <span class="ago" title="2026-05-28 10:01:40 +08:00">1h ago</span>
            <div class="reply_content">first html reply</div>
          </div>
          <div id="r_7102" class="cell">
            <img class="avatar" src="//cdn.v2ex.com/b.png" />
            <span class="no">2</span>
            <strong><a href="/member/bob" class="dark">bob</a></strong>
            <span class="ago" title="2026-05-28 10:03:20 +08:00">1h ago</span>
            <span class="small">3 thanks</span>
            <div class="reply_content">@<a href="/member/alice">alice</a> second html reply</div>
          </div>
        `)
      ]
    ]);

    const topic = await getTopic({ source: 'v2ex', id: '811', fetcher });

    expect(topic.replyCount).toBe(2);
    expect(topic.replies).toHaveLength(2);
    expect(topic.replies[0]).toMatchObject({
      author: 'alice',
      authorAvatar: 'https://cdn.v2ex.com/a.png',
      commentId: 7101,
      contentHtml: expect.stringContaining('first html reply'),
      floor: 1
    });
    expect(topic.replies[1]).toMatchObject({
      author: 'bob',
      commentId: 7102,
      floor: 2,
      replyTarget: { author: { name: 'alice', username: 'alice' } },
      thanksCount: 3
    });
    expect(sourceDiagnosticSummary(topic)).toMatchObject({
      parserVariant: 'html-topic-fallback',
      partialErrorCount: 0
    });
    expect(fetcher.mock.calls.map(([input]) => input)).not.toContain(
      'https://www.v2ex.com/api/replies/show.json?topic_id=811&page=1'
    );
  });

  it.each([
    { resource: 'replies', query: 'topic_id=813&page=1' },
    { resource: 'replies', query: 'topic_id=812&topic_id=813&page=1' },
    { resource: 'topics', query: 'id=813' }
  ])(
    'rejects another V2EX topic at the final $resource API URL after HTTP 503 ($query, TOPIC-03)',
    async ({ resource, query }) => {
      const anonymousFetcher = vi.fn<Fetcher>(async (url) => {
        const path = new URL(url).pathname;
        if (path === '/t/812') return new Response('', { status: 503 });
        const response =
          path === '/api/topics/show.json'
            ? topicResponse({ id: 812, title: 'Topic', replies: 1 })
            : jsonResponse([{ id: 7201, member: { username: 'other' }, content_rendered: '<p>other reply</p>' }]);
        return withResponseUrl(
          response,
          path === '/api/' + resource + '/show.json' ? 'https://www.v2ex.com' + path + '?' + query : url
        );
      });
      const gateway = createReadGateway({ anonymousFetcher, fetcher: vi.fn(), nodeSeekUserAgent: () => '' });
      await expect(
        gateway.getReplies({ source: 'v2ex', id: '812', order: 'oldest', position: { kind: 'start' } })
      ).rejects.toThrow('主题与请求不符');
      expect(anonymousFetcher).toHaveBeenCalledTimes(resource === 'topics' ? 2 : 3);
    }
  );

  it('validates the API topic behind both the opening page and fallback collection (TOPIC-01/03)', async () => {
    const fetcher: Fetcher = async (url) => {
      if (url.includes('/api/topics/'))
        return withResponseUrl(topicResponse({ id: 812, title: 'Topic', replies: 1 }), url.replace('812', '813'));
      return new Response('', { status: 503 });
    };
    await expect(getTopic({ source: 'v2ex', id: '812', fetcher })).rejects.toThrow('主题与请求不符');
    const valid: Fetcher = async (url) => {
      if (url.includes('/api/topics/'))
        return withResponseUrl(topicResponse({ id: 812, title: 'Topic', replies: 1 }), url);
      if (url.includes('/api/replies/'))
        return withResponseUrl(
          jsonResponse([{ id: 7201, member: { username: 'alice' }, content: 'reply' }]),
          'https://www.v2ex.com/api/replies/show.json?page=1&topic_id=812'
        );
      return new Response('', { status: 503 });
    };
    await expect(firstV2exReplies('812', valid)).resolves.toMatchObject({
      items: [{ commentId: 7201 }],
      completeness: 'complete'
    });
  });

  it('falls back to the V2EX replies API only after the origin HTML request fails', async () => {
    const fetcher = unavailableTopicPage(
      {
        id: 812,
        title: 'V2EX API fallback detail',
        replies: 2,
        content_rendered: '<p>detail body</p>'
      },
      [
        {
          id: 7201,
          member: { username: 'alice' },
          content_rendered: '<p>first API reply</p>',
          created: 1780000100
        },
        {
          id: 7202,
          member: { username: 'bob' },
          content_rendered: '<p>second API reply</p>',
          created: 1780000200
        }
      ]
    );

    const topic = await getTopic({ source: 'v2ex', id: '812', fetcher });

    expect(topic).toMatchObject({ replies: [], replyHasMore: false });
    expect(topic.replyCount).toBe(2);

    const replies = await firstV2exReplies('812', fetcher);

    expect(replies.totalCount).toBe(2);
    expect(replies.items.map(({ author, commentId, floor }) => ({ author, commentId, floor }))).toEqual([
      { author: 'alice', commentId: 7201, floor: undefined },
      { author: 'bob', commentId: 7202, floor: undefined }
    ]);
    expect(sourceDiagnosticSummary(replies)).toMatchObject({
      parserVariant: 'api-topic-fallback',
      partialErrorCount: 1
    });
    expect(fetcher.mock.calls.map(([input]) => input)).toContain(
      'https://www.v2ex.com/api/replies/show.json?topic_id=812&page=1'
    );
  });

  it('confirms an empty V2EX API fallback after the origin HTML request fails', async () => {
    const fetcher = unavailableTopicPage({ id: 818, title: 'V2EX empty API fallback', replies: 0 }, []);

    const topic = await getTopic({ source: 'v2ex', id: '818', fetcher });

    expect(topic).toMatchObject({ replies: [], replyHasMore: false });
    expect(topic.replyCount).toBe(0);

    const replies = await firstV2exReplies('818', fetcher);

    expect(replies).toMatchObject({ totalCount: 0, items: [], hasMore: false, nextPage: null });
    expect(sourceDiagnosticSummary(replies)).toMatchObject({
      parserVariant: 'api-topic-fallback',
      partialErrorCount: 1
    });
    expect(fetcher.mock.calls.map(([input]) => input)).toContain(
      'https://www.v2ex.com/api/replies/show.json?topic_id=818&page=1'
    );
  });

  it('keeps a nonempty V2EX API fallback against a stale zero count', async () => {
    const fetcher = unavailableTopicPage({ id: 823, title: 'V2EX stale zero topic count', replies: 0 }, [
      { id: 7801, member: { username: 'alice' }, content_rendered: '<p>newer reply</p>' }
    ]);

    const topic = await getTopic({ source: 'v2ex', id: '823', fetcher });
    expect(topic).toMatchObject({ replies: [], replyHasMore: false });
    const replies = await firstV2exReplies('823', fetcher);
    expect(replies.items.map(({ commentId }) => commentId)).toEqual([7801]);
    expect(replies).toMatchObject({ completeness: 'partial', totalCount: undefined });
  });

  it('keeps usable HTML rows when a stale API count says empty', async () => {
    const fetcher = routeFetcher([
      [
        '/api/topics/show.json',
        topicResponse({ id: 819, title: 'V2EX empty API fallback with legacy HTML', replies: 0 })
      ],
      [
        { exact: 'https://www.v2ex.com/t/819' },
        html(`
          <div id="r_7401" class="cell">
            <span class="no">1</span>
            <strong><a href="/member/alice">alice</a></strong>
            <div class="reply_content">unproven HTML reply</div>
          </div>
        `)
      ],
      ['/api/replies/show.json', jsonResponse([])],
      unexpectedRoute()
    ]);

    const topic = await getTopic({ source: 'v2ex', id: '819', fetcher });

    expect(topic.replies.map(({ floor }) => floor)).toEqual([1]);
    expect(topic).toMatchObject({ replyHasMore: false, replyNextPage: null });
    expect(topic.replyCount).toBeUndefined();
    fetcher.mockClear();

    const replies = await firstV2exReplies('819', fetcher);

    expect(replies.items.map(({ floor }) => floor)).toEqual([1]);
    expect(replies).toMatchObject({ completeness: 'partial', totalCount: undefined, hasMore: false, nextPage: null });
    expect(fetcher.mock.calls.map(([input]) => input)).toEqual(['https://www.v2ex.com/t/819']);
    expect(sourceDiagnosticSummary(replies)).toMatchObject({
      parserVariant: 'html-topic-partial',
      partialErrorCount: 0
    });
  });

  it('keeps an incomplete V2EX replies API fallback', async () => {
    const fetcher = unavailableTopicPage({ id: 813, title: 'V2EX incomplete API fallback', replies: 3 }, [
      { id: 7301, member: { username: 'alice' }, content_rendered: '<p>first</p>' },
      { id: 7302, member: { username: 'bob' }, content_rendered: '<p>second</p>' }
    ]);

    const topic = await getTopic({ source: 'v2ex', id: '813', fetcher });
    expect(topic).toMatchObject({ replies: [], replyHasMore: false });
    const replies = await firstV2exReplies('813', fetcher);
    expect(replies.items.map(({ floor }) => floor)).toEqual([undefined, undefined]);
    expect(replies).toMatchObject({ completeness: 'partial', totalCount: 3 });
  });

  it.each([
    { count: undefined, replies: { error: 'unavailable' }, empty: false },
    { count: 0, replies: { error: 'unavailable' }, empty: false },
    { count: 0, replies: [], empty: true }
  ])(
    'requires an actual reply array to confirm an empty V2EX topic ($count, empty=$empty)',
    async ({ count, replies, empty }) => {
      const fetcher = routeFetcher([
        ['/api/topics/show.json', jsonResponse([{ id: 824, title: 'V2EX fixture', replies: count }])],
        failingRoute({ exact: 'https://www.v2ex.com/t/824' }, 'origin HTML unavailable'),
        ['/api/replies/show.json', jsonResponse(replies)]
      ]);
      const topic = await getTopic({ source: 'v2ex', id: '824', fetcher });
      expect(topic).toMatchObject({ replyCompleteness: 'partial' });
      expect(topic.replyWatermark).toBeUndefined();
      if (count === undefined) expect(topic.replyCount).toBeUndefined();
      const result = firstV2exReplies('824', fetcher);
      if (empty)
        await expect(result).resolves.toMatchObject({
          items: [],
          completeness: 'complete',
          totalCount: 0,
          replyWatermark: 0
        });
      else await expect(result).rejects.toThrow();
    }
  );

  it('drops an empty API record without declaring the remaining row complete', async () => {
    const fetcher = unavailableTopicPage({ id: 824, title: 'V2EX malformed API reply', replies: 2 }, [
      { id: 7901, member: { username: 'alice' }, content_rendered: '<p>usable</p>' },
      {}
    ]);

    const replies = await firstV2exReplies('824', fetcher);

    expect(replies.items.map(({ commentId, floor }) => ({ commentId, floor }))).toEqual([
      { commentId: 7901, floor: undefined }
    ]);
    expect(replies).toMatchObject({ completeness: 'partial', totalCount: 2 });
  });

  it('keeps identified empty and image-only API replies', async () => {
    const fetcher = unavailableTopicPage({ id: 826, title: 'V2EX empty markup reply', replies: 4 }, [
      { id: 7961, member: { username: 'alice' }, content_rendered: '<p>usable</p>' },
      { id: 7962, content_rendered: '<p>   </p>' },
      { id: 7963, content_rendered: '<p>&nbsp;</p>' },
      { id: 7964, content_rendered: '<p><img src="/static/reply.png"></p>' }
    ]);

    const replies = await firstV2exReplies('826', fetcher);

    expect(replies.items.map(({ commentId, floor }) => ({ commentId, floor }))).toEqual([
      { commentId: 7961, floor: undefined },
      { commentId: 7962, floor: undefined },
      { commentId: 7963, floor: undefined },
      { commentId: 7964, floor: undefined }
    ]);
    expect(replies).toMatchObject({ completeness: 'complete', totalCount: 4 });
  });

  it('keeps usable HTML rows when the topic API fallback fails', async () => {
    const fetcher = routeFetcher([
      failingRoute('/api/topics/show.json', 'topic API unavailable'),
      [
        { exact: 'https://www.v2ex.com/t/825' },
        html(`
          <div id="r_7951" class="cell">
            <span class="no">1</span>
            <strong><a href="/member/alice">alice</a></strong>
            <div class="reply_content">usable HTML reply</div>
          </div>
        `)
      ],
      failingRoute('/api/replies/show.json', 'replies API must not run')
    ]);

    const replies = await firstV2exReplies('825', fetcher);

    expect(replies.items.map(({ commentId, floor }) => ({ commentId, floor }))).toEqual([
      { commentId: 7951, floor: 1 }
    ]);
    expect(replies).toMatchObject({ completeness: 'partial', totalCount: undefined });
  });

  it('keeps V2EX all feed pagination open through the recent HTML list', async () => {
    const fetcher = routeFetcher([
      [
        { exact: 'https://www.v2ex.com/?tab=all' },
        html(`
          <div class="cell item"><a class="topic-link" href="/t/501#reply0">V2EX all first</a><a class="node" href="/go/create">分享创造</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:05:00 +08:00"></span></div>
          <div class="cell item"><a class="topic-link" href="/t/500#reply0">V2EX all second</a><a class="node" href="/go/create">分享创造</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:04:00 +08:00"></span></div>
          <div class="cell item"><a class="topic-link" href="/t/499#reply0">V2EX all third</a><a class="node" href="/go/create">分享创造</a><strong><a href="/member/neo">neo</a></strong><span title="2026-05-20 00:03:00 +08:00"></span></div>
          <a href="/recent">更多新主题</a>
        `)
      ],
      [
        '/recent?p=1',
        html(`
          <div class="cell"><a class="topic-link" href="/t/501#reply1">V2EX all first duplicate</a><a class="node" href="/go/create">分享创造</a><a href="/member/neo">neo</a><span title="2026-05-20 00:05:00"></span></div>
          <div class="cell"><a class="topic-link" href="/t/500#reply1">V2EX all second duplicate</a><a class="node" href="/go/create">分享创造</a><a href="/member/neo">neo</a><span title="2026-05-20 00:04:00"></span></div>
          <div class="cell"><a class="topic-link" href="/t/499#reply1">V2EX all third duplicate</a><a class="node" href="/go/create">分享创造</a><a href="/member/neo">neo</a><span title="2026-05-20 00:03:00"></span></div>
          <div class="cell"><a class="topic-link" href="/t/498#reply1">V2EX recent first</a><a class="node" href="/go/create">分享创造</a><a href="/member/neo">neo</a><span title="2026-05-20 00:02:00"></span></div>
          <div class="cell"><a class="topic-link" href="/t/497#reply1">V2EX recent second</a><a class="node" href="/go/create">分享创造</a><a href="/member/neo">neo</a><span title="2026-05-20 00:01:00"></span></div>
          <div class="cell"><a class="topic-link" href="/t/496#reply1">V2EX recent third</a><a class="node" href="/go/create">分享创造</a><a href="/member/neo">neo</a><span title="2026-05-20 00:00:00"></span></div>
        `)
      ],
      unexpectedRoute()
    ]);

    const first = await getFeed({ source: 'v2ex', limit: 3, fetcher });
    const second = await getFeed({ source: 'v2ex', page: first.nextPage ?? 2, limit: 3, fetcher });

    expect(first.items.map((item) => item.id)).toEqual(['501', '500', '499']);
    expect(first.hasMore).toBe(true);
    expect(first.nextPage).toBe(2);
    expect(second.items.map((item) => item.id)).toEqual(['498', '497', '496']);
    expect(fetcher.mock.calls.map((call) => call[0]).join('\n')).toContain('https://www.v2ex.com/recent?p=1');
  });

  it('does not skip V2EX recent items after the all tab default page', async () => {
    const item = (id: number, title: string, time: string) => `
      <div class="cell item">
        <a class="topic-link" href="/t/${id}#reply0">${title}</a>
        <a class="node" href="/go/create">分享创造</a>
        <strong><a href="/member/neo">neo</a></strong>
        <span title="${time} +08:00"></span>
      </div>
    `;
    const fetcher = routeFetcher([
      [
        { exact: 'https://www.v2ex.com/?tab=all' },
        html(
          `${Array.from({ length: 20 }, (_, index) => item(900 - index, `all ${index}`, `2026-05-20 00:${String(59 - index).padStart(2, '0')}:00`)).join('')}<a href="/recent">更多新主题</a>`
        )
      ],
      [
        { exact: 'https://www.v2ex.com/recent?p=1' },
        html(
          `${Array.from({ length: 20 }, (_, index) => item(850 - index, `recent p1 ${index}`, `2026-05-20 00:${String(39 - index).padStart(2, '0')}:00`)).join('')}<a href="/recent?p=2">下一页</a>`
        )
      ],
      [
        { exact: 'https://www.v2ex.com/recent?p=2' },
        html(
          `${Array.from({ length: 20 }, (_, index) => item(800 - index, `recent p2 ${index}`, `2026-05-19 23:${String(59 - index).padStart(2, '0')}:00`)).join('')}<a href="/recent?p=3">下一页</a>`
        )
      ],
      [
        { exact: 'https://www.v2ex.com/recent?p=3' },
        html(
          Array.from({ length: 20 }, (_, index) =>
            item(700 - index, `recent p3 ${index}`, `2026-05-19 22:${String(59 - index).padStart(2, '0')}:00`)
          ).join('')
        )
      ],
      unexpectedRoute()
    ]);

    const first = await getFeed({ source: 'v2ex', limit: 30, fetcher });
    const second = await getFeed({
      source: 'v2ex',
      page: first.nextPage ?? 2,
      cursor: first.nextCursor ?? undefined,
      limit: 30,
      fetcher
    });

    expect(first.items).toHaveLength(20);
    expect(second.items.map((topic) => topic.id).slice(0, 3)).toEqual(['850', '849', '848']);
    expect(fetcher.mock.calls.map((call) => call[0])).toContain('https://www.v2ex.com/recent?p=1');
  });

  it('reads V2EX search hits when SOV2EX returns a top-level hits array', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        total: 1,
        hits: [
          {
            _source: {
              id: 934576,
              title: 'GPT search result',
              member: 'neo',
              created: '2026-05-20T00:00:00',
              replies: 2
            },
            highlight: { title: ['GPT search result'] }
          }
        ]
      })
    );

    const search = await searchTopics({ source: 'v2ex', query: 'gpt', fetcher });

    expect(search.items[0]).toMatchObject({ source: 'v2ex', id: '934576', title: 'GPT search result' });
  });

  it('passes empty and partial SOV2EX timeouts through and applies exclusions to the body excerpt', async () => {
    const search = (hits: unknown[]) =>
      searchTopics({
        source: 'v2ex',
        query: '主题 -排除词',
        fetcher: async () => jsonResponse({ total: 2, hits, timed_out: true })
      });
    const result = await search([
      {
        _source: { id: 1, title: '主题一', content: '后备正文' },
        highlight: { title: ['主题一'], content: ['<em>排除词</em>'] }
      },
      {
        _source: { id: 2, title: '主题二', created: '2026-05-20T00:00:00Z', replies: 0 },
        highlight: { title: ['主题二'], 'reply_list.content': ['来自<em>回复的摘要</em>'] }
      }
    ]);
    expect(result.items).toMatchObject([
      { id: '2', excerpt: '来自回复的摘要', replyCount: 0, createdAt: '2026-05-20T00:00:00.000Z' }
    ]);
    expect(result.items[0]?.lastReplyAt).toBeUndefined();
    expect(result.timedOut).toBe(true);
    await expect(search([])).resolves.toMatchObject({ items: [], timedOut: true });
  });

  it.each([
    '<html>Maintenance</html>',
    '{"error":"temporarily unavailable","hits":[]}',
    '{"success":false,"data":[]}',
    '{"hits":{"total":0}}'
  ])('reports malformed SOV2EX responses as a search failure: %s', async (body) => {
    await expect(
      searchTopics({ source: 'v2ex', query: 'topic', fetcher: async () => new Response(body) })
    ).rejects.toMatchObject({ reason: 'parse_empty' });
  });

  it.each([{ payload: [] }, { payload: { hits: [] } }, { payload: { hits: { hits: [] } } }, { payload: { data: [] } }])(
    'accepts an explicitly empty SOV2EX hits collection: $payload',
    async ({ payload }) => {
      await expect(
        searchTopics({ source: 'v2ex', query: 'topic', fetcher: async () => jsonResponse(payload) })
      ).resolves.toMatchObject({ items: [], errors: {}, hasMore: false });
    }
  );

  it('leaves V2EX search and feed topic dates unknown when no timestamp was supplied', async () => {
    const search = await searchTopics({
      source: 'v2ex',
      query: 'topic',
      fetcher: async () => jsonResponse({ hits: [{ id: 12, title: 'Topic' }] })
    });
    const feed = await getFeed({
      source: 'v2ex',
      fetcher: async () =>
        new Response(
          '<div class="cell item"><a class="topic-link" href="/t/12">Topic</a><span class="topic_info">2 days ago</span></div>'
        )
    });
    for (const topic of [search.items[0], feed.items[0]]) {
      expect(topic.createdAt).toBe('');
      expect(topic.lastReplyAt).toBeUndefined();
    }
    expect(feed.items[0].displayTimeText).toBe('2 days ago');
    const dated = await getFeed({
      source: 'v2ex',
      fetcher: async () =>
        html(
          '<div class="cell item"><a class="topic-link" href="/t/13">Topic</a><span class="topic_info"><time>2025-02-01T00:00:00Z</time></span></div>' +
            '<div class="cell item"><a class="topic-link" href="/t/14#reply0">Zero Topic</a><span class="topic_info"><time>2025-02-01T00:00:00Z</time></span></div>'
        )
    });
    expect(dated.items[0]).toMatchObject({ createdAt: '', lastReplyAt: '2025-02-01T00:00:00.000Z' });
    expect(dated.items[1]).toMatchObject({
      createdAt: '2025-02-01T00:00:00.000Z',
      lastReplyAt: '2025-02-01T00:00:00.000Z',
      replyCount: 0
    });
    const detail = await getTopic({
      source: 'v2ex',
      id: '12',
      fetcher: async (url) =>
        new URL(url).pathname === '/api/topics/show.json'
          ? jsonResponse([{ id: 12, title: 'Topic', last_touched: 1780000200 }])
          : html('<title>Topic</title>')
    });
    expect(detail).toMatchObject({ createdAt: '', lastReplyAt: '2026-05-28T20:30:00.000Z' });
  });

  it('passes V2EX search pages through SOV2EX offsets', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      const from = url.searchParams.get('from');
      return jsonResponse({
        hits: {
          total: { value: 2 },
          hits: [
            {
              _source: {
                id: from === '0' ? 934576 : 934577,
                title: from === '0' ? 'GPT first V2EX result' : 'GPT second V2EX result',
                member: 'neo',
                created: '2026-05-20T00:00:00',
                replies: 2
              }
            }
          ]
        }
      });
    });

    const first = await searchTopics({ source: 'v2ex', query: 'gpt', limit: 1, fetcher });
    const second = await searchTopics({ source: 'v2ex', query: 'gpt', page: first.nextPage ?? 2, limit: 1, fetcher });

    expect(first.items.map((item) => item.id)).toEqual(['934576']);
    expect(first.hasMore).toBe(true);
    expect(first.nextPage).toBe(2);
    expect(second.items.map((item) => item.id)).toEqual(['934577']);
    const calls = fetcher.mock.calls.map((call) => call[0]).join('\n');
    expectIncludes(calls, 'from=1', 'sort=sumup', 'version=1.0.1');
  });

  it.each([1000, 1250])('consumes the final SOV2EX window and stops at its depth limit (total %s)', async (total) => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      const from = Number(url.searchParams.get('from'));
      const size = Number(url.searchParams.get('size'));
      // Official handler.go permits size <= 50 and from + size <= 1000.
      if (size > 50 || from + size > 1000) return Response.json({ message: 'too deep paging' }, { status: 400 });
      return jsonResponse({
        total,
        hits: Array.from({ length: size }, (_, index) => ({
          _source: { id: from + index + 1, title: 'match', member: 'alice', created: '2026-09-01T00:00:00Z' }
        }))
      });
    });
    const read = (page: number) => searchTopics({ source: 'v2ex', query: 'match', limit: 30, page, fetcher });
    const beforeLast = await read(33);
    expect(beforeLast.items.map((item) => item.id)).toEqual(Array.from({ length: 30 }, (_, i) => String(961 + i)));
    expect(beforeLast.nextPage).toBe(34);
    const last = await read(beforeLast.nextPage!);
    expect(last.items.map((item) => item.id)).toEqual(Array.from({ length: 10 }, (_, i) => String(991 + i)));
    expect(last).toMatchObject({ hasMore: false, nextPage: null });
    expect(new URL(fetcher.mock.calls[1][0]).searchParams.get('size')).toBe('10');
    await expect(read(35)).resolves.toMatchObject({ items: [], hasMore: false, nextPage: null });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('uses a stable legal SOV2EX batch size when the requested limit exceeds the service maximum', async () => {
    const fetcher = vi.fn(async (input: string) => {
      const url = new URL(input);
      const from = Number(url.searchParams.get('from'));
      const size = Number(url.searchParams.get('size'));
      if (size > 50) return Response.json({ message: 'size too large' }, { status: 400 });
      return jsonResponse({
        total: 100,
        hits: Array.from({ length: Math.min(size, 100 - from) }, (_, index) => ({
          _source: { id: from + index + 1, title: 'match', member: 'alice', created: '2026-09-01T00:00:00Z' }
        }))
      });
    });
    const first = await searchTopics({ source: 'v2ex', query: 'match', limit: 90, fetcher });
    expect(first.nextPage).toBe(2);
    const second = await searchTopics({ source: 'v2ex', query: 'match', limit: 90, page: first.nextPage!, fetcher });
    expect([...first.items, ...second.items].map((item) => item.id)).toEqual(
      Array.from({ length: 100 }, (_, i) => String(i + 1))
    );
    expect(second).toMatchObject({ hasMore: false, nextPage: null });
    expect(fetcher.mock.calls.map(([url]) => new URL(url).searchParams.get('size'))).toEqual(['50', '50']);
  });

  it('passes V2EX relevance and time sorting through real SOV2EX parameters', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ hits: [] }));

    await searchTopics({ source: 'v2ex', query: 'gpt', sort: 'relevance', fetcher });
    await searchTopics({ source: 'v2ex', query: 'gpt', sort: 'time', fetcher });

    expect(fetcher.mock.calls.length).toBe(2);
    const calls = fetcher.mock.calls as unknown as [string, unknown?][];
    const relevanceCall = calls[0];
    const timeCall = calls[1];
    expect(relevanceCall).toBeTruthy();
    expect(timeCall).toBeTruthy();
    const relevanceUrl = new URL(relevanceCall?.[0] || '');
    const timeUrl = new URL(timeCall?.[0] || '');
    expect(relevanceUrl.searchParams.get('sort')).toBe('sumup');
    expect(relevanceUrl.searchParams.get('order')).toBeNull();
    expect(timeUrl.searchParams.get('sort')).toBe('created');
    expect(timeUrl.searchParams.get('order')).toBe('0');
  });

  it('passes V2EX site filters through real SOV2EX parameters', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T10:00:00+08:00'));
    const fetcher = vi.fn(async () => jsonResponse({ hits: [] }));
    try {
      await searchTopics({
        source: 'v2ex',
        query: 'gpt',
        filter: {
          source: 'v2ex',
          sort: 'time',
          node: 'qna',
          username: 'neo',
          operator: 'and',
          timeRange: 'week'
        },
        fetcher
      });
    } finally {
      vi.useRealTimers();
    }

    const url = new URL((fetcher.mock.calls as unknown as [string][])[0]?.[0] || '');
    expect(url.searchParams.get('sort')).toBe('created');
    expect(url.searchParams.get('order')).toBe('0');
    expect(url.searchParams.get('node')).toBe('qna');
    expect(url.searchParams.get('username')).toBe('neo');
    expect(url.searchParams.get('operator')).toBe('and');
    expect(url.searchParams.get('gte')).toBe(String(Math.floor(new Date('2026-06-04T02:00:00.000Z').getTime() / 1000)));
  });

  it('keeps createdAt unknown on replied V2EX HTML rows while preserving 0-reply createdAt and user-topic order (#29)', async () => {
    const fetcher = routeFetcher([
      [
        { exact: 'https://www.v2ex.com/?tab=all' },
        html(`
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/1262664#reply55">Replied desktop row</a></span>
            <span class="topic_info">
              <a class="node" href="/go/qna">问与答</a> •
              <strong><a href="/member/alice">alice</a></strong> •
              <span title="2026-12-07 18:37:43 +08:00">Just Now</span> •
              最后回复来自 <strong><a href="/member/huage">huage</a></strong>
            </span>
            <td align="right"><a href="/t/1262664#reply55" class="count_livid">55</a></td>
          </div>
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/1262856#reply0">Zero-reply row</a></span>
            <span class="topic_info">
              <a class="node" href="/go/qna">问与答</a> •
              <strong><a href="/member/bob">bob</a></strong> •
              <span title="2026-12-07 18:34:27 +08:00">3 mins ago</span>
            </span>
          </div>
        `)
      ],
      [
        { exact: 'https://www.v2ex.com/member/danbai/topics' },
        html(`
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/1214608#reply177">Newer created topic</a></span>
            <span class="topic_info"><a class="node" href="/go/survey">调查</a> • <strong><a href="/member/danbai">danbai</a></strong> • <span title="2026-05-25 02:10:57 +08:00">10h ago</span> • 最后回复来自 <strong><a href="/member/x">x</a></strong></span>
            <a href="/t/1214608#reply177" class="count_livid">177</a>
          </div>
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/1212849#reply55">Older created but recently replied</a></span>
            <span class="topic_info"><a class="node" href="/go/programmer">程序员</a> • <strong><a href="/member/danbai">danbai</a></strong> • <span title="2026-05-25 12:28:22 +08:00">31 mins ago</span> • 最后回复来自 <strong><a href="/member/y">y</a></strong></span>
            <a href="/t/1212849#reply55" class="count_livid">55</a>
          </div>
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/1210000#reply0">Oldest zero-reply topic</a></span>
            <span class="topic_info"><a class="node" href="/go/qna">问与答</a> • <strong><a href="/member/danbai">danbai</a></strong> • <span title="2026-05-01 08:00:00 +08:00">34 days ago</span></span>
          </div>
        `)
      ]
    ]);

    const feed = await getFeed({ source: 'v2ex', feedFilter: 'all', limit: 30, fetcher });
    expect(feed.items[0]).toMatchObject({
      id: '1262664',
      createdAt: '',
      lastReplyAt: '2026-12-07T10:37:43.000Z',
      replyCount: 55
    });
    expect(feed.items[1]).toMatchObject({
      id: '1262856',
      createdAt: '2026-12-07T10:34:27.000Z',
      lastReplyAt: '2026-12-07T10:34:27.000Z',
      replyCount: 0
    });

    const userTopics = await getUserTopics({
      source: 'v2ex',
      profile: testForumUser('v2ex', 'danbai', 'danbai'),
      fetcher
    });
    // Must preserve V2EX origin creation order instead of letting last_touched or 0-reply createdAt reorder items
    expect(userTopics.topics.map((item) => item.id)).toEqual(['1214608', '1212849', '1210000']);
    expect(userTopics.topics[0]).toMatchObject({ createdAt: '', lastReplyAt: '2026-05-24T18:10:57.000Z' });
    expect(userTopics.topics[1]).toMatchObject({ createdAt: '', lastReplyAt: '2026-05-25T04:28:22.000Z' });
    expect(userTopics.topics[2]).toMatchObject({
      createdAt: '2026-05-01T00:00:00.000Z',
      lastReplyAt: '2026-05-01T00:00:00.000Z'
    });
  });

  it('parses trailing date in live V2EX .dock_area and avoids polluting category when node link is absent (#30, P3-VX-1)', async () => {
    const fetcher = routeFetcher([
      [
        { exact: 'https://www.v2ex.com/member/danbai/replies' },
        html(`
          <div class="dock_area">
            <table><tr><td class="flex-one-row">
              <span class="gray">回复了 qmjcxm 创建的主题 <span class="chevron">›</span> <a href="/t/1259869#reply20">真实回复标题</a></span>
              <span class="fade">11 月 26 日</span>
            </td></tr></table>
          </div>
          <div class="inner"><div class="reply_content">具体回复正文</div></div>
          <input type="button" value="下一页 ›" onclick="location.href = '/member/danbai/replies?p=2';" />
        `)
      ]
    ]);

    const result = await getUserReplies({
      source: 'v2ex',
      profile: testForumUser('v2ex', 'danbai', 'danbai'),
      fetcher
    });

    expect(result.replies?.[0]).toMatchObject({
      topicId: '1259869',
      topicTitle: '真实回复标题',
      displayTimeText: '11 月 26 日',
      excerpt: '具体回复正文'
    });
    expect(result.replies?.[0]?.createdAt).toBeUndefined();
    expect(result.replies?.[0]?.category).toBeUndefined();
    expect(result.hasMoreReplies).toBe(true);
    expect(result.nextRepliesCursor).toBe('2');
  });

  it('recognizes V2EX HTTP 404 Object Not Found for missing users and populates joinedAt from created (#31, P3-VX-3)', async () => {
    await expect(
      getUserDetails({
        source: 'v2ex',
        id: 'zzqwx99887766_nope',
        fetcher: async () =>
          Response.json(
            { status: 'error', message: 'Object Not Found', rate_limit: { used: 8, quota: 600 } },
            { status: 404 }
          )
      })
    ).rejects.toThrow('V2EX 用户不存在');

    const profile = await getUserDetails({
      source: 'v2ex',
      id: 'danbai',
      fetcher: async () =>
        jsonResponse({
          id: 12345,
          username: 'danbai',
          tagline: 'dev',
          created: 1700000000,
          pro: 1
        })
    });
    expect(profile).toMatchObject({
      id: 'danbai',
      username: 'danbai',
      joinedAt: new Date(1700000000 * 1000).toISOString(),
      levelLabel: 'Pro'
    });
  });

  it('keeps V2EX HTML and Atom replyCount undefined when absent instead of coercing to 0 (#32)', async () => {
    const htmlFeed = await getFeed({
      source: 'v2ex',
      feedFilter: 'hot',
      fetcher: async () =>
        html(`
          <div class="cell item"><a class="topic-link" href="/t/821">No count row</a></div>
          <div class="cell item"><a class="topic-link" href="/t/822#reply0">Explicit zero row</a></div>
        `)
    });
    expect(htmlFeed.items[0]?.replyCount).toBeUndefined();
    expect(htmlFeed.items[1]?.replyCount).toBe(0);

    const atomTopics = await getUserTopics({
      source: 'v2ex',
      profile: testForumUser('v2ex', 'neo', 'neo'),
      fetcher: async (url) => {
        if (url.endsWith('/member/neo/topics')) throw new Error('HTML down');
        return new Response(
          '<feed xmlns="http://www.w3.org/2005/Atom">' +
            '<entry><title>No hash</title><link href="https://www.v2ex.com/t/101"/></entry>' +
            '<entry><title>Zero hash</title><link href="https://www.v2ex.com/t/102#reply0"/></entry>' +
            '</feed>'
        );
      }
    });
    expect(atomTopics.topics.find((t) => t.id === '101')?.replyCount).toBeUndefined();
    expect(atomTopics.topics.find((t) => t.id === '102')?.replyCount).toBe(0);
  });

  it('delivers all remaining local /?tab=all items without advancing to /recent when hasRecentLink is false (#34)', async () => {
    const ids = Array.from({ length: 35 }, (_, index) => String(900 - index));
    const rows = ids
      .map((id) => `<div class="cell item"><a class="topic-link" href="/t/${id}#reply0">主题 ${id}</a></div>`)
      .join('');
    const fetcher = onlyHtmlPage(
      'https://www.v2ex.com/?tab=all',
      `<div id="Main"><div class="box">${rows}</div></div>`
    );

    const first = await getFeed({ source: 'v2ex', feedFilter: 'all', limit: 30, fetcher });
    expect(first.items.map((item) => item.id)).toEqual(ids.slice(0, 30));
    expect(first.hasMore).toBe(true);
    expect(first.nextPage).toBe(1);

    const tail = await getFeed({
      source: 'v2ex',
      feedFilter: 'all',
      limit: 30,
      fetcher,
      page: first.nextPage ?? undefined,
      cursor: first.nextCursor ?? undefined
    });
    expect(tail.items.map((item) => item.id)).toEqual(ids.slice(30));
    expect(tail.hasMore).toBe(false);
    expect(tail.nextPage).toBeNull();
    expect(tail.nextCursor).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Also verify aggregate 'all' feed drains the local buffer and never fetches /recent
    const aggFetcher = onlyHtmlPage(
      'https://www.v2ex.com/?tab=all',
      `<div id="Main"><div class="box">${rows}</div></div>`
    );
    const agg1 = await getFeed({ source: 'all', includedSources: ['v2ex'], limit: 30, fetcher: aggFetcher });
    expect(agg1.items).toHaveLength(30);
    expect(agg1.hasMore).toBe(true);
    const agg2 = await getFeed({
      source: 'all',
      includedSources: ['v2ex'],
      limit: 30,
      page: agg1.nextPage ?? 2,
      cursor: agg1.nextCursor ?? undefined,
      fetcher: aggFetcher
    });
    expect(agg2.items).toHaveLength(5);
    expect(agg2.hasMore).toBe(false);
    expect(aggFetcher).toHaveBeenCalledTimes(1);
  });

  it('does not skip rows across /go/<node> pages when page 1 has pinned rows (!=20) and does not slice >30 member topics (#35)', async () => {
    const page1Ids = Array.from({ length: 21 }, (_, i) => String(1000 - i));
    const page2Ids = Array.from({ length: 20 }, (_, i) => String(979 - i));
    const page3Ids = Array.from({ length: 5 }, (_, i) => String(959 - i));
    const makeRows = (ids: string[]) =>
      ids.map((id) => `<div class="cell"><a class="topic-link" href="/t/${id}#reply0">Node ${id}</a></div>`).join('');
    const nodeFetcher = routeFetcher([
      [{ exact: 'https://www.v2ex.com/go/create?p=1' }, html(`${makeRows(page1Ids)}<a href="/go/create?p=2">2</a>`)],
      [{ exact: 'https://www.v2ex.com/go/create?p=2' }, html(`${makeRows(page2Ids)}<a href="/go/create?p=3">3</a>`)],
      [{ exact: 'https://www.v2ex.com/go/create?p=3' }, html(makeRows(page3Ids))]
    ]);

    const first = await getFeed({ source: 'v2ex', category: 'create', limit: 30, fetcher: nodeFetcher });
    expect(first.items.map((item) => item.id)).toEqual([...page1Ids, ...page2Ids].slice(0, 30));
    expect(first.hasMore).toBe(true);
    const second = await getFeed({
      source: 'v2ex',
      category: 'create',
      limit: 30,
      page: first.nextPage ?? 2,
      cursor: first.nextCursor ?? undefined,
      fetcher: nodeFetcher
    });
    expect([...first.items, ...second.items].map((item) => item.id)).toEqual([...page1Ids, ...page2Ids, ...page3Ids]);
    expect(second.hasMore).toBe(false);

    const memberIds = Array.from({ length: 35 }, (_, i) => String(500 - i));
    const htmlTopics = await getUserTopics({
      source: 'v2ex',
      profile: testForumUser('v2ex', 'neo', 'neo'),
      fetcher: async () =>
        html(
          memberIds
            .map((id) => `<div class="cell item"><a class="topic-link" href="/t/${id}#reply0">T ${id}</a></div>`)
            .join('') + '<div class="ps_container"><a href="/member/neo/topics?p=2">2</a></div>'
        )
    });
    expect(htmlTopics.topics).toHaveLength(35);
    expect(htmlTopics.nextTopicsCursor).toBe('2');

    const atomTopics = await getUserTopics({
      source: 'v2ex',
      profile: testForumUser('v2ex', 'neo', 'neo'),
      fetcher: async (url) => {
        if (url.endsWith('/member/neo/topics')) throw new Error('HTML down');
        return new Response(
          '<feed xmlns="http://www.w3.org/2005/Atom">' +
            memberIds
              .map(
                (id, idx) =>
                  `<entry><title>Atom ${id}</title><link href="https://www.v2ex.com/t/${id}#reply0"/>` +
                  `<published>2026-05-${String(31 - Math.floor(idx / 2)).padStart(2, '0')}T0${idx % 2}:00:00Z</published></entry>`
              )
              .join('') +
            '</feed>'
        );
      }
    });
    expect(atomTopics.topics).toHaveLength(35);
  });

  it('handles V2EX mobile HTML pagination, timestamps, appends, and node metadata cleanly (P3-VX-1)', async () => {
    const mobileFetcher = routeFetcher([
      [
        { exact: 'https://www.v2ex.com/recent?p=1' },
        html(`
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/1262664#reply55">Mobile replied</a></span>
            <span class="small fade">Just Now • Lastly replied by <strong><a href="/member/huage">huage</a></strong></span>
            <a href="/t/1262664#reply55" class="count_livid">55</a>
          </div>
          <div class="cell item">
            <span class="item_title"><a class="topic-link" href="/t/1262856#reply0">Mobile zero</a></span>
            <span class="small fade">3 mins ago</span>
          </div>
          <input type="button" value="下一页 ›" onclick="location.href = '/recent?p=2';" />
        `)
      ],
      [
        { exact: 'https://www.v2ex.com/go/programmer?p=1' },
        html(`
          <div class="cell">
            <span class="item_title"><a class="topic-link" href="/t/1262900#reply0">Mobile node row</a></span>
            <span class="small fade"><strong>WooooW</strong> • 233 characters • 2964 views</span>
          </div>
          <input type="button" value="Next Page ›" onclick="location.href = '/go/programmer?p=2';" />
        `)
      ],
      [
        { exact: 'https://www.v2ex.com/api/topics/show.json?id=1262643' },
        jsonResponse([
          {
            id: 1262643,
            title: 'Mobile append topic',
            url: 'https://www.v2ex.com/t/1262643',
            created: 1796610506,
            replies: 1,
            member: { username: 'alice' },
            content_rendered: '<p>body</p>'
          }
        ])
      ],
      [
        { exact: 'https://www.v2ex.com/t/1262643' },
        html(`
          <script type="application/ld+json">{"commentCount":1}</script>
          <div class="subtle">
            <span class="fade">Supplement 1 · 1 小时 45 分钟前</span>
            <div class="topic_content"><div class="markdown_body"><p>mobile supplement</p></div></div>
          </div>
          <div id="r_18361983" class="cell" data-reply-id="18361983">
            <span class="no">1</span>
            <strong><a href="/member/bob">bob</a></strong>
            <span class="fade small">8h 2m ago</span>
            <div class="reply_content">mobile reply</div>
          </div>
        `)
      ]
    ]);

    const recent = await getFeed({ source: 'v2ex', feedFilter: 'latest', limit: 30, fetcher: mobileFetcher });
    expect(recent.hasMore).toBe(true);
    expect(recent.items[0]).toMatchObject({
      id: '1262664',
      displayTimeText: 'Just Now',
      createdAt: '',
      replyCount: 55
    });
    expect(recent.items[1]).toMatchObject({ id: '1262856', displayTimeText: '3 mins ago', replyCount: 0 });

    const nodeFeed = await getFeed({ source: 'v2ex', category: 'programmer', limit: 1, fetcher: mobileFetcher });
    expect(nodeFeed.hasMore).toBe(true);
    expect(nodeFeed.items[0]).toMatchObject({ id: '1262900', author: 'WooooW', createdAt: '', replyCount: 0 });
    expect(nodeFeed.items[0]?.displayTimeText).toBeUndefined();

    const topic = await getTopic({ source: 'v2ex', id: '1262643', fetcher: mobileFetcher });
    expectIncludes(topic.contentHtml, '补充 1 · 1 小时 45 分钟前', 'mobile supplement');
    expect(topic.replies[0]).toMatchObject({ commentId: 18361983, floor: 1, createdAt: '8h 2m ago' });
  });
});
