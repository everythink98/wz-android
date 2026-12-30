import { jsonResponse } from '../../../tests/helpers/jsonResponse';
import { describe, expect, it, vi } from 'vitest';
import { MAX_COMPOSER_MARKDOWN_LENGTH } from '@/domain/forum/structuredComposer';
import type { Fetcher } from '@/platform/network/request';
import { fetchLinuxDoTemplates, normalizeLinuxDoTemplates, recordLinuxDoTemplateUse } from './templates';

describe('LinuxDo templates', () => {
  it('normalizes only bounded template records', () => {
    const template = { id: 7, title: '回复模板', content: '**正文**' };
    const title = '题'.repeat(500);
    const content = '文'.repeat(MAX_COMPOSER_MARKDOWN_LENGTH);
    expect(
      normalizeLinuxDoTemplates([
        template,
        { ...template, id: 'x' },
        { ...template, title: ' ' },
        { id: 9, content: '缺少标题' },
        { id: 10, title: '空模板' },
        { ...template, content: content + '文' },
        { id: 8, title: title + '题', content }
      ])
    ).toEqual([
      { ...template, id: '7' },
      { id: '10', title: '空模板', content: '' },
      { id: '8', title, content }
    ]);
    const rows = Array.from({ length: 1001 }, (_, i) => ({ ...template, id: i + 1 }));
    const result = normalizeLinuxDoTemplates(rows);
    expect(result).toHaveLength(1000);
    expect(result.at(-1)?.id).toBe('1000');
  });

  it('lists without CSRF and records use with the existing CSRF action client', async () => {
    const fetcher = vi.fn<Fetcher>(async (url) =>
      url.endsWith('/session/csrf')
        ? jsonResponse({ csrf: 'token' })
        : url.endsWith('/discourse_templates')
          ? jsonResponse([{ id: 7, title: '模板', content: '正文' }])
          : jsonResponse({ usage_count: 1 })
    );
    await expect(fetchLinuxDoTemplates({ fetcher, userAgent: 'ua' })).resolves.toEqual([
      { id: '7', title: '模板', content: '正文' }
    ]);
    await recordLinuxDoTemplateUse({ fetcher, id: '7', userAgent: 'ua' });

    const { calls } = fetcher.mock;
    expect(calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      ['https://linux.do/discourse_templates', 'GET'],
      ['https://linux.do/session/csrf', 'GET'],
      ['https://linux.do/discourse_templates/7/use', 'POST']
    ]);
    expect(calls[2]?.[1]?.headers).toMatchObject({ 'X-CSRF-Token': 'token' });
  });
});
