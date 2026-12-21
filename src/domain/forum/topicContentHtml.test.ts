import { describe, expect, it, vi } from 'vitest';
import {
  FORUM_REPLY_REFERENCE_TAG,
  markNodeSeekReplyReferenceNodes,
  markV2exReplyReferenceNodes,
  normalizeForumUserMentionNodes
} from './topicContentHtml';
import { compileForumContent } from './topicContentSplit';
import { parseForumContentHtml, parseHtml } from './html';
import type { Source } from './models';
import { HTMLElement } from 'node-html-parser';
import { withHtmlDecodedInputBudget } from '../../../tests/helpers/htmlWorkBudget';

function renderedOpeningHtml(html: string, source: Source = 'linuxdo') {
  return compileForumContent({ html, role: 'opening', source })
    .rows.flatMap((row) => ('html' in row ? [row.html] : []))
    .join('');
}

describe('Android topic content HTML', () => {
  it.each([
    ['<a href="/u/alice">@&amp;lt;x&amp;gt;</a>', '@&lt;x&gt;'],
    ['@<a href="/u/alice">&amp;#65;</a>', '@&#65;'],
    ['@<a href="/u/alice">@&amp;#65;</a>', '@&#65;']
  ])('preserves once-decoded mention text when replacing its DOM leaf: %s', (html, expected) => {
    const root = parseHtml(`<p>${html}</p>`);
    normalizeForumUserMentionNodes(root);
    expect(root.textContent).toBe(expected);
    expect(root.querySelector('.forum-user-mention')).not.toBeNull();
  });
  it.each(['/member?t=alice', '/post-2-1#3', 'https://example.com'])(
    'rejects nested %s links without decoding the same text for each ancestor',
    (href) => {
      const depth = 512;
      const html = `<a href="${href}">x`.repeat(depth) + 'last' + '</a>'.repeat(depth);
      const root = parseHtml(html);
      const getter = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'text')?.get!;
      let decoded = 0;
      const text = vi.spyOn(HTMLElement.prototype, 'text', 'get').mockImplementation(function (this: HTMLElement) {
        decoded += this.rawText.length;
        return getter.call(this);
      });
      try {
        withHtmlDecodedInputBudget(depth + 'last'.length, () => {
          normalizeForumUserMentionNodes(root);
          markNodeSeekReplyReferenceNodes(root, 'https://www.nodeseek.com');
        });
      } finally {
        text.mockRestore();
      }
      expect(root.toString()).toBe(html);
      expect(decoded).toBeLessThan(depth * 16);
    }
  );
  it('decodes only the label of an inline NodeSeek reference and skips unrelated links', () => {
    const body = '<p>正文 &amp; text</p>'.repeat(256);
    const external = parseHtml(body + '<p><a href="https://example.com/post-2-1#3">#3</a></p>');
    const ordinary = parseHtml(body + '<p><a href="/post-2-1">#3</a> <a href="/member">@alice</a></p>');
    const internal = parseHtml(body + '<p>see <a href="/post-2-1#3">#3</a></p>');
    const mark = (root: HTMLElement) =>
      withHtmlDecodedInputBudget(body.length * 2, () =>
        markNodeSeekReplyReferenceNodes(root, 'https://www.nodeseek.com')
      );
    expect(mark(external)).toEqual({ result: false, units: 0 });
    expect(mark(ordinary)).toEqual({ result: false, units: 0 });
    const { result, units } = mark(internal);
    expect(result).toBe(true);
    expect(internal.querySelector('.forum-floor-link')?.text).toBe('#3');
    expect(units).toBeLessThanOrEqual('#3'.length);
  });

  it('rechecks inline references in the rewritten tail of a leading reference', () => {
    const root = parseHtml(
      '<p><a href="/member?t=alice">@alice</a> <a href="/post-2-1#3">#3</a> see <a href="/post-2-1#4">#4</a></p>'
    );
    expect(markNodeSeekReplyReferenceNodes(root, 'https://www.nodeseek.com')).toBe(true);
    expect(root.querySelector(FORUM_REPLY_REFERENCE_TAG)?.getAttribute('data-floor')).toBe('#3');
    expect(root.querySelectorAll('.forum-floor-link').map((link) => link.text)).toEqual(['#4']);
  });

  it('replaces wide leading reply references without copying the siblings for each paragraph', () => {
    const count = 512;
    const root = parseHtml(
      '<section>' +
        '<p><a href="/member?t=alice">@alice</a> <a href="/post-2-1#3">#3</a> tail</p>'.repeat(count) +
        '</section>'
    );
    const nativeSlice = Array.prototype.slice;
    let copied = 0;
    const slice = vi.spyOn(Array.prototype, 'slice').mockImplementation(function (this: unknown[], start, end) {
      const result = Reflect.apply(nativeSlice, this, [start, end]);
      copied += result.length;
      return result;
    });
    try {
      markNodeSeekReplyReferenceNodes(root, 'https://www.nodeseek.com');
    } finally {
      slice.mockRestore();
    }
    expect(root.querySelectorAll(FORUM_REPLY_REFERENCE_TAG)).toHaveLength(count);
    expect(root.textContent).toBe('tail'.repeat(count));
    expect(copied).toBeLessThan(count * 32 + 10_000);
  });
  it('keeps untouched siblings around V2EX references and removes supplied reference attributes', () => {
    const root = parseHtml(
      '<p>before <em>inline</em> @alice #2 after <b>end</b></p><pre data-forum-reply-floor="8">@fake #8</pre>'
    );
    markV2exReplyReferenceNodes(root, '123');
    expect(root.querySelector('p')?.textContent).toBe('before inline @alice #2 after end');
    expect(root.querySelectorAll('[data-forum-reply-floor]').map((link) => link.textContent)).toEqual(['#2']);
    expect(root.querySelector('pre')?.textContent).toBe('@fake #8');
  });
  it.each(['123', undefined])('clears nested V2EX attributes even when links are disabled (%s)', (id) => {
    const root = parseForumContentHtml(
      '<blockquote><span DATA-FORUM-REPLY-AUTHOR="fake">@fake #8</span></blockquote>' +
        '<p><a href="/member/null">@null</a> &#35;4</p>'
    );
    markV2exReplyReferenceNodes(root, id);
    expect(root.querySelector('blockquote')?.innerHTML).toBe('<span>@fake #8</span>');
    expect(root.querySelector('[data-forum-reply-floor]')?.getAttribute('data-forum-reply-author')).toBe(
      id ? 'null' : undefined
    );
  });
  it('rebuilds a large explicit-reference parent once and preserves text order', () => {
    const text = Array.from({ length: 2_000 }, (_, index) => `@alice # ${index + 1} `).join('');
    const root = parseHtml(`<p>${text}</p>`);
    const paragraph = root.querySelector('p')!;
    const replaceChildren = vi.spyOn(paragraph, 'set_content');
    markV2exReplyReferenceNodes(root, '945124');
    expect(replaceChildren).toHaveBeenCalledTimes(1);
    expect(paragraph.textContent).toBe(text);
    expect(paragraph.querySelectorAll('[data-forum-reply-floor]')).toHaveLength(2_000);
    replaceChildren.mockRestore();
  });

  it('preserves adjacent and nested mention order in a large sibling list', () => {
    const root = parseHtml(
      '<p>' +
        '@<a href="/u/alice">alice</a> '.repeat(2_000) +
        '<span>@<a href="/u/bob">bob</a></span><a href="/u/carol"><b>@carol</b></a></p>'
    );
    normalizeForumUserMentionNodes(root);
    expect(root.querySelectorAll('.forum-user-mention')).toHaveLength(2_001);
    expect(root.querySelector('p')?.textContent).toBe('@alice '.repeat(2_000) + '@bob@carol');
    expect(root.querySelector('b')?.textContent).toBe('@carol');
  });
  it('normalizes text and existing HTML into renderable content', () => {
    expect(renderedOpeningHtml('<a data-href="/member/bob" href="/t/1">@article</a>')).not.toContain(
      'forum-user-mention'
    );
    expect(renderedOpeningHtml('plain < unsafe & text')).toBe('<p>plain &lt; unsafe &amp; text</p>');
    expect(renderedOpeningHtml('<h2>Title</h2><p>Body</p>')).toBe('<h2>Title</h2><p>Body</p>');
    expect(renderedOpeningHtml('see <a href="https://example.com">link</a>')).toBe(
      'see <a href="https://example.com">link</a>'
    );
  });

  it('marks V2EX member mentions without changing ordinary member links', () => {
    expect(renderedOpeningHtml('@<a href="/member/lijianan">lijianan</a> hi', 'v2ex')).toBe(
      '<a href="/member/lijianan" class="forum-user-mention">@lijianan</a> hi'
    );
    const pair = parseForumContentHtml('@<a href="/member/lijianan">lijianan</a> @<a href="/member/cc77">cc77</a>');
    normalizeForumUserMentionNodes(pair);
    expect(pair.toString()).toBe(
      '<a href="/member/lijianan" class="forum-user-mention">@lijianan</a> <a href="/member/cc77" class="forum-user-mention">@cc77</a>'
    );
    expect(renderedOpeningHtml('<a href="/member/lijianan">lijianan</a>', 'v2ex')).toBe(
      '<a href="/member/lijianan">lijianan</a>'
    );
  });

  it('marks Yaohuo user mentions with the app mention style', () => {
    expect(
      renderedOpeningHtml('问问@<a href="https://yaohuo.me/bbs/userinfo.aspx?touserid=30878">Max、爱芯i</a>', 'yaohuo')
    ).toBe(
      '问问<a href="https://yaohuo.me/bbs/userinfo.aspx?touserid=30878" class="forum-user-mention">@Max、爱芯i</a>'
    );
    expect(
      renderedOpeningHtml('问问<a href="https://yaohuo.me/bbs/userinfo.aspx?touserid=30878">@Max、爱芯i</a>', 'yaohuo')
    ).toBe(
      '问问<a href="https://yaohuo.me/bbs/userinfo.aspx?touserid=30878" class="forum-user-mention">@Max、爱芯i</a>'
    );
    expect(
      renderedOpeningHtml('<a href="https://yaohuo.me/bbs/userinfo.aspx?touserid=30878">Max、爱芯i</a>', 'yaohuo')
    ).toBe('<a href="https://yaohuo.me/bbs/userinfo.aspx?touserid=30878">Max、爱芯i</a>');
  });

  it('marks Linux.do user mentions with the app mention style', () => {
    expect(renderedOpeningHtml('<p><a class="mention" href="/u/alice">@alice</a> hello</p>')).toBe(
      '<p><a class="mention forum-user-mention" href="/u/alice">@alice</a> hello</p>'
    );
    expect(renderedOpeningHtml('<p><a href="https://linux.do/u/alice/summary">@alice</a> hello</p>')).toBe(
      '<p><a href="https://linux.do/u/alice/summary" class="forum-user-mention">@alice</a> hello</p>'
    );
    expect(renderedOpeningHtml('<p><a href="/u/alice">alice</a></p>')).toBe('<p><a href="/u/alice">alice</a></p>');
  });

  it('keeps mention recognition intact when another attribute contains a greater-than sign', () => {
    expect(renderedOpeningHtml('<p><a title="1 > 0" href="/u/alice">@alice</a> hello</p>')).toBe(
      '<p><a title="1 &gt; 0" href="/u/alice" class="forum-user-mention">@alice</a> hello</p>'
    );
  });

  it('extracts leading NodeSeek mention and floor links as a reply reference row', () => {
    const html = [
      '<p>',
      '<a href="https://www.nodeseek.com/member?t=%E7%94%B5%E5%8A%A8%E9%9D%A2%E5%8C%85">@电动面包</a>',
      ' ',
      '<a href="https://www.nodeseek.com/post-793572-1#4">#4</a>',
      ' 后续正文',
      '</p>'
    ].join('');
    const root = parseHtml(html);
    markNodeSeekReplyReferenceNodes(root);
    const marked = root.toString();

    expect(marked).toContain(`<${FORUM_REPLY_REFERENCE_TAG}`);
    expect(marked).toContain('data-mention="@电动面包"');
    expect(marked).toContain('data-floor="#4"');
    expect(marked).toContain('data-floor-href="https://www.nodeseek.com/post-793572-1#4"');
    expect(marked).toContain('<p>后续正文</p>');
  });

  it('marks inline NodeSeek reply references without changing paragraph layout', () => {
    const html = [
      '<p>正文里的 ',
      '<a href="https://www.nodeseek.com/member?t=%E7%94%B5%E5%8A%A8%E9%9D%A2%E5%8C%85">@电动面包</a>',
      ' ',
      '<a href="https://www.nodeseek.com/post-793572-1#4">#4</a>',
      '</p>'
    ].join('');
    const root = parseHtml(html);
    markNodeSeekReplyReferenceNodes(root);
    const marked = root.toString();

    expect(marked).toContain('class="forum-mention-link"');
    expect(marked).toContain('class="forum-floor-link"');
  });

  it('does not mark ordinary links as reply references', () => {
    const html = [
      '<p>',
      '<a href="https://example.com/member?t=%E7%94%B5%E5%8A%A8%E9%9D%A2%E5%8C%85">@电动面包</a>',
      ' ',
      '<a href="https://www.nodeseek.com/post-793572-1#4">帖子</a>',
      '</p>'
    ].join('');

    const root = parseHtml(html);
    expect(markNodeSeekReplyReferenceNodes(root)).toBe(false);
    expect(root.toString()).toBe(html);
  });
});
