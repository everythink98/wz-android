import { expect, it } from 'vitest';
import { parseHtml } from '@/domain/forum/html';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { withHtmlDecodedInputBudget, withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { parseYaohuoListDocument } from './feedParser';
import { parseYaohuoUserProfileDocument } from './userParser';

it('keeps the first matching view counter and rejects malformed long numbers', () => {
  const counts = ['回/12阅', 'x 85 阅', '72阅/阅 6', '阅0', '阅x ' + '9'.repeat(16_384)];
  const html = counts
    .map(
      (count, index) =>
        `<div class="listdata"><a href="/bbs-${index + 1}.html">topic</a><span class="post-count">${count}</span></div>`
    )
    .join('');
  const { items } = parseYaohuoListDocument(parseHtml(html), html, { preserveOrder: true });
  expect(items.map((item) => item.viewCount)).toEqual([12, 85, 6, 0, undefined]);
});

it('reuses compact row text while retaining per-link permissions and the full profile candidate count', () => {
  const links = Array.from({ length: 128 }, (_, index) => {
    const title = index ? `Topic ${index} &amp; title` : '登录后可查看';
    return `<a href="/bbs-${index + 1}.html">${title}</a>`;
  });
  const html = `<main class="list uinfo-topics"><li>${links.join(' ')} 2026-12-08 10:00</li></main>`;
  const root = parseHtml(html);
  const { result: list } = withHtmlDecodedInputBudget(16_000, () =>
    parseYaohuoListDocument(root, html, { limit: 128 })
  );
  const { result: profile } = withHtmlDecodedInputBudget(16_000, () =>
    parseYaohuoUserProfileDocument(root, { id: '42' })
  );

  expect(list.items).toHaveLength(128);
  expect(list.items[0].accessRequirement).toBeUndefined();
  expect(list.items[1].accessRequirement?.type).toBe('login');
  expect(profile.topics).toHaveLength(30);
  expect(profile.topics[0]).toMatchObject({ id: '1', createdAt: '2026-12-08T02:00:00.000Z' });
  expect(sourceDiagnosticSummary(profile)).toMatchObject({ candidateCount: 129, validCount: 31, droppedCount: 98 });
});

it.each([
  [
    'nested compact lists',
    '<div class="list">'.repeat(128) + '<a href="/bbs-10.html">visible</a>' + '</div>'.repeat(128),
    'visible',
    10_000
  ],
  [
    'adjacent flags',
    '<div class="listdata"><a href="/bbs-32.html">a' + '<span class="post-flag">附</span>'.repeat(512) + 'b</a></div>',
    'ab',
    100_000
  ]
] as const)('keeps the original DOM and bounds reads for %s', (_kind, html, title, budget) => {
  const root = parseHtml(html);
  const original = root.toString();
  const { result } = withHtmlWorkBudget(budget, () => parseYaohuoListDocument(root, html), root);
  expect(result.items.map((item) => item.title)).toEqual([title]);
  expect(root.toString()).toBe(original);
});
