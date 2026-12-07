import { describe, expect, it } from 'vitest';
import { createTopicEditTransport } from '../../../tests/helpers/topicEditingTransport';
import { draftFromTopicEdit } from '@/domain/forum/topicComposer';
import { editNodeSeekTopic, loadNodeSeekTopicEditContext } from './topicEditing';
import { loadNodeSeekTopicCreationContext } from './topicCreation';

describe('NodeSeek own opening edits', () => {
  it.each([null, '  ', false, [], [1]])('requires a real user rank in original edit permissions (%j)', async (rank) => {
    const config = Buffer.from(
      JSON.stringify({
        user: { id: '42', rank },
        postData: {
          postId: 123,
          title: 'Topic',
          rank: 0,
          category: 'tech',
          comments: [{ floorIndex: 0, commentId: 789, markdown: 'Body', poster: { id: '42', isMe: true } }]
        }
      })
    ).toString('base64');
    await expect(
      loadNodeSeekTopicEditContext({
        topicId: '123',
        identityKey: 'nodeseek:42',
        userAgent: 'test',
        fetcher: async () => new Response("<script>decode('" + config + "')</script>")
      })
    ).rejects.toThrow();
  });
  it.each([loadNodeSeekTopicCreationContext, loadNodeSeekTopicEditContext])(
    '%o keeps verification distinct from malformed permissions',
    async (load) => {
      const fetcher = async () =>
        new Response('verification', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
      await expect(
        load({ fetcher, userAgent: 'fixture', topicId: '123', identityKey: 'nodeseek:42' })
      ).rejects.toMatchObject({ source: 'nodeseek', reason: 'cloudflare' });
    }
  );

  it('loads original markdown and sends the discussion id and editable fields without category', async () => {
    const transport = createTopicEditTransport('nodeseek');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'nodeseek:42' };
    const context = await loadNodeSeekTopicEditContext(options);
    expect(context).toMatchObject({
      original: { body: transport.state.body },
      permissions: { categoryId: false },
      rules: { ranks: [0, 1, 2, 255] }
    });
    const draft = { ...draftFromTopicEdit(context), title: '新的主帖标题' };
    expect(await editNodeSeekTopic({ ...options, draft })).toHaveProperty('status', 'saved');
    expect(JSON.parse(transport.writes()[0]!.body!)).toEqual({
      title: draft.title,
      content: context.original.body,
      postId: 123,
      mode: 'edit-discussion',
      rank: 0
    });
  });

  it('rejects another author and detects changed originals before dispatch', async () => {
    const transport = createTopicEditTransport('nodeseek');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'nodeseek:42' };
    const context = await loadNodeSeekTopicEditContext(options);
    const draft = { ...draftFromTopicEdit(context), title: '本机修改' };
    transport.state.body = '别处修改';
    expect(await editNodeSeekTopic({ ...options, draft })).toMatchObject({
      status: 'conflict',
      latest: { body: '别处修改' }
    });
    transport.state.owner = '84';
    await expect(loadNodeSeekTopicEditContext(options)).rejects.toThrow('本人');
    expect(transport.writes()).toHaveLength(0);
  });

  it.each([200, 408, 409, 500])('does not mistake ambiguous HTTP %s for a safe retry or success', async (status) => {
    const transport = createTopicEditTransport('nodeseek');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'nodeseek:42' };
    const context = await loadNodeSeekTopicEditContext(options);
    transport.respond(() => Response.json({}, { status }));
    expect(
      await editNodeSeekTopic({ ...options, draft: { ...draftFromTopicEdit(context), title: '新标题' } })
    ).toHaveProperty('status', 'unknown');
    expect(transport.writes()).toHaveLength(1);
  });

  it('tells the editor to verify the site and check the saved result after a dispatched challenge', async () => {
    const transport = createTopicEditTransport('nodeseek');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'nodeseek:42' };
    const context = await loadNodeSeekTopicEditContext(options);
    transport.respond(() => new Response('verification', { status: 403, headers: { 'cf-mitigated': 'challenge' } }));
    const result = await editNodeSeekTopic({ ...options, draft: { ...draftFromTopicEdit(context), title: '新标题' } });
    expect(result).toMatchObject({ status: 'unknown', message: expect.stringMatching(/原站.*验证.*核对/) });
    expect(transport.writes()).toHaveLength(1);
  });

  it('rejects editing a locked NodeSeek topic for non-admins and permits admins (#23)', async () => {
    const makeHtml = (isAdmin: number) => {
      const config = Buffer.from(
        JSON.stringify({
          user: { id: '42', rank: 2, isAdmin },
          postData: {
            postId: 123,
            title: 'Locked Topic',
            rank: 0,
            locked: 1,
            category: 'tech',
            comments: [{ floorIndex: 0, commentId: 789, markdown: 'Body', poster: { id: '42', isMe: true } }]
          }
        })
      ).toString('base64');
      return `<script>decode('${config}')</script>`;
    };
    await expect(
      loadNodeSeekTopicEditContext({
        topicId: '123',
        identityKey: 'nodeseek:42',
        userAgent: 'test',
        fetcher: async () => new Response(makeHtml(0))
      })
    ).rejects.toThrow(/锁定/);

    await expect(
      loadNodeSeekTopicEditContext({
        topicId: '123',
        identityKey: 'nodeseek:42',
        userAgent: 'test',
        fetcher: async () => new Response(makeHtml(1))
      })
    ).resolves.toMatchObject({ topicId: '123', original: { title: 'Locked Topic' } });
  });
});
