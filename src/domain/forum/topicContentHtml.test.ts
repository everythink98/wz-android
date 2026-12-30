import { describe, expect, it } from 'vitest';
import {
  FORUM_REPLY_REFERENCE_TAG,
  markNodeSeekReplyReferenceNodes,
  markV2exReplyReferenceNodes,
  normalizeForumUserMentionNodes
} from './topicContentHtml';
import { compiledForumContent } from '../../../tests/helpers/forumContent';
import { parseForumContentHtml, parseHtml } from './html';
import type { Source } from './models';
import type { HTMLElement } from 'node-html-parser';
import { withHtmlDecodedInputBudget, withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';

function renderedOpeningHtml(html: string, source: Source = 'linuxdo') {
  return compiledForumContent({ html, role: 'opening', source })
    .rows.flatMap((row) => ('html' in row ? [row.html] : []))
    .join('');
}

describe('Android topic content HTML', () => {
  it.each(['/member?t=alice', '/post-2-1#3', 'https://example.com'])(
    'rejects nested %s links without decoding the same text for each ancestor',
    (href) => {
      const depth = 512;
      const html = `<a href="${href}">x`.repeat(depth) + 'last' + '</a>'.repeat(depth);
      const root = parseHtml(html);
      withHtmlDecodedInputBudget(depth + 'last'.length, () => {
        normalizeForumUserMentionNodes(root);
        markNodeSeekReplyReferenceNodes(root, 'https://www.nodeseek.com');
      });
      expect(root.toString()).toBe(html);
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
    withHtmlWorkBudget(count * 256, () => markNodeSeekReplyReferenceNodes(root, 'https://www.nodeseek.com'), root);
    expect(root.querySelectorAll(FORUM_REPLY_REFERENCE_TAG)).toHaveLength(count);
    expect(root.textContent).toBe('tail'.repeat(count));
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
});
