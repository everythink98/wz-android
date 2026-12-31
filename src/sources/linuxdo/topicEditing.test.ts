import { describe, expect, it, vi } from 'vitest';
import { createTopicEditTransport } from '../../../tests/helpers/topicEditingTransport';
import { draftFromTopicEdit } from '@/domain/forum/topicComposer';
import { RequestTimeoutError, withRequestBeforeSend } from '@/platform/network/request';
import { rejectUnauthorizedResponse } from '@/sources/forumAuthorization';
import { editLinuxDoTopic, loadLinuxDoTopicEditContext } from './topicEditing';

const target = { userAgent: 'test', topicId: '123', identityKey: 'linuxdo:42' };

function readEditContext(transport: ReturnType<typeof createTopicEditTransport>, topicFields?: object) {
  if (!topicFields) return loadLinuxDoTopicEditContext({ ...transport, ...target });
  return loadLinuxDoTopicEditContext({
    ...target,
    fetcher: async (url, init) => {
      const response = await transport.fetcher(url, init);
      if (!url.endsWith('/t/123.json')) return response;
      return Response.json({ ...(await response.json()), ...topicFields });
    }
  });
}

async function prepareEdit(transport = createTopicEditTransport('linuxdo')) {
  const context = await readEditContext(transport);
  const checkpoint = vi.fn(async (_fields: Partial<typeof context.original>) => {});
  const save = (change: Partial<typeof context.original>, fetcher = transport.fetcher) =>
    editLinuxDoTopic({
      fetcher,
      userAgent: 'test',
      context,
      draft: { ...draftFromTopicEdit(context), ...change },
      checkpoint
    });
  return { transport, context, checkpoint, save };
}

