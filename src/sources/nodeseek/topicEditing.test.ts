import { describe, expect, it } from 'vitest';
import { createTopicEditTransport } from '../../../tests/helpers/topicEditingTransport';
import { draftFromTopicEdit } from '@/domain/forum/topicComposer';
import { editNodeSeekTopic, loadNodeSeekTopicEditContext } from './topicEditing';
import { loadNodeSeekTopicCreationContext } from './topicCreation';
import { encodeNodeSeekPayload } from '../../../tests/helpers/nodeSeekPayload';

const target = { userAgent: 'test', topicId: '123', identityKey: 'nodeseek:42' };

function loadPermissions(user: { rank: unknown; isAdmin?: number }, topic: { title: string; locked?: number }) {
  const config = encodeNodeSeekPayload({
    user: { id: '42', ...user },
    postData: {
      postId: 123,
      rank: 0,
      category: 'tech',
      comments: [{ floorIndex: 0, commentId: 789, markdown: 'Body', poster: { id: '42', isMe: true } }],
      ...topic
    }
  });
  return loadNodeSeekTopicEditContext({
    ...target,
    fetcher: async () => new Response(`<script>decode('${config}')</script>`)
  });
}

async function prepareEdit() {
  const transport = createTopicEditTransport('nodeseek');
  const options = { ...transport, ...target };
  const context = await loadNodeSeekTopicEditContext(options);
  const draft = draftFromTopicEdit(context);
  const save = (title: string) => editNodeSeekTopic({ ...options, draft: { ...draft, title } });
  return { transport, context, options, save };
}

describe('NodeSeek own opening edits', () => {
  it.each([null, '  ', false, [], [1]])('requires a real user rank in original edit permissions (%j)', async (rank) => {
    await expect(loadPermissions({ rank }, { title: 'Topic' })).rejects.toThrow();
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
    const { transport, context, save } = await prepareEdit();
    expect(context).toMatchObject({
      original: { body: transport.state.body },
      permissions: { categoryId: false },
      rules: { ranks: [0, 1, 2, 255] }
    });
    await expect(save('新的主帖标题')).resolves.toHaveProperty('status', 'saved');
    expect(JSON.parse(transport.writes()[0]!.body!)).toEqual({
      title: '新的主帖标题',
      content: context.original.body,
      postId: 123,
      mode: 'edit-discussion',
      rank: 0
    });
  });

  it('rejects another author and detects changed originals before dispatch', async () => {
    const { transport, options, save } = await prepareEdit();
    transport.state.body = '别处修改';
    expect(await save('本机修改')).toMatchObject({
      status: 'conflict',
      latest: { body: '别处修改' }
    });
    transport.state.owner = '84';
    await expect(loadNodeSeekTopicEditContext(options)).rejects.toThrow('本人');
    expect(transport.writes()).toHaveLength(0);
  });

  it.each([200, 408, 409, 500])('does not mistake ambiguous HTTP %s for a safe retry or success', async (status) => {
    const { transport, save } = await prepareEdit();
    transport.respond(() => Response.json({}, { status }));
    await expect(save('新标题')).resolves.toHaveProperty('status', 'unknown');
    expect(transport.writes()).toHaveLength(1);
  });

  it('tells the editor to verify the site and check the saved result after a dispatched challenge', async () => {
    const { transport, save } = await prepareEdit();
    transport.respond(() => new Response('verification', { status: 403, headers: { 'cf-mitigated': 'challenge' } }));
    const result = await save('新标题');
    expect(result).toMatchObject({ status: 'unknown', message: expect.stringMatching(/原站.*验证.*核对/) });
    expect(transport.writes()).toHaveLength(1);
  });

  it('rejects editing a locked NodeSeek topic for non-admins and permits admins (#23)', async () => {
    const read = (isAdmin: number) => loadPermissions({ rank: 2, isAdmin }, { title: 'Locked Topic', locked: 1 });
    await expect(read(0)).rejects.toThrow(/锁定/);
    await expect(read(1)).resolves.toMatchObject({ topicId: '123', original: { title: 'Locked Topic' } });
  });
});
