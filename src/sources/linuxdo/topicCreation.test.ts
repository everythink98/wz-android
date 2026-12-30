import { describe, expect, it, vi } from 'vitest';
vi.mock('expo-secure-store', async () => (await import('../../../tests/helpers/storageMocks')).emptySecureStore());
import { emptyTopicDraft, type CreateTopicInput } from '@/domain/forum/topicComposer';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
import { createLinuxDoTopic, loadLinuxDoTopicCreationContext, searchLinuxDoTopicTags } from './topicCreation';
import { settingsResponse, withResponseUrl } from '../../../tests/helpers/linuxDoComposerResponses';

it('routes an explicit current-session logout from topic rule discovery to account recheck', async () => {
  const fetcher = async (url: string) =>
    url.endsWith('/session/current.json') ? new Response('', { status: 404 }) : withResponseUrl(Response.json({}), url);
  await expect(loadLinuxDoTopicCreationContext({ fetcher, userAgent: 'test' })).rejects.toMatchObject({
    reason: 'account-recheck-required',
    accountEvidence: 'session-404'
  });
});

function input(): CreateTopicInput {
  return {
    draft: {
      ...emptyTopicDraft('linuxdo', 'one'),
      source: 'linuxdo',
      title: '一个新主题标题',
      categoryId: '4',
      tags: [{ id: 12, name: '技术' }, { name: '新标签' }],
      postVoting: true,
      appliedTemplate: ''
    },
    body: '最终正文'
  };
}

