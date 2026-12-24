import { describe, expect, it, vi } from 'vitest';
import { withHtmlDecodedInputBudget } from '../../../tests/helpers/htmlWorkBudget';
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
  it('decodes only caption candidates and respects word boundaries across nested metadata', () => {
    const prose = `<article>${'ordinary text &amp; other text '.repeat(2000)}</article>`;
    const caption = '<div>图<span>片</span>60&#48;<br>×400 1.5 MB</div>';
    const size = '<div class="meta"> 1 <em>KB</em></div>';
    const metadata = `<div class="meta">12×34${size}</div>`;
    const ordinary = `<div class="meta">12×34${size}x</div>`;
    const html = `${prose}<figure><img src="/proof.png">${caption}</figure>${metadata}${ordinary}`;

    const { result } = withHtmlDecodedInputBudget(128, () => sanitizeContentHtml(html, 'https://example.org/'));

    expect(result).toBe(`${prose}<figure><img src="https://example.org/proof.png"></figure>${ordinary}`);
  });

  it('round-trips the original title and href without turning parts of unusual attribute names into attributes', () => {
    const input = `<a data-note!title='annotation' TITLE='Visible "title"' HREF='/topic?x=1&amp;y=2'>link</a>`;
    const output = sanitizeContentHtml(input, 'https://example.org/');
    const link = parseHtml(output).querySelector('a')!;
    expect(link.attributes).toEqual({ title: 'Visible "title"', href: 'https://example.org/topic?x=1&y=2' });
    expect(sanitizeContentHtml(output, 'https://example.org/')).toBe(output);
  });

  it('keeps following code and prose independent of an incomplete ANSI example in a comment', () => {
    const output = sanitizeContentHtml(
      '<!-- <code class="language-ansi"> --><p>独立段落</p><code>ordinary()</code><pre><code class="language-ansi">real</code></pre>',
      'https://example.org/'
    );
    const root = parseHtml(output);
    expect(root.querySelector('p')?.text).toBe('独立段落');
    expect(root.querySelector('code')?.text).toBe('ordinary()');
    expect(root.querySelector('.forum-terminal-code')?.text).toBe('real');
  });
  it('uses one checked attribute value for repeated case variants', () => {
    const html = sanitizeContentHtml('<a HREF="/one" href="/two">text</a>', 'https://linux.do/');
    const link = parseHtml(html).querySelector('a')!;
    expect(Object.keys(link.rawAttributes).filter((name) => name.toLowerCase() === 'href')).toHaveLength(1);
    expect(link.getAttribute('href')).toBe('https://linux.do/one');
  });

  it('resolves ordinary image candidates and preserves the label of a source-supplied app control', () => {
    const html = sanitizeContentHtml(
      '<forum-reply-reference data-floor-href="/one">see reply</forum-reply-reference><img data-src="/a.png" data-original="/orig.png" srcset="/a.png 1x, /b.png 2x">',
      'https://linux.do/t/2'
    );
    const root = parseHtml(html);
    expect(root.querySelector('forum-reply-reference')).toBeNull();
    expect(root.text).toContain('see reply');
    expect(root.querySelector('img')?.attributes).toMatchObject({
      'data-src': 'https://linux.do/a.png',
      'data-original': 'https://linux.do/orig.png',
      srcset: 'https://linux.do/a.png 1x, https://linux.do/b.png 2x'
    });
  });

  it('closes a mixed-case link with legal whitespace before its following paragraph', () => {
    const html = sanitizeContentHtml('<A href="/t/1">In</a ><p>Outside</p>', 'https://linux.do/');
    expect(parseHtml(html).querySelector('a')?.text).toBe('In');
    expect(parseHtml(html).querySelector('p')?.text).toBe('Outside');
  });

  it('preserves the text after mixed-case pre and noscript closing tags', () => {
    const html = sanitizeContentHtml(
      '<PRE><code>code()</CODE ></pre ><NOSCRIPT>隐藏</NoScript ><P>正文</P>',
      'https://example.org/'
    );
    const root = parseHtml(html);
    expect(root.querySelector('pre')?.text).toBe('<code>code()</code>');
    expect(root.querySelector('p')?.text).toBe('正文');
    expect(root.text).not.toContain('隐藏');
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

  it('uses the authored fallback when no supported picture source precedes the image', () => {
    const root = parseHtml(
      sanitizeContentHtml(
        '<picture><source media="(prefers-color-scheme: dark)" srcset="/dark.svg"><img src="/default.png"><source srcset="/late.svg"></picture>',
        'https://linux.do/'
      )
    );
    expect(root.querySelector('img')?.getAttribute('src')).toBe('https://linux.do/default.png');
    expect(root.querySelector('img')?.getAttribute('srcset')).toBeUndefined();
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
  it.each(['hidden', 'script', 'iframe', 'metadata'] as const)(
    'cleans wide %s siblings without repeatedly copying the parent array',
    (kind) => {
      const count = 512;
      const fragment = {
        hidden: '<span hidden>hidden</span>',
        script: '<script>hidden</script>',
        iframe: '<iframe src="javascript:alert(1)"></iframe>',
        metadata: '<div class="meta">12×34 1 KB</div>'
      }[kind];
      const nativeFilter = Array.prototype.filter;
      let filterInput = 0;
      const filter = vi.spyOn(Array.prototype, 'filter').mockImplementation(function (
        this: unknown[],
        callback,
        thisArg
      ) {
        filterInput += this.length;
        return Reflect.apply(nativeFilter, this, [callback, thisArg]);
      });
      let html: string;
      try {
        html = sanitizeContentHtml(`<section>${fragment.repeat(count)}<p>keep</p></section>`, 'https://example.com');
      } finally {
        filter.mockRestore();
      }
      expect(html).toBe('<section><p>keep</p></section>');
      expect(filterInput).toBeLessThan(count * 32 + 10_000);
    }
  );
  it.each([
    '<p>important explanation</p><img src="https://example.com/proof.png">',
    '<ul><li>important explanation</li></ul>',
    'important explanation',
    '</section><section><p>important explanation</p>'
  ])('preserves ordinary content between separate terminal sections: %s', (middle) => {
    const html = sanitizeContentHtml(
      `<section><p>💻 CPU</p><div class="forum-terminal-code">first</div>${middle}<p>🌐 Network</p><div class="forum-terminal-code">second</div></section>`,
      'https://www.nodeseek.com/post-1-1'
    );
    const root = parseHtml(html);
    expect(root.textContent).toMatch(/first[\s\S]*important explanation[\s\S]*second/);
    expect(root.querySelector('forum-terminal-report')).toBeNull();
    if (middle.includes('<img'))
      expect(root.querySelector('img')?.getAttribute('src')).toBe('https://example.com/proof.png');
  });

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

  it('validates absolute media without resolving the same base for every image', () => {
    const baseUrl = 'https://example.com/topic/123';
    const NativeURL = URL;
    let baseResolutions = 0;
    class CountingURL extends NativeURL {
      constructor(value: string | URL, base?: string | URL) {
        super(value, base);
        if (base === baseUrl) baseResolutions++;
      }
    }
    vi.stubGlobal('URL', CountingURL);
    try {
      const html = Array.from({ length: 20 }, (_, index) => `<img src="https://cdn.example/${index}.jpg">`).join('');
      expect(sanitizeContentHtml(html, baseUrl)).toBe(html);
      expect(baseResolutions).toBeLessThanOrEqual(2);
      expect(sanitizeContentHtml('<img src="https://cdn.example/a">', 'invalid base')).toBe('<img>');
      expect(sanitizeContentHtml('<a href="../b">relative</a><img src="javascript:alert(1)">', baseUrl)).toBe(
        '<a href="https://example.com/b">relative</a><img>'
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('normalizes large terminal reports without an argument-count ceiling', () => {
    const text = '\n'.repeat(20_000) + '  A\r\n    B\r\n\r\n  C' + '\n'.repeat(20_000);
    const wrap = (body: string) =>
      `<div class="nsk-magic-tabs"><div class="nsk-magic-tab-title">Report</div><div class="nsk-magic-tab-body"><pre>${body}</pre></div></div>`;
    expect(sanitizeContentHtml(wrap(text), 'https://www.nodeseek.com/post-1-1')).toContain(
      '<div class="forum-terminal-code">A<br>&nbsp;&nbsp;B<br><br>C</div>'
    );
    const min = vi.spyOn(Math, 'min');
    try {
      const large = sanitizeContentHtml(wrap('  x\n'.repeat(2_000)), 'https://www.nodeseek.com/post-1-1');
      expect(large.match(/<br>/g)).toHaveLength(1_999);
      expect(min.mock.calls.every((args) => args.length <= 2)).toBe(true);
    } finally {
      min.mockRestore();
    }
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
    expect(root.querySelector('#invalid')?.getAttribute('referrerpolicy')).toBeUndefined();
    expect(root.querySelector('#comma-list')?.getAttribute('referrerpolicy')).toBeUndefined();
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

  it('removes an unsafe video poster without removing the playable source', () => {
    const html = sanitizeContentHtml(
      '<video src="https://cdn.example/video.mp4" poster="javascript:alert(1)"></video>',
      'https://www.yaohuo.me/bbs-1571173.html?lpage=11'
    );
    const video = parseHtml(html).querySelector('forum-video');

    expect(video?.getAttribute('src')).toBe('https://cdn.example/video.mp4');
    expect(video?.getAttribute('poster')).toBeUndefined();
  });

  it('normalizes mixed-case policy attributes before media conversion', () => {
    const html = sanitizeContentHtml(
      [
        '<img id="mixed-case-image" src="https://cdn.example/mixed-case.png" ReFeRrErPoLiCy="no-referrer">',
        '<video src="https://cdn.example/mixed-case.mp4" ReFeRrErPoLiCy="no-referrer"></video>'
      ].join(''),
      'https://www.nodeseek.com/post-1-1'
    );
    const root = parseHtml(html);

    expect(root.querySelector('#mixed-case-image')?.attributes).toHaveProperty('referrerpolicy', 'no-referrer');
    expect(html).toContain('referrerpolicy="no-referrer"');
    expect(html).not.toContain('ReFeRrErPoLiCy');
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

  it('keeps long gaps and mixed-case CSS priority suffixes consistent for display, alignment and colors', () => {
    const gap = ' '.repeat(16_384);
    const result = sanitizeContentHtml(
      `<p style="display:${gap}NoNe${gap}!IMPORTANT">hide</p>` +
        `<p style="text-align:${gap}RigHT;color:${gap}ReD;background-color:#012 !ImPoRtant">keep</p>` +
        '<p style="display:none ! important;text-align:Center !important!important;color:red !important invalid">visible</p>',
      'https://example.org/'
    );
    expect(result).toBe('<p style="text-align: right; color: ReD; background-color: #012">keep</p><p>visible</p>');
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