describe('linux.do own opening edits', () => {
  it.each([
    { receipt: {}, status: 'rejected' },
    {
      receipt: { post: { id: 789, topic_id: 123, post_number: 1, raw: '已提交的正文' }, errors: ['保存失败'] },
      status: 'unknown'
    }
  ])(
    'treats HTTP 401 as $status after checking the authenticated edit receipt (WRITE-07)',
    async ({ receipt, status }) => {
      const { transport, save, checkpoint } = await prepareEdit();
      transport.respond(() => Response.json(receipt, { status: 401 }));
      const result = await save({ body: '已提交的正文' }, rejectUnauthorizedResponse('linuxdo', transport.fetcher));
      expect(result.status).toBe(status);
      expect(checkpoint).not.toHaveBeenCalled();
      expect(transport.writes()).toHaveLength(1);
    }
  );

  it.each([null, undefined, 0, [4]].map((category) => ({ category })))(
    'keeps an absent or invalid category %j empty in the edit baseline',
    async ({ category }) => {
      const context = await readEditContext(createTopicEditTransport('linuxdo'), { category_id: category });
      expect(context.original.categoryId).toBe('');
    }
  );
  it.each([false, true])('classifies transport rejection before the PUT with saved metadata = %s', async (metadata) => {
    const { transport, save } = await prepareEdit();
    const draft = { ...(metadata ? { title: '新标题' } : {}), body: '新正文' };
    const fetcher: typeof transport.fetcher = (url, init) => {
      if (url.endsWith('/posts/789.json') && init?.method === 'PUT') {
        let ready = true;
        return withRequestBeforeSend(
          (input, request) => {
            ready = false;
            return transport.fetcher(input, request);
          },
          () => {
            if (!ready) throw new Error('账号已切换');
          }
        )(url, init);
      }
      return transport.fetcher(url, init);
    };
    const result = await save(draft, fetcher);
    expect(transport.writes()).toHaveLength(metadata ? 1 : 0);
    expect(result).toMatchObject({ status: metadata ? 'partial' : 'rejected' });
  });

  it.each([{ categoryId: '5' }, { tags: [{ name: '旧格式' }, { id: 12, name: '技术' }] }])(
    'reports concurrent removal of a legacy tag before validation when changing %j',
    async (change) => {
      const transport = createTopicEditTransport('linuxdo');
      const options = { ...transport, ...target };
      const base = await loadLinuxDoTopicEditContext(options);
      const draft = {
        ...draftFromTopicEdit({ ...base, original: { ...base.original, tags: [{ name: '旧格式' }] } }),
        ...change
      };
      const result = await editLinuxDoTopic({ ...options, context: base, draft, checkpoint: async () => {} });
      expect(result).toMatchObject({ status: 'conflict', latest: { tags: base.original.tags } });
      expect(transport.writes()).toHaveLength(0);
    }
  );
  it('refuses a nonpositive opening id before reading the post', async () => {
    const transport = createTopicEditTransport('linuxdo');
    await expect(readEditContext(transport, { post_stream: { posts: [{ id: -1, post_number: 1 }] } })).rejects.toThrow(
      '未返回主帖身份'
    );
  });

  it.each([{ topic_id: [123] }, { topic_id: '123' }])(
    'checks the opening topic identity %j before editing',
    async ({ topic_id }) => {
      const transport = createTopicEditTransport('linuxdo');
      const context = loadLinuxDoTopicEditContext({
        ...target,
        fetcher: async (url, init) => {
          const response = await transport.fetcher(url, init);
          return url.endsWith('/posts/789.json') ? Response.json({ ...(await response.json()), topic_id }) : response;
        }
      });
      if (typeof topic_id === 'string') await expect(context).resolves.toHaveProperty('topicId', '123');
      else await expect(context).rejects.toThrow('原站未确认');
    }
  );

  it('matches the author username from the account identity, even when a different account has that numeric ID', async () => {
    const transport = createTopicEditTransport('linuxdo');
    const fetcher: typeof transport.fetcher = async (url, init) => {
      const response = await transport.fetcher(url, init);
      if (url.endsWith('/session/current.json')) {
        const next = Response.json({ current_user: { username: 'Author' } });
        Object.defineProperty(next, 'url', { value: url, configurable: true });
        return next;
      }
      return url.endsWith('/posts/789.json')
        ? Response.json({ ...(await response.json()), user_id: 42, username: 'Author' })
        : response;
    };
    const options = { fetcher, userAgent: 'test', topicId: '123' };
    await expect(loadLinuxDoTopicEditContext({ ...options, identityKey: 'linuxdo:author' })).resolves.toHaveProperty(
      'postId',
      789
    );
    await expect(loadLinuxDoTopicEditContext({ ...options, identityKey: 'linuxdo:42' })).rejects.toThrow('本人');
  });

  it('keeps existing string tags during a category edit while still refusing unknown tags', async () => {
    const transport = createTopicEditTransport('linuxdo');
    const options = { ...transport, ...target };
    const base = await loadLinuxDoTopicEditContext(options);
    const context = { ...base, original: { ...base.original, tags: [{ name: '已有' }] } };
    const draft = { ...draftFromTopicEdit(context), categoryId: '5' };
    const edit = (value: typeof draft) =>
      editLinuxDoTopic({ ...options, context, draft: value, checkpoint: async () => {} });
    expect(await edit({ ...draft, tags: [{ name: 'unknown' }] } as typeof draft)).toHaveProperty('status', 'rejected');
    expect(await edit(draft)).toHaveProperty('status', 'saved');
  });

  it.each(['stale', 'missing', 'other-topic', 'other-post', 'denied', 'challenge'] as const)(
    'does not checkpoint or continue the body edit when category readback is %s (WRITE-07)',
    async (failure) => {
      const { transport, context, checkpoint, save } = await prepareEdit();
      const draft = { categoryId: '5', body: '待核对的新正文' };
      if (failure === 'stale')
        transport.respond((path) =>
          path === '/t/-/123.json'
            ? Response.json({ basic_topic: { id: 123, title: context.original.title } })
            : undefined
        );
      const fetcher: typeof transport.fetcher = async (url, init) => {
        const response = await transport.fetcher(url, init);
        if (!url.endsWith('/t/123.json') || failure === 'stale') return response;
        if (failure === 'denied') return Response.json({ errors: ['无权查看'] }, { status: 403 });
        if (failure === 'challenge') return new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
        const topic = await response.json();
        if (failure === 'missing') delete topic.category_id;
        if (failure === 'other-topic') topic.id = 456;
        if (failure === 'other-post') topic.post_stream.posts[0].id = 987;
        return Response.json(topic);
      };
      const result = await save(draft, fetcher);
      expect(result.status).toBe('unknown');
      if (failure === 'challenge') expect(result).toMatchObject({ verificationRequired: true });
      expect(checkpoint).not.toHaveBeenCalled();
      expect(transport.writes().map(({ path }) => path)).toEqual(['/t/-/123.json']);
      expect(transport.requests.filter(({ path }) => path === '/t/123.json')).toHaveLength(2);
    }
  );

  it.each(['omitted', 'echoed', 'conflicting'] as const)(
    'reads the topic only when the submitted category is omitted from the edit receipt (%s, WRITE-07)',
    async (shape) => {
      const { transport, context, checkpoint, save } = await prepareEdit();
      const draft = { categoryId: '5' };
      if (shape !== 'omitted')
        transport.respond(() =>
          Response.json({
            basic_topic: { id: 123, title: context.original.title, category_id: shape === 'echoed' ? 5 : 4 }
          })
        );
      const result = await save(draft);
      expect(result.status).toBe(shape === 'conflicting' ? 'unknown' : 'saved');
      expect(transport.writes()).toHaveLength(1);
      expect(transport.requests.filter(({ path }) => path === '/t/123.json')).toHaveLength(shape === 'omitted' ? 2 : 1);
      if (shape === 'conflicting') expect(checkpoint).not.toHaveBeenCalled();
      else expect(checkpoint).toHaveBeenCalledWith({ categoryId: '5' });
    }
  );

  it('does not read back or advance an explicitly rejected move without a category echo (WRITE-07)', async () => {
    const { transport, context, checkpoint, save } = await prepareEdit();
    transport.respond(() => Response.json({ success: false, basic_topic: { id: 123, title: context.original.title } }));
    const result = await save({ categoryId: '5' });
    expect(result.status).toBe('rejected');
    expect(checkpoint).not.toHaveBeenCalled();
    expect(transport.requests.filter(({ path }) => path === '/t/123.json')).toHaveLength(1);
  });

  it('retains the checkpoint and marks a challenge on the body as needing verification', async () => {
    const { transport, save } = await prepareEdit();
    transport.respond((path) =>
      path === '/posts/789.json'
        ? new Response('', { status: 403, headers: { 'cf-mitigated': 'challenge' } })
        : undefined
    );
    const result = await save({ title: '新标题', body: '新正文' });
    expect(result).toMatchObject({ status: 'partial', confirmed: { title: '新标题' }, verificationRequired: true });
    expect(transport.writes()).toHaveLength(2);
  });

  it('holds the body PUT until the confirmed metadata checkpoint finishes', async () => {
    const { transport, checkpoint, save } = await prepareEdit();
    vi.useFakeTimers();
    const pending = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const draft = { title: '新标题', body: '新正文' };
    checkpoint.mockImplementationOnce(async () => {
      entered.resolve();
      await pending.promise;
    });
    const result = save(draft);
    try {
      await entered.promise;
      expect(transport.writes().map((row) => row.path)).toEqual(['/t/-/123.json']);
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.writes().map((row) => row.path)).toEqual(['/t/-/123.json']);
      pending.resolve();
      expect(await result).toMatchObject({ status: 'saved', confirmed: { title: draft.title, body: draft.body } });
      expect(transport.writes().map((row) => row.path)).toEqual(['/t/-/123.json', '/posts/789.json']);
    } finally {
      pending.resolve();
      await Promise.allSettled([result]);
      vi.useRealTimers();
    }
  });

  it('retains confirmed metadata as partial when the body is rejected before dispatch', async () => {
    const { transport, save } = await prepareEdit();
    const draft = { title: '新标题', body: '新正文' };
    const fetcher = vi.fn(transport.fetcher).mockImplementation(async (url, init) => {
      if (new URL(url).pathname === '/session/csrf' && transport.writes().length > 0)
        throw new Error('body preparation failed');
      return transport.fetcher(url, init);
    });
    const result = await save(draft, fetcher);
    expect(result).toMatchObject({ status: 'partial', confirmed: { title: draft.title } });
    expect(transport.writes().map((row) => row.path)).toEqual(['/t/-/123.json']);
  });

  it('retains both confirmed receipts as unknown when the body checkpoint cannot be persisted', async () => {
    const { transport, checkpoint, save } = await prepareEdit();
    const draft = { title: '新标题', body: '新正文' };
    checkpoint.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('body checkpoint failed'));
    const result = await save(draft);
    expect(result).toMatchObject({ status: 'unknown', confirmed: { title: draft.title, body: draft.body } });
    expect(transport.writes().map((row) => row.path)).toEqual(['/t/-/123.json', '/posts/789.json']);
  });

  it('does not expose private messages through the main-topic editing entry', async () => {
    const transport = createTopicEditTransport('linuxdo');
    await expect(readEditContext(transport, { archetype: 'private_message' })).rejects.toThrow('私信');
    expect(transport.writes()).toHaveLength(0);
  });

  it('stops stale tag-only edits before dispatch when the preflight sees external changes', async () => {
    const transport = createTopicEditTransport('linuxdo');
    transport.state.canEditTopic = false;
    const options = { ...transport, ...target };
    const baseline = await loadLinuxDoTopicEditContext(options);
    const draft = { ...draftFromTopicEdit(baseline), tags: [] };
    transport.state.tags = [{ id: 25, name: '外部修改' }];
    const context = await loadLinuxDoTopicEditContext(options);
    expect(await editLinuxDoTopic({ ...options, draft, context, checkpoint: async () => {} })).toMatchObject({
      status: 'conflict',
      latest: { tags: transport.state.tags }
    });
    expect(transport.writes()).toHaveLength(0);
  });

  it('uses the first post id, preserves exact raw text and separates topic and body permissions', async () => {
    const transport = createTopicEditTransport('linuxdo');
    transport.state.canEditBody = false;
    const context = await readEditContext(transport);
    expect(context).toMatchObject({
      postId: 789,
      original: { body: transport.state.body },
      permissions: { title: true, body: false, tags: true }
    });
    transport.state.owner = '84';
    await expect(readEditContext(transport)).rejects.toThrow('本人');
    expect(transport.writes()).toHaveLength(0);
  });

  it.each([
    { path: '/t/-/123.json', rejection: { success: false }, expected: 'rejected' },
    { path: '/t/-/123.json', rejection: { errors: ['主题未保存'] }, expected: 'rejected' },
    { path: '/posts/789.json', rejection: { success: false, errors: ['正文未保存'] }, expected: 'partial' },
    { path: '/posts/789.json', rejection: { error: '正文未保存' }, expected: 'partial' }
  ])(
    'does not checkpoint a rejected HTTP 200 edit at $path with $rejection (WRITE-07)',
    async ({ path, rejection, expected }) => {
      const { transport, context, checkpoint, save } = await prepareEdit();
      const draft = { title: '新的主帖标题', body: '新的正文' };
      const metadataSaved = expected === 'partial';
      const previous = metadataSaved
        ? { post: { id: 789, raw: context.original.body } }
        : { basic_topic: { id: 123, title: context.original.title } };
      transport.respond((url) => (url === path ? Response.json({ ...previous, ...rejection }) : undefined));
      const result = await save(draft);
      expect(result.status).toBe(expected);
      expect(result.confirmed).toEqual(metadataSaved ? { title: draft.title } : {});
      expect(checkpoint.mock.calls).toEqual(metadataSaved ? [[{ title: draft.title }]] : []);
      expect(transport.writes().map((row) => row.path)).toEqual(metadataSaved ? ['/t/-/123.json', path] : [path]);
      expect(transport.state.body).toBe(context.original.body);
    }
  );

  const titleChange = { title: '本机新标题' };
  const bodyChange = { body: '本机新正文' };
  const categoryChange = { categoryId: '5' };
  const opening = { id: 789, topic_id: 123, post_number: 1, raw: bodyChange.body };

  it.each([
    [200, titleChange, { errors: ['未返回保存结果'] }],
    [200, titleChange, { errors: ['错误'], basic_topic: { id: 456, title: '原有主帖标题' } }],
    [200, bodyChange, { error: '未返回保存结果' }],
    [200, bodyChange, { error: '错误', post: { id: 789, raw: '其他正文' } }],
    [200, titleChange, { basic_topic: { id: 123, title: '原有主帖标题' } }],
    [200, titleChange, { basic_topic: { id: 123, title: '不同标题' } }],
    [200, titleChange, { basic_topic: { id: 123 } }],
    [200, titleChange, { success: true, errors: ['失败'], basic_topic: { id: 123, ...titleChange } }],
    [200, titleChange, { errors: ['失败'], basic_topic: { id: 123, ...titleChange } }],
    [200, categoryChange, { basic_topic: { id: 123, category_id: 4 } }],
    [200, { tags: [] }, { id: 123, tags: [{ id: 12, name: '技术' }] }],
    [200, bodyChange, { post: { id: 789, raw: '其他正文' } }],
    [200, bodyChange, { success: false, post: { id: 789, raw: bodyChange.body } }],
    [200, bodyChange, { post: { ...opening, topic_id: 456 } }],
    [200, bodyChange, { post: { ...opening, post_number: 2 } }],
    [200, bodyChange, { success: 'OK', error: '失败', post: { id: 789, raw: bodyChange.body } }],
    [422, titleChange, { basic_topic: { id: 123, ...titleChange } }],
    [422, { ...titleChange, ...categoryChange }, { basic_topic: { id: 123, ...titleChange, category_id: 4 } }],
    [422, { ...titleChange, ...categoryChange }, { basic_topic: { id: 123, title: '旧标题', category_id: 5 } }],
    [422, { ...titleChange, tags: [] }, { id: 123, title: '旧标题', tags: [] }],
    [422, categoryChange, { basic_topic: { id: 123, category_id: 5 } }],
    [422, { tags: [] }, { id: 123, tags: [] }],
    [422, bodyChange, { post: { ...opening, id: '789' } }],
    [422, bodyChange, { post: { ...opening, post_number: '1' } }],
    [422, bodyChange, { post: opening }]
  ])('keeps an edit unconfirmed for HTTP %i, change %j, receipt %j (WRITE-07)', async (status, change, receipt) => {
    const { transport, checkpoint, save } = await prepareEdit();
    transport.respond(() => Response.json(status === 422 ? { ...receipt, errors: ['保存失败'] } : receipt, { status }));
    const result = await save(change);
    expect(result.status).toBe('unknown');
    expect(checkpoint).not.toHaveBeenCalled();
    expect(transport.writes()).toHaveLength(1);
  });

  it.each([
    ['LINUX  DO!!!', 'LINUX DO!'],
    ['LINUX  DO!!!', 'Linux do!'],
    ['linux  topic ???', 'Linux topic?']
  ])('accepts Discourse title prettification from %s to %s (WRITE-07)', async (title, canonical) => {
    const { transport, checkpoint, save } = await prepareEdit();
    transport.respond(() => Response.json({ basic_topic: { id: 123, title: canonical } }));
    const result = await save({ title });
    expect(result.status).toBe('saved');
    expect(checkpoint).toHaveBeenCalledWith({ title: canonical });
  });

  it.each([
    ['旧正文\n ', 'saved'],
    ['  旧正文', 'unknown'],
    ['旧正 文', 'unknown'],
    ['旧正文\ufeff', 'unknown']
  ])(
    'accepts an unchanged raw echo only for PostRevisor whitespace normalization (%j, WRITE-07)',
    async (body, status) => {
      const transport = createTopicEditTransport('linuxdo');
      transport.state.body = '旧正文';
      const { context, checkpoint, save } = await prepareEdit(transport);
      transport.respond(() => Response.json({ post: { id: 789, raw: context.original.body } }));
      const result = await save({ body });
      expect(result.status).toBe(status);
      expect(checkpoint).toHaveBeenCalledTimes(status === 'saved' ? 1 : 0);
    }
  );

  it('checkpoints the title and post as normalized by Discourse, including an unchanged trimmed title (WRITE-07)', async () => {
    const { transport, context, checkpoint, save } = await prepareEdit();
    const title = context.original.title;
    transport.respond((path) =>
      Response.json(
        path === '/t/-/123.json'
          ? { basic_topic: { id: 123, title } }
          : { post: { id: 789, post_number: 1, topic_id: 123, raw: '本机 新正文' } }
      )
    );
    const result = await save({ title: title + ' ', body: '本机\u00a0新正文 \n' });
    expect(result.status).toBe('saved');
    expect(checkpoint.mock.calls).toEqual([[{ title }], [{ title, body: '本机 新正文' }]]);
  });

  it('checkpoints metadata before body and retries only unfinished changes after a rejection', async () => {
    const { transport, context, checkpoint } = await prepareEdit();
    const draft = { ...draftFromTopicEdit(context), title: '新的主帖标题', body: '更新的主帖正文' };
    transport.respond((path) =>
      path === '/posts/789.json' ? Response.json({ errors: ['正文拒绝'] }, { status: 422 }) : undefined
    );
    checkpoint.mockImplementation(async () => {
      expect(transport.writes().filter((row) => row.path === '/posts/789.json')).toHaveLength(0);
    });
    const result = await editLinuxDoTopic({ ...transport, userAgent: 'test', context, draft, checkpoint });
    expect(result).toMatchObject({ status: 'partial', confirmed: { title: draft.title } });
    expect(checkpoint.mock.calls).toEqual([[{ title: draft.title }]]);
    expect(JSON.parse(transport.writes()[0]!.body!)).toEqual({
      title: draft.title,
      original_title: context.original.title
    });
    expect(JSON.parse(transport.writes()[1]!.body!)).toEqual({
      post: { raw: draft.body, original_text: context.original.body }
    });
    transport.respond(undefined);
    const retry = { ...draft, edit: { ...draft.edit!, original: { ...draft.edit!.original, ...result.confirmed } } };
    expect(
      await editLinuxDoTopic({ ...transport, userAgent: 'test', context, draft: retry, checkpoint: async () => {} })
    ).toHaveProperty('status', 'saved');
    expect(transport.writes().map((row) => row.path)).toEqual(['/t/-/123.json', '/posts/789.json', '/posts/789.json']);
  });

  it('sends only tags with tag-only permission and does not write unchanged body', async () => {
    const transport = createTopicEditTransport('linuxdo');
    transport.state.canEditTopic = false;
    transport.state.canEditBody = false;
    const { save, context } = await prepareEdit(transport);
    expect(await save({ tags: [] })).toHaveProperty('status', 'saved');
    expect(transport.writes()).toMatchObject([{ path: '/t/123/tags' }]);
    expect(JSON.parse(transport.writes()[0]!.body!)).toEqual({ tags: [], original_tags: context.original.tags });
  });

  it.each([409, 500])('keeps HTTP %s conflicts or unknown results without retrying', async (status) => {
    const { transport, save } = await prepareEdit();
    transport.respond(() => Response.json({ error_type: 'edit_conflict', errors: ['changed'] }, { status }));
    const result = await save({ body: '更改内容' });
    expect(result.status).toBe(status === 409 ? 'conflict' : 'unknown');
    expect(transport.writes()).toHaveLength(1);
  });

  it.each([false, true])(
    'recognizes the deployed body conflict receipt with confirmed metadata = %s',
    async (metadata) => {
      const { transport, context, checkpoint, save } = await prepareEdit();
      const draft = {
        ...(metadata ? { title: '新的主帖标题' } : {}),
        body: '本机正文'
      };
      const message = '此帖子已被其他用户编辑，请重新加载后再试。';
      transport.respond((path) =>
        path === '/posts/789.json' ? Response.json({ errors: [message] }, { status: 409 }) : undefined
      );
      const result = await save(draft);
      expect(result).toMatchObject({
        status: metadata ? 'partial' : 'conflict',
        message: expect.stringContaining(message),
        confirmed: metadata ? { title: draft.title } : {}
      });
      expect(transport.writes().map(({ path }) => path)).toEqual([
        ...(metadata ? ['/t/-/123.json'] : []),
        '/posts/789.json'
      ]);
      expect(checkpoint.mock.calls).toEqual(metadata ? [[{ title: draft.title }]] : []);
      expect(transport.state.body).toBe(context.original.body);
    }
  );

  it.each([
    ['title', { title: '新的主帖标题' }],
    ['tags', { tags: [] }]
  ])('classifies deployed TopicsController#update HTTP 409 conflict on %s as conflict (#7)', async (_field, change) => {
    const { transport, save } = await prepareEdit();
    const message = '此主题已被其他用户编辑，请重新加载后再试。';
    transport.respond((path) =>
      path === '/t/-/123.json' ? Response.json({ errors: [message] }, { status: 409 }) : undefined
    );
    const result = await save(change);
    expect(result).toMatchObject({ status: 'conflict', message: expect.stringContaining(message) });
    expect(transport.writes().map((request) => request.path)).toEqual(['/t/-/123.json']);
  });

  it.each([
    ['category-only metadata PUT', '/t/-/123.json', { categoryId: '5' }, { errors: ['未知冲突'] }],
    [
      'metadata PUT with unrelated error type',
      '/t/-/123.json',
      { title: '新的主帖标题' },
      { errors: ['未知冲突'], error_type: 'other' }
    ],
    ['metadata PUT with empty errors', '/t/-/123.json', { title: '新的主帖标题' }, { errors: [] }],
    ['metadata PUT with multiple errors', '/t/-/123.json', { title: '新的主帖标题' }, { errors: ['a', 'b'] }],
    [
      'body PUT with unrelated error type',
      '/posts/789.json',
      { body: '本机正文' },
      { errors: ['未知冲突'], error_type: 'other' }
    ],
    ['body PUT with malformed errors', '/posts/789.json', { body: '本机正文' }, { errors: [{ message: '未知冲突' }] }],
    ['body PUT with blank errors', '/posts/789.json', { body: '本机正文' }, { errors: [' '] }],
    ['body PUT with a timeout', '/posts/789.json', { body: '本机正文' }, null]
  ])('keeps an unverified result for %s unknown', async (_case, path, change, payload) => {
    const { transport, save } = await prepareEdit();
    transport.respond((requestPath) => {
      if (requestPath !== path) return undefined;
      if (!payload) throw new RequestTimeoutError();
      return Response.json(payload, { status: 409 });
    });
    expect(await save(change)).toMatchObject({ status: 'unknown' });
    expect(transport.writes().map((request) => request.path)).toEqual([path]);
  });

  it('keeps HTTP 409 on tag-only PUT /t/:id/tags fail-closed as unknown', async () => {
    const transport = createTopicEditTransport('linuxdo');
    transport.state.canEditTopic = false;
    transport.state.canEditBody = false;
    const { save } = await prepareEdit(transport);
    transport.respond((path) =>
      path === '/t/123/tags' ? Response.json({ errors: ['编辑冲突'] }, { status: 409 }) : undefined
    );
    expect(await save({ tags: [] })).toMatchObject({
      status: 'unknown'
    });
    expect(transport.writes().map((request) => request.path)).toEqual(['/t/123/tags']);
  });

  it.each(['csrf', 'body'] as const)(
    'does not label an empty HTTP 409 for %s as a confirmed edit conflict',
    async (stage) => {
      const { transport, save } = await prepareEdit();
      if (stage === 'body') transport.respond(() => new Response('', { status: 409 }));
      const result = await save({ body: '新正文' }, (url, init) =>
        stage === 'csrf' && new URL(url).pathname === '/session/csrf'
          ? Promise.resolve(new Response('', { status: 409 }))
          : transport.fetcher(url, init)
      );
      expect(result.status).toBe(stage === 'csrf' ? 'rejected' : 'unknown');
      expect(transport.writes()).toHaveLength(stage === 'csrf' ? 0 : 1);
    }
  );

  it('stops before body if the metadata receipt cannot be persisted', async () => {
    const { transport, checkpoint, save } = await prepareEdit();
    checkpoint.mockRejectedValueOnce(new Error('disk full'));
    const result = await save({ title: '新标题', body: '新正文' });
    expect(result.status).toBe('unknown');
    expect(transport.writes()).toHaveLength(1);
  });
});
