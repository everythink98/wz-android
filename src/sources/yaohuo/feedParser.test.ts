import { expect, it } from 'vitest';
import { parseHtml } from '@/domain/forum/html';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { withHtmlDecodedInputBudget, withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { parseYaohuoListDocument, parseYaohuoSearchDocument } from './feedParser';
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

it('only applies a compact login notice outside topic titles to the indicated topic', () => {
  const html =
    '<main class="list"><li><a href="/bbs-1.html">登录后可查看</a><a href="/bbs-2.html">公开主题</a></li>' +
    '<li><a href="/bbs-3.html">受限主题</a><span>登录后可查看</span></li></main>';
  const { items } = parseYaohuoListDocument(parseHtml(html), html, { preserveOrder: true });
  expect(items.map(({ id, accessRequirement }) => [id, accessRequirement?.type])).toEqual([
    ['1', undefined],
    ['2', undefined],
    ['3', 'login']
  ]);
});

it('skips non-topic links before the actual list title', () => {
  const html =
    '<div class="listdata"><a href="/help.aspx?id=1">帮助</a><a href="/bbs/book_re.aspx?id=42">6</a><a href="/bbs-42.html">新主题</a></div>';
  const feed = parseYaohuoListDocument(parseHtml(html), html);
  expect(feed.items).toMatchObject([{ id: '42', title: '新主题', replyCount: 6 }]);
  expect(sourceDiagnosticSummary(feed)).toMatchObject({ candidateCount: 1, validCount: 1, droppedCount: 0 });
});

it('does not report a search hit containing an empty-state phrase as an empty page', () => {
  const html = '<main class="search-page"><div class="listdata"><a href="/bbs-42.html">没有找到入口</a></div></main>';
  const result = parseYaohuoSearchDocument(parseHtml(html), html);
  expect(result.items.map(({ id }) => id)).toEqual(['42']);
  expect(sourceDiagnosticSummary(result)).toMatchObject({ validCount: 1, isExpectedEmpty: false, isParseEmpty: false });
});

it('reuses compact row text while retaining the full profile candidate count', () => {
  const links = Array.from(
    { length: 128 },
    (_, index) => `<a href="/bbs-${index + 1}.html">Topic ${index} &amp; title</a>`
  );
  const html = `<main class="list uinfo-topics"><li>${links.join(' ')} 2026-12-08 10:00</li></main>`;
  const root = parseHtml(html);
  const { result: list } = withHtmlDecodedInputBudget(16_000, () =>
    parseYaohuoListDocument(root, html, { limit: 128 })
  );
  const { result: profile } = withHtmlDecodedInputBudget(16_000, () =>
    parseYaohuoUserProfileDocument(root, { id: '42' })
  );

  expect(list.items).toHaveLength(128);
  expect(list.items.filter((item) => item.accessRequirement)).toEqual([]);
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
