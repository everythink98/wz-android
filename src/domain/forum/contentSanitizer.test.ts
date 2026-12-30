import { describe, expect, it } from 'vitest';
import { withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { parseHtml } from './html';
import { sanitizeContentHtml } from './contentSanitizer';
import { expectExcludes, expectIncludes } from '../../../tests/unit/checks';

describe('picture sources in forum posts', () => {
  it('strips forged sticker joins and filters inline image candidates', () => {
    const root = parseHtml(
      sanitizeContentHtml(
        '<forum-sticker-row data-forum-sticker-join="both"><forum-inline-image src="/a.png" srcset="file:///private 1x, /b.png 2x">a</forum-inline-image></forum-sticker-row>',
        'https://linux.do/'
      )
    );
    expect(root.querySelector('forum-sticker-row')?.getAttribute('data-forum-sticker-join')).toBeUndefined();
    expect(root.querySelector('forum-inline-image')?.getAttribute('srcset')).toBe('https://linux.do/b.png 2x');
  });

  it('round-trips the original title and href without turning parts of unusual attribute names into attributes', () => {
    const input = `<a data-note!title='annotation' TITLE='Visible "title"' HREF='/topic?x=1&amp;y=2'>link</a>`;
    const output = sanitizeContentHtml(input, 'https://example.org/');
    const link = parseHtml(output).querySelector('a')!;
    expect(link.attributes).toEqual({ title: 'Visible "title"', href: 'https://example.org/topic?x=1&y=2' });
    expect(sanitizeContentHtml(output, 'https://example.org/')).toBe(output);
  });
  it('uses one checked attribute value for repeated case variants', () => {
    const html = sanitizeContentHtml('<a HREF="/one" href="/two">text</a>', 'https://linux.do/');
    const link = parseHtml(html).querySelector('a')!;
    expect(Object.keys(link.rawAttributes).filter((name) => name.toLowerCase() === 'href')).toHaveLength(1);
    expect(link.getAttribute('href')).toBe('https://linux.do/one');
  });

  it('closes a mixed-case link with legal whitespace before its following paragraph', () => {
    const html = sanitizeContentHtml('<A href="/t/1">In</a ><p>Outside</p>', 'https://linux.do/');
    expect(parseHtml(html).querySelector('a')?.text).toBe('In');
    expect(parseHtml(html).querySelector('p')?.text).toBe('Outside');
  });
  it('resolves the first supported unconditional source for a linked cover without an img src', () => {
    const root = parseHtml(
      sanitizeContentHtml(
        '<a href="https://packet.example/open"><picture>' +
          '<source media="(min-width: 900px)" srcset="/wide.png">' +
          '<source type="video/mp4" srcset="/clip.mp4"><source srcset="file:///missing">' +
          '<source type="image/svg+xml" srcset="/covers/🧧.svg 1x, /covers/large.svg 2x">' +
          '<img width="300" height="400" alt="矿洞夺宝"></picture></a>',
        'https://linux.do/'
      )
    );
    const img = root.querySelector('a picture img');
    expect(img?.getAttribute('src')).toBe('https://linux.do/covers/%F0%9F%A7%A7.svg');
    expect(img?.getAttribute('srcset')).toBe(
      'https://linux.do/covers/%F0%9F%A7%A7.svg 1x, https://linux.do/covers/large.svg 2x'
    );
    expect(img?.getAttribute('alt')).toBe('矿洞夺宝');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://packet.example/open');
  });

  it('keeps the img fallback while selecting a descriptorless source at the default density', () => {
    const root = parseHtml(
      sanitizeContentHtml(
        '<picture><source srcset="/bad.png 0x, /cover.png"><img src="/fallback.jpg"></picture>',
        'https://linux.do/'
      )
    );
    expect(root.querySelector('img')?.getAttribute('src')).toBe('https://linux.do/fallback.jpg');
    expect(root.querySelector('img')?.getAttribute('srcset')).toBe('https://linux.do/cover.png 1x');
  });
});

describe('forum content sanitizer media referrer policy', () => {
  it('keeps repeated escapes and entity text cut by terminal spans visible', () => {
    const html = sanitizeContentHtml(
      '<div class="nsk-magic-tabs"><div class="nsk-magic-tab-title">Report</div>' +
        '<div class="nsk-magic-tab-body"><pre>&amp;lt;safe&amp;gt;\n&am<span>p;#32;</span></pre></div></div>',
      'https://www.nodeseek.com/post-1-1'
    );
    const root = parseHtml(html);
    expect(root.querySelector('.forum-terminal-code')?.text).toBe('&lt;safe&gt;\n&amp;#32;');
  });
  it.each(['hidden', 'noscript', 'iframe', 'metadata'] as const)(
    'cleans wide %s siblings without repeatedly copying the parent array',
    (kind) => {
      const count = 512;
      const fragment = {
        hidden: '<span hidden>hidden</span>',
        noscript: '<noscript>hidden</noscript>',
        iframe: '<iframe src="javascript:alert(1)"></iframe>',
        metadata: '<div class="meta">12×34 1 KB</div>'
      }[kind];
      const html = `<section>${fragment.repeat(count)}<p>keep</p></section>`;
      const { result } = withHtmlWorkBudget(count * 128, (register) =>
        sanitizeContentHtml(html, 'https://example.com', register)
      );
      expect(result).toBe('<section><p>keep</p></section>');
    }
  );

  it('groups only contiguous terminal sections in their existing parent', () => {
    const section = (title: string) => `<p>${title}</p><div class="forum-terminal-code">output</div>`;
    const root = parseHtml(
      sanitizeContentHtml(
        `<section>${section('💻 CPU')} \n ${section('🌐 Network')}<p>keep me</p>${section('🎬 Media')}${section('📍 Location')}</section>`,
        'https://www.nodeseek.com/post-1-1'
      )
    );
    expect(root.querySelectorAll('section > forum-terminal-report')).toHaveLength(2);
    expect(root.querySelectorAll('forum-terminal-tab')).toHaveLength(4);
    expect(root.querySelector('section > p')?.textContent).toBe('keep me');
  });

  it('normalizes large terminal reports without an argument-count ceiling', () => {
    const text = '\n'.repeat(20_000) + '  A\r\n    B\r\n\r\n  C' + '\n'.repeat(20_000);
    const wrap = (body: string) =>
      `<div class="nsk-magic-tabs"><div class="nsk-magic-tab-title">Report</div><div class="nsk-magic-tab-body"><pre>${body}</pre></div></div>`;
    expect(sanitizeContentHtml(wrap(text), 'https://www.nodeseek.com/post-1-1')).toContain(
      '<div class="forum-terminal-code">A<br>&nbsp;&nbsp;B<br><br>C</div>'
    );
    // Large enough to overflow a single variadic call even in the test worker.
    const count = 530_000;
    const large = sanitizeContentHtml(wrap('  x\n'.repeat(count)), 'https://www.nodeseek.com/post-1-1');
    expect(large.includes('<div class="forum-terminal-code">' + 'x<br>'.repeat(count - 1) + 'x</div>')).toBe(true);
  });

  it('preserves valid policies through every media tag conversion', () => {
    const html = sanitizeContentHtml(
      `
        <img id="plain" src="https://cdn.example/plain.png" referrerpolicy="no-referrer">
        <img id="invalid" src="https://cdn.example/invalid.png" referrerpolicy="not-a-policy">
        <img id="comma-list" src="https://cdn.example/comma.png" referrerpolicy="no-referrer,unsafe-url">
        <video src="https://cdn.example/video.mp4" poster="https://cdn.example/poster.jpg" referrerpolicy="same-origin"></video>
        <video class="sticker" referrerpolicy="origin">
          <source src="https://www.nodeseek.com/static/image/sticker/emoji/00.webm">
        </video>
        <aside class="onebox" data-onebox-src="https://example.com/card">
          <header><a href="https://example.com/card">Example</a></header>
          <h3><a href="https://example.com/card">Card title</a></h3>
          <img class="site-icon" src="https://cdn.example/icon.png" referrerpolicy="origin">
          <img class="thumbnail" src="https://cdn.example/card.png" referrerpolicy="no-referrer">
        </aside>
      `,
      'https://www.nodeseek.com/post-1-1'
    );
    const root = parseHtml(html);

    expect(root.querySelector('#plain')?.getAttribute('referrerpolicy')).toBe('no-referrer');
    for (const [id, file] of [
      ['invalid', 'invalid.png'],
      ['comma-list', 'comma.png']
    ]) {
      const image = root.querySelector('img#' + id);
      expect(image?.getAttribute('src')).toBe('https://cdn.example/' + file);
      expect(image?.getAttribute('referrerpolicy')).toBeUndefined();
    }
    expect(root.querySelector('forum-video')?.getAttribute('poster')).toBe('https://cdn.example/poster.jpg');
    expect(root.querySelector('forum-video')?.getAttribute('referrerpolicy')).toBe('same-origin');
    expect(root.querySelector('forum-video-sticker')?.getAttribute('referrerpolicy')).toBe('origin');
    expect(root.querySelector('forum-link-card')?.getAttribute('icon-referrerpolicy')).toBe('origin');
    expect(root.querySelector('forum-link-card')?.getAttribute('image-referrerpolicy')).toBe('no-referrer');
  });

  it('recognizes parameterized HLS MIME types without requiring a filename extension', () => {
    const html = sanitizeContentHtml(
      '<video><source src="/live" type=" Application/vnd.apple.mpegurl ; codecs=avc1 "></video>',
      'https://www.yaohuo.me/'
    );
    const video = parseHtml(html).querySelector('forum-video');

    expect(video?.getAttribute('src')).toBe('https://www.yaohuo.me/live');
    expect(video?.getAttribute('data-stream-type')).toBe('hls');
  });

  it('pairs the first trusted sticker source with its PNG and isolates nested video sources', () => {
    const sticker =
      '<video class="sticker">' +
      '<source src="https://unexpected.invalid/static/image/sticker/a.webm">' +
      '<source src="/static/image/sticker/ac/02.MOV?size=20&amp;mode=1#clip">' +
      '<source src="/static/image/sticker/ac/03.mp4"></video>';
    const root = parseHtml(
      sanitizeContentHtml(
        sticker +
          `<video>${sticker}<source src="/fallback.mp4"></video>` +
          '<video src="/main.mp4"><source src="/unused.mp4" type="application/x-mpegurl"></video>',
        'https://www.nodeseek.com/post-1-1'
      )
    );
    const first = root.querySelector('forum-video-sticker');
    expect(first?.getAttribute('src')).toBe(
      'https://www.nodeseek.com/static/image/sticker/ac/02.MOV?size=20&mode=1#clip'
    );
    expect(first?.getAttribute('data-fallback-src')).toBe('https://www.nodeseek.com/static/image/sticker/ac/02.png');
    expect(root.querySelectorAll('forum-video').map((node) => node.attributes)).toEqual([
      { src: 'https://www.nodeseek.com/fallback.mp4' },
      { src: 'https://www.nodeseek.com/main.mp4' }
    ]);
  });

  it('retains only safe authored fallback text and links when a video cannot play (TOPIC-02)', () => {
    const html = sanitizeContentHtml(
      '<video><source src="javascript:bad()"><script>secret()</script>备用说明 ' +
        '<a href="/view" onclick="bad()"><strong>原文</strong><script>hidden()</script></a>' +
        '<a href="javascript:bad()">文字</a><img src="/tracker"></video>' +
        '<video src="/play.mp4">播放备用文案</video><video></video>',
      'https://www.yaohuo.me/bbs-1571173.html'
    );
    const root = parseHtml(html);
    expect(root.text).toBe('备用说明 原文文字');
    expect(root.querySelectorAll('a[href]').map((link) => link.getAttribute('href'))).toEqual([
      'https://www.yaohuo.me/view'
    ]);
    expect(root.querySelectorAll('forum-video').map((node) => node.getAttribute('src'))).toEqual([
      'https://www.yaohuo.me/play.mp4'
    ]);
    expectExcludes(html, 'javascript:', 'onclick', 'bad()', 'secret()', 'tracker', '<source');
  });

  it('removes an unsafe video poster without removing the playable source', () => {
    const html = sanitizeContentHtml(
      '<video src="https://cdn.example/video.mp4" poster="javascript:alert(1)"></video>',
      'https://www.yaohuo.me/bbs-1571173.html?lpage=11'
    );
    const video = parseHtml(html).querySelector('forum-video');

    expect(video?.getAttribute('src')).toBe('https://cdn.example/video.mp4');
    expect(video?.getAttribute('poster')).toBeUndefined();
  });

  it('removes hidden placeholders before sanitizing their inline style', () => {
    const html = sanitizeContentHtml(
      [
        '<p>visible before</p>',
        '<div hidden>hidden attribute content</div>',
        '<div style="color: red; DISPLAY: none !important">hidden display content</div>',
        '<p style="color: blue">visible after</p>'
      ].join(''),
      'https://www.yaohuo.me/bbs-1540797.html'
    );

    expectIncludes(html, 'visible before', 'visible after');
    expectExcludes(html, 'hidden attribute content', 'hidden display content');
  });

  it('preserves only safe GFM table alignment values', () => {
    const html = sanitizeContentHtml(
      '<table><tr><th style="text-align: center; position: absolute">A</th><td style="text-align: justify; width: 999px">B</td></tr></table>',
      'https://www.nodeseek.com/post-1-1'
    );

    expect(html).toContain('<th style="text-align: center">A</th>');
    expectExcludes(html, 'position', 'justify', 'width');
  });

  it('preserves semantic siblings around a pre inside a magic-tab terminal container', () => {
    const html = sanitizeContentHtml(
      '<div class="nsk-magic-tabs"><div class="nsk-magic-tab-title">Report</div><div class="nsk-magic-tab-body"><div class="terminal-container"><pre>terminal output</pre><p>explanation</p><table><tbody><tr><td>value</td></tr></tbody></table></div></div></div>',
      'https://www.nodeseek.com/post-1-1'
    );

    expect(html).toContain('<forum-terminal-report>');
    expect(html).toContain('<div class="forum-terminal-code">terminal&nbsp;output</div>');
    expect(html).toContain('<p>explanation</p>');
    expect(html).toContain('<table><tbody><tr><td>value</td></tr></tbody></table>');
    expect(html).not.toContain('terminal-container');
  });
});