describe('linux.do topic creation', () => {
  it('reads valid bootstrap rules despite background Cloudflare scripts and preserves literal JSON entities', async () => {
    const settings = {
      authorized_extensions: 'png|pdf',
      min_topic_title_length: 6,
      max_topic_title_length: 255,
      min_first_post_length: 20,
      max_post_length: 64000,
      max_tags_per_topic: 8,
      max_image_size_kb: 4096,
      site_description: 'Preserve &quot; and &amp; within script JSON'
    };
    const fetcher = vi.fn(async (url: string) =>
      withResponseUrl(
        url.endsWith('/latest')
          ? new Response(
              `<html><title>LINUX DO</title><script id="data-preloaded" type="application/json">${JSON.stringify({ siteSettings: JSON.stringify(settings) })}</script><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></html>`,
              { headers: { 'Content-Type': 'text/html' } }
            )
          : Response.json(
              url.endsWith('/site.json')
                ? { categories: [{ id: 4, name: '技术', permission: 1 }] }
                : { current_user: { id: 1, trust_level: 2 } }
            ),
        url
      )
    );
    await expect(loadLinuxDoTopicCreationContext({ fetcher, userAgent: 'test' })).resolves.toMatchObject({
      titleMin: 6,
      titleMax: 255,
      bodyMin: 20,
      bodyMax: 64000,
      maxTags: 8,
      maxImageBytes: 4096 * 1024,
      allowedExtensions: ['png', 'pdf']
    });
  });

  it.each([200, 403])(
    'preserves the verification requirement when HTTP %s contains a real challenge without rules',
    async (status) => {
      const fetcher = vi.fn(async (url: string) =>
        url.endsWith('/latest')
          ? new Response('<html><title>Just a moment...</title><form id="challenge-form"></form></html>', {
              status,
              headers: { 'Content-Type': 'text/html' }
            })
          : Response.json(url.endsWith('/site.json') ? { categories: [] } : { current_user: { id: 1 } })
      );
      await expect(loadLinuxDoTopicCreationContext({ fetcher, userAgent: 'test' })).rejects.toMatchObject({
        source: 'linuxdo',
        verificationRequired: true,
        status
      });
    }
  );

  it.each([200, 503])(
    'rejects explicit challenges or failed HTTP %s responses even with readable rules',
    async (status) => {
      const fetcher = vi.fn(async (url: string) =>
        url.endsWith('/latest')
          ? new Response(
              `<script id="data-preloaded" type="application/json">${JSON.stringify({ siteSettings: JSON.stringify({ authorized_extensions: 'png', min_topic_title_length: 6 }) })}</script>`,
              {
                status,
                headers: { 'Content-Type': 'text/html', ...(status === 200 ? { 'cf-mitigated': 'challenge' } : {}) }
              }
            )
          : Response.json(
              url.endsWith('/site.json') ? { categories: [{ id: 4, name: '技术' }] } : { current_user: { id: 1 } }
            )
      );
      const result = loadLinuxDoTopicCreationContext({ fetcher, userAgent: 'test' });
      if (status === 200) await expect(result).rejects.toMatchObject({ verificationRequired: true, status });
      else await expect(result).rejects.toThrow('HTTP 503');
    }
  );

  it.each([
    [{ trust_level: true }, 0, false],
    [{ trust_level: [1] }, 0, false],
    [{ trust_level: 0 }, true, false],
    [{ trust_level: 0 }, 0, false],
    [{ trust_level: '1' }, 0, true],
    [{ trust_level: 0 }, 1, true],
    [{ staff: true }, 0, true]
  ] as const)(
    'checks attachment access for %j with new-user quota %j',
    async (user, newuser_max_attachments, expected) => {
      const fetcher = async (url: string) => {
        if (url.endsWith('/latest'))
          return settingsResponse({ authorized_extensions: 'pdf', newuser_max_attachments }, url);
        return withResponseUrl(
          Response.json(
            url.endsWith('/site.json')
              ? { categories: [{ id: 4, name: '技术' }] }
              : { current_user: { id: 1, ...user } }
          ),
          url
        );
      };
      const context = await loadLinuxDoTopicCreationContext({ fetcher, userAgent: 'test' });
      expect(context).toMatchObject({ source: 'linuxdo', canUploadAttachments: expected });
    }
  );

  it('loads category permissions, templates, poll settings and attachment rules from authenticated bootstrap', async () => {
    const settings = {
      min_topic_title_length: 8,
      max_topic_title_length: 200,
      min_first_post_length: 30,
      max_post_length: 1000,
      max_tags_per_topic: 4,
      max_tag_length: 15,
      max_image_size_kb: 1024,
      max_attachment_size_kb: 2048,
      authorized_extensions: 'png|zip',
      poll_enabled: true,
      poll_maximum_options: 20,
      poll_minimum_trust_level_to_create: 1,
      poll_default_public: true,
      post_voting_enabled: true
    };
    const preload = JSON.stringify({ siteSettings: JSON.stringify(settings) })
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;');
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/latest')) return withResponseUrl(new Response(`<div data-preloaded="${preload}"></div>`), url);
      return withResponseUrl(
        new Response(
          JSON.stringify(
            url.endsWith('/site.json')
              ? {
                  can_create_tag: true,
                  categories: [
                    { id: 4, name: '技术', permission: 1, topic_template: '模板', minimum_required_tags: 1 },
                    { id: 49, name: '公告', permission: null },
                    { id: 50, name: '仅回帖', permission: 2 },
                    { id: 51, name: '只读', permission: 3 },
                    { id: 52, name: '省略权限' }
                  ],
                  groups: [
                    { id: 1, name: 'everyone' },
                    { id: 2, name: 'trust_level_1' }
                  ]
                }
              : { current_user: { id: 1, trust_level: 2, can_create_topic: true, can_create_poll: true } }
          )
        ),
        url
      );
    });
    expect(await loadLinuxDoTopicCreationContext({ fetcher, userAgent: 'test' })).toMatchObject({
      titleMin: 8,
      titleMax: 200,
      bodyMin: 30,
      maxImageBytes: 1024 * 1024,
      maxAttachmentBytes: 2048 * 1024,
      canCreateTag: true,
      canCreateTopic: true,
      postVotingEnabled: true,
      categories: [
        { id: '4', template: '模板', canCreate: true },
        { id: '49', canCreate: false },
        { id: '50', canCreate: false },
        { id: '51', canCreate: false },
        { id: '52', canCreate: false }
      ],
      pollCapabilities: { maxOptions: 20, canCreate: true, defaultPublic: true, groups: [{ name: 'trust_level_1' }] }
    });
  });

  it('uses selected tag IDs and retains the disabled label as evidence against creation', async () => {
    const fetcher = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            results: [
              { id: 10, name: '允许' },
              { id: 11, name: '不可选', disabled: true, title: '此版块不可用' }
            ],
            required_tag_group: { name: '领域', min_count: 2 }
          })
        )
    );
    const result = await searchLinuxDoTopicTags({
      categoryId: '4',
      query: '',
      selectedTags: [{ id: 3, name: '已有' }, { name: '新标签' }],
      fetcher,
      userAgent: 'test'
    });
    expect(result).toEqual({
      tags: [
        { id: 10, name: '允许' },
        { id: 11, name: '不可选', disabled: true, disabledReason: '此版块不可用' }
      ],
      requiredGroup: { name: '领域', minCount: 2 }
    });
    const url = new URL(fetcher.mock.calls[0]![0]);
    expect(url.searchParams.getAll('selected_tag_ids[]')).toEqual(['3']);
    expect(url.searchParams.has('selected_tags[]')).toBe(false);
    expect(url.searchParams.get('filterForInput')).toBe('true');
  });

  it('gets a fresh CSRF token and sends the current JSON topic and object-tag protocol', async () => {
    const fetcher = vi.fn(
      async (url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify(
            url.endsWith('/session/csrf')
              ? { csrf: 'fresh' }
              : { post: { id: 101, topic_id: 12, post_number: 1, username: 'alice', name: '山月' } }
          )
        )
    );
    expect(await createLinuxDoTopic({ input: input(), fetcher, userAgent: 'test' })).toMatchObject({
      status: 'posted',
      topic: { id: '12', author: '山月', authorId: 'alice', createdAt: '' }
    });
    const [url, init] = fetcher.mock.calls[1]!;
    expect(url).toBe('https://linux.do/posts');
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('fresh');
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      nested_post: true,
      category: 4,
      tags: [{ id: 12, name: '技术' }, { name: '新标签' }],
      create_as_post_voting: true
    });
    expect(body).not.toHaveProperty('only_post_voting_in_this_category');
  });

  it.each([
    [200, { action: 'enqueued', success: true }, 'enqueued'],
    [200, { action: 'enqueued' }, 'unknown'],
    [200, { action: 'enqueued', success: true, errors: ['发布失败'] }, 'unknown'],
    [200, { action: 'enqueued', success: false }, 'rejected'],
    [200, null, 'unknown'],
    [200, { success: true }, 'unknown'],
    [200, { post: { id: 2, topic_id: 3, post_number: 2 } }, 'unknown'],
    [200, { post: { id: true, topic_id: 3, post_number: 1 } }, 'unknown'],
    [200, { post: { id: 2, topic_id: [3], post_number: 1 } }, 'unknown'],
    [200, { errors: ['标题不合规'] }, 'unknown'],
    [200, { error: 'upstream timeout' }, 'unknown'],
    [200, { errors: ['upstream timeout'] }, 'unknown'],
    [200, { success: false, errors: ['标题不合规'] }, 'rejected'],
    [200, { success: true, error: 'upstream timeout', post: { id: 2, topic_id: 3, post_number: 1 } }, 'unknown'],
    [200, { errors: ['标题不合规'], post: { id: 2, topic_id: 3, post_number: 1 } }, 'unknown'],
    [408, {}, 'unknown'],
    [408, { errors: ['标题不合规'] }, 'unknown'],
    [408, { success: false, errors: ['标题不合规'] }, 'rejected'],
    [409, {}, 'unknown'],
    [409, { errors: ['标题不合规'] }, 'unknown'],
    [409, { success: false, errors: ['标题不合规'] }, 'rejected'],
    [499, {}, 'unknown'],
    [499, { errors: [' '] }, 'unknown'],
    [499, { error: 'upstream timeout' }, 'unknown'],
    [499, { errors: ['upstream timeout'] }, 'unknown'],
    [499, { success: true, errors: ['upstream timeout'] }, 'unknown'],
    [499, { success: false }, 'rejected'],
    [499, { success: false, post: { id: 2, topic_id: 3, post_number: 1 } }, 'unknown'],
    [422, { errors: ['标题不合规'] }, 'rejected'],
    [422, { errors: ['标题不合规'], post: { id: 2, topic_id: 3, post_number: 1 } }, 'unknown'],
    [422, { action: 'enqueued', success: true }, 'unknown']
  ])('classifies HTTP %s publication response %j as %s without retrying', async (status, payload, expected) => {
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith('/session/csrf') ? Response.json({ csrf: 'fresh' }) : Response.json(payload, { status })
    );
    expect(await createLinuxDoTopic({ input: input(), fetcher, userAgent: 'test' })).toHaveProperty('status', expected);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not unlock resubmission after an empty HTTP 499 from publication (WRITE-07)', async () => {
    const fetcher = vi.fn(async (url: string) =>
      url.endsWith('/session/csrf') ? Response.json({ csrf: 'fresh' }) : new Response('', { status: 499 })
    );
    await expect(createLinuxDoTopic({ input: input(), fetcher, userAgent: 'test' })).resolves.toMatchObject({
      status: 'unknown'
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['csrf', 200, 'rejected', 1],
    ['post', 403, 'rejected', 2],
    ['post', 200, 'unknown', 2]
  ] as const)(
    'preserves the verification signal for %s HTTP %i without replaying the write',
    async (phase, status, expected, requests) => {
      const fetcher = vi.fn(async (url: string) =>
        phase === 'post' && url.endsWith('/session/csrf')
          ? Response.json({ csrf: 'fixture' })
          : new Response('', { status, headers: { 'cf-mitigated': 'challenge' } })
      );
      expect(await createLinuxDoTopic({ input: input(), fetcher, userAgent: 'test' })).toMatchObject({
        status: expected,
        verificationRequired: true
      });
      expect(fetcher).toHaveBeenCalledTimes(requests);
    }
  );

  it('reports a recoverable preflight error when the CSRF response is malformed before publication', async () => {
    const fetcher = vi.fn(async () => new Response('ordinary incomplete response'));
    expect(await createLinuxDoTopic({ input: input(), fetcher, userAgent: 'test' })).toMatchObject({
      status: 'rejected'
    });
    expect(fetcher.mock.calls).toHaveLength(1);
  });

  it('propagates a transport failure without retrying', async () => {
    const failure = new Error('timeout');
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith('/session/csrf')) return new Response('{"csrf":"fresh"}');
      throw failure;
    });
    await expect(createLinuxDoTopic({ input: input(), fetcher, userAgent: 'test' })).rejects.toBe(failure);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('cancels an in-flight topic POST without retrying', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      if (url.endsWith('/session/csrf')) return Response.json({ csrf: 'fresh' });
      if (init?.method === 'POST') controller.abort();
      return Response.json({});
    });
    await expect(
      createLinuxDoTopic({ input: input(), fetcher, userAgent: 'test', signal: controller.signal })
    ).rejects.toBeInstanceOf(RequestCanceledError);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
  });
});
