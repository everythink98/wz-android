import { expect, it } from 'vitest';
import { withHtmlDecodedInputBudget, withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { parseNodeSeekList, parseNodeSeekSearchTopics } from './feedParser';
import { parseNodeSeekPageDocument } from './protocol';

it.each([
  ['/post-99-4#35', '/post-12-1'],
  ['/space/12', '/post-12-1'],
  ['/post-12-4#35', '/post-12-4#35']
])('binds the embedded card to its topic even for %s (NAV-02)', (titleLink, expected) => {
  const [item] = parseNodeSeekList(
    { ...parseNodeSeekPageDocument(''), embedded: { posts: [{ postId: 12, title: 'Topic', titleLink }] } },
    'feed'
  ).items;
  expect(item).toMatchObject({ id: '12', url: 'https://www.nodeseek.com' + expected });
});

it('keeps legacy sibling rows in parent order and counts candidates before deduplication', () => {
  const page = parseNodeSeekPageDocument(`
    <aside><ul><li class="post-list-item"><a href="/post-9-1">excluded</a></li></ul></aside>
    <ul>
      <li><a href="/post-5-1">first</a></li>
      <li class="post-list-item"><a href="/post-2-1">second</a></li>
      <li class="topic-carousel-panel"><a href="/post-8-1">excluded</a></li>
      <li class="post-list-item"><a href="/post-5-1">duplicate</a></li>
    </ul>
    <ol><li class="post-list-item"><a href="/post-1-1">third</a></li><li>empty</li></ol>
  `);
  const { candidateCount, items } = parseNodeSeekSearchTopics(page);
  expect(candidateCount).toBe(5);
  expect(items.map((item) => item.title)).toEqual(['first', 'second', 'third']);
  expect(parseNodeSeekList(parseNodeSeekPageDocument('<ul></ul>'), 'feed').useRendered).toBe(false);
  expect(parseNodeSeekList(parseNodeSeekPageDocument('<ul class="post-list"></ul>'), 'feed')).toMatchObject({
    useRendered: true,
    items: []
  });
});

it('reads adjacent fallback links with bounded decoding and excludes only the current title from permissions', () => {
  const links = Array.from({ length: 128 }, (_, index) => {
    const title = index ? `Topic ${index} &amp; title` : '登录后可查看';
    return `<a href="/post-${index + 1}-1">${title}</a>`;
  });
  const page = parseNodeSeekPageDocument(
    '<section>'.repeat(96) +
      `<main>${links.join(' ')} 回复 7</main>` +
      '<aside><a href="/post-800-1">ignored</a></aside>' +
      '<section><a href="/post-900-1">other</a> 回复 2</section>' +
      '</section>'.repeat(96)
  );
  const { result } = withHtmlWorkBudget(
    32_000,
    () => withHtmlDecodedInputBudget(12_000, () => parseNodeSeekList(page, 'feed').items).result,
    page.root
  );
  expect(result).toHaveLength(129);
  expect(result[0].accessRequirement).toBeUndefined();
  expect(result[1]).toMatchObject({ title: 'Topic 1 & title', replyCount: 7, accessRequirement: { type: 'login' } });
  expect(result.at(-1)).toMatchObject({ id: '900', replyCount: 2, excerpt: 'other 回复 2' });
});
