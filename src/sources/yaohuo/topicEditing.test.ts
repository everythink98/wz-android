import { describe, expect, it } from 'vitest';
import { createTopicEditTransport } from '../../../tests/helpers/topicEditingTransport';
import { draftFromTopicEdit } from '@/domain/forum/topicComposer';
import { editYaohuoTopic, loadYaohuoTopicEditContext } from './topicEditing';

describe('Yaohuo own opening edits', () => {
  it('selects the target post editor when another form comes first', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const fetcher: typeof transport.fetcher = async (url, init) => {
      const response = await transport.fetcher(url, init);
      return new Response('<form action="/search" method="get"><input name="q"></form>' + (await response.text()));
    };
    expect(
      (await loadYaohuoTopicEditContext({ fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' }))
        .original.body
    ).toBe(transport.state.body);
  });

  it.each(['server failure', 'interrupted write', 'unrelated page', 'unrelated error text'])(
    'keeps a dispatched reward edit unknown after %s',
    async (variant) => {
      const transport = createTopicEditTransport('yaohuo');
      const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
      const draft = { ...draftFromTopicEdit(await loadYaohuoTopicEditContext(options)), additionalReward: '1000' };
      transport.respond(() => {
        if (variant === 'interrupted write') throw new Error('中断');
        if (variant === 'unrelated error text') return new Response('<main>昨日的失败记录</main>');
        if (variant === 'server failure') return new Response('<div class="tip">服务器错误</div>', { status: 502 });
        const response = new Response('<div class="tip">修改成功！</div>');
        Object.defineProperty(response, 'url', { value: 'https://www.yaohuo.me/bbs-456.html' });
        return response;
      });
      expect((await editYaohuoTopic({ ...options, draft })).status).toBe('unknown');
      expect(transport.writes()).toHaveLength(1);
    }
  );
  it.each(['literal', 'escaped'])('preserves %s textarea markup when only the title changes', async (encoding) => {
    const transport = createTopicEditTransport('yaohuo');
    const body = '  示例 <b>文字</b> &amp; 末尾\n';
    transport.state.body = body;
    const fetcher: typeof transport.fetcher = async (url, init) => {
      const response = await transport.fetcher(url, init);
      if (encoding !== 'literal' || init?.method === 'POST' || !url.includes('book_view_mod')) return response;
      return new Response((await response.text()).replaceAll('&lt;', '<'));
    };
    const options = { fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const draft = draftFromTopicEdit(await loadYaohuoTopicEditContext(options));
    const result = await editYaohuoTopic({ ...options, draft: { ...draft, title: '只修改标题' } });
    expect(result.status).toBe('saved');
    expect(new URLSearchParams(transport.writes()[0]!.body).get('book_content')).toBe(body);
  });

  it('decodes edit links and form actions exactly once', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const visits: URL[] = [];
    const fetcher: typeof transport.fetcher = async (url, init) => {
      visits.push(new URL(url));
      const response = await transport.fetcher(url, init);
      if (init?.method === 'POST') return response;
      return new Response(
        (await response.text())
          .replace('siteid=1000"', 'siteid=1000&amp;label=a&amp;amp;b"')
          .replace('action="/bbs/book_view_mod.aspx"', 'action="/bbs/book_view_mod.aspx?label=a&amp;amp;b"')
      );
    };
    const options = { fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const draft = draftFromTopicEdit(await loadYaohuoTopicEditContext(options));
    expect((await editYaohuoTopic({ ...options, draft: { ...draft, title: '只修改标题' } })).status).toBe('saved');
    const forms = visits.filter((url) => url.pathname.endsWith('book_view_mod.aspx'));
    expect(forms).toHaveLength(3);
    expect(forms.every((url) => url.searchParams.has('amp;b') && !url.searchParams.has('b'))).toBe(true);
  });

  it('decodes form text exactly once so a body-only edit leaves entity literals in the title intact', async () => {
    const transport = createTopicEditTransport('yaohuo');
    transport.state.title = '示例 &amp; &lt; &quot;';
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const context = await loadYaohuoTopicEditContext(options);
    expect(context.original.title).toBe(transport.state.title);
    expect(
      await editYaohuoTopic({ ...options, draft: { ...draftFromTopicEdit(context), body: '只修改正文' } })
    ).toHaveProperty('status', 'saved');
    expect(new URLSearchParams(transport.writes()[0]!.body).get('book_title')).toBe(transport.state.title);
  });

  it('preserves raw UBB and obtains a fresh token without persisting it in context', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const context = await loadYaohuoTopicEditContext(options);
    expect(context.original.body).toBe(transport.state.body);
    expect(JSON.stringify(context)).not.toContain('fixture-edit-token');
    const draft = { ...draftFromTopicEdit(context), title: '修改标题', additionalReward: '1000' };
    expect(await editYaohuoTopic({ ...options, draft })).toHaveProperty('status', 'saved');
    const fields = new URLSearchParams(transport.writes()[0]!.body);
    expect(fields.get('token')).toBe('fixture-edit-token-2');
    expect(fields.get('book_content')).toBe(context.original.body);
    expect(fields.get('additionalReward')).toBe('1000');
    expect(fields.get('id')).toBe('123');
  });

  it('checks ownership and conflicting raw content before saving', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const draft = draftFromTopicEdit(await loadYaohuoTopicEditContext(options));
    transport.state.title = '另一处更改';
    expect(await editYaohuoTopic({ ...options, draft: { ...draft, body: '本机更改' } })).toHaveProperty(
      'status',
      'conflict'
    );
    transport.state.owner = '84';
    await expect(loadYaohuoTopicEditContext(options)).rejects.toThrow('本人');
    expect(transport.writes()).toHaveLength(0);
  });

  it('recognizes explicit rejection and does not infer reward payment from matching content', async () => {
    const transport = createTopicEditTransport('yaohuo');
    const options = { ...transport, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
    const draft = draftFromTopicEdit(await loadYaohuoTopicEditContext(options));
    transport.respond(() => new Response('<div class="tip">余额不足</div>'));
    expect(await editYaohuoTopic({ ...options, draft: { ...draft, additionalReward: '1000' } })).toHaveProperty(
      'status',
      'rejected'
    );
    transport.respond(() => new Response('<html>跳转</html>'));
    expect(await editYaohuoTopic({ ...options, draft: { ...draft, additionalReward: '1000' } })).toHaveProperty(
      'status',
      'unknown'
    );
    expect(transport.writes()).toHaveLength(2);
  });

  it.each(['matching', 'crlf', 'changed', 'unavailable'] as const)(
    'uses one readback to resolve an ambiguous plain-edit receipt when the original is %s',
    async (readback) => {
      const transport = createTopicEditTransport('yaohuo');
      let posted = false;
      let reads = 0;
      const fetcher: typeof transport.fetcher = async (input, init) => {
        if (init?.method !== 'POST') {
          reads += 1;
          if (posted && readback === 'unavailable') throw new Error('readback unavailable');
        }
        return transport.fetcher(input, init);
      };
      const options = { fetcher, userAgent: 'test', topicId: '123', identityKey: 'yaohuo:42' };
      const draft = {
        ...draftFromTopicEdit(await loadYaohuoTopicEditContext(options)),
        body: '本机修改的完整原文\n[custom]保留[/custom]'
      };
      transport.respond((_path, body) => {
        posted = true;
        if (readback === 'matching' || readback === 'crlf') {
          const fields = new URLSearchParams(body);
          transport.state.title = fields.get('book_title')!;
          transport.state.body =
            readback === 'crlf' ? fields.get('book_content')!.replaceAll('\n', '\r\n') : fields.get('book_content')!;
        }
        return new Response('<html>正在跳转</html>');
      });

      const result = await editYaohuoTopic({ ...options, draft });

      const matches = readback === 'matching' || readback === 'crlf';
      expect(result.status).toBe(matches ? 'saved' : 'unknown');
      if (matches) expect(result.message).toBe('已回读确认修改');
      expect(transport.writes()).toHaveLength(1);
      // Each edit context reads the topic and its current form; failed readback stops at its first read.
      expect(reads).toBe(readback === 'unavailable' ? 5 : 6);
    }
  );
});
