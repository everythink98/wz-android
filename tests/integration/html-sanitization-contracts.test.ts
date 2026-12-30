import { describe, expect, it } from 'vitest';

import { parseHtml, textContentFromHtml } from '@/domain/forum/html';
import { sanitizeContentHtml, sanitizeContentHtmlWithRoot } from '@/domain/forum/contentSanitizer';
import { sanitizeLinuxDoContentHtml } from '@/sources/linuxdo/parser';
import { withHtmlWorkBudget } from '../helpers/htmlWorkBudget';
import { expectExcludes, expectIncludes } from '../unit/checks';

describe('Android local HTML helpers', () => {
  it.each(['ordinary', 'image-protected', 'distinct-meta-text', 'dimension-only', 'file-size-only'] as const)(
    'preserves deep %s div content with bounded image metadata work',
    (kind) => {
      const depth = 1024;
      const opening = kind === 'ordinary' ? '<div>' : '<div class="meta">';
      const leaf =
        kind === 'image-protected'
          ? '图片1920×1080 210 KB<img src="https://example.com/proof.png">'
          : kind === 'dimension-only'
            ? '1920×1080'
            : kind === 'file-size-only'
              ? '210 KB'
              : 'ordinary body';
      const html =
        (opening + (['distinct-meta-text', 'dimension-only', 'file-size-only'].includes(kind) ? 'x ' : '')).repeat(
          depth
        ) +
        leaf +
        '</div>'.repeat(depth);
      const { result: contentHtml, reads } = withHtmlWorkBudget(depth * 80, (register) =>
        sanitizeContentHtml(html, 'https://example.com/', register)
      );

      expect(reads).toBeGreaterThan(0);
      expect(contentHtml).toBe(html);
    }
  );

  it('decodes candidate entity fragments independently from neighboring content', () => {
    const result = sanitizeContentHtml(
      '&amp;<div id="candidate" class="meta">#49;2×34 1 KB</div>' +
        '<div id="removed" class="meta">&#00000000000000000000000049;2×34 1 KB</div>',
      'https://example.com/'
    );

    expect(result).toBe('&amp;<div id="candidate" class="meta">#49;2×34 1 KB</div>');
  });

  it('removes metadata appended below a void element by a root transform', () => {
    let attached = false;
    const { root } = sanitizeContentHtmlWithRoot('<div>ordinary body</div><br>', 'https://example.com/', (parsed) => {
      const child = parseHtml('<div id="candidate" class="meta">12×34 1 KB</div>').firstChild;
      const br = parsed.querySelector('br');
      if (!br || !child) throw new Error('Expected a br and a metadata element');
      br.appendChild(child);
      attached = br.childNodes.includes(child);
    });

    expect(attached).toBe(true);
    expect(root.querySelector('#candidate')).toBeNull();
    expect(root.text).toBe('ordinary body\n');
  });

  it('flattens deeply nested xterm wrappers while preserving terminal text and styles', () => {
    const leaf =
      '<span class="xterm-fg-46 xterm-bg-18">colored &lt;safe&gt; &amp; &quot;quote&quot;</span>' +
      '<span style="color: #ff0000"><span style="background-color: #ff00ff"></span></span>';
    const report = (depth: number) =>
      '<div class="nsk-magic-tabs"><div class="nsk-magic-tab-title">Report</div><div class="nsk-magic-tab-body">' +
      '<div class="terminal-container"><div class="xterm-rows"><div class="xterm-row">' +
      'before <span style="color: rgb(34, 211, 238)">' +
      '<span>'.repeat(depth) +
      leaf +
      '</span>'.repeat(depth) +
      '</span> after</div><div class="xterm-row">second line</div></div></div></div></div>';
    const baseUrl = 'https://www.nodeseek.com/';
    const shallow = sanitizeContentHtml(report(0), baseUrl);
    const result = sanitizeContentHtml(report(8192), baseUrl);

    expect(result).toBe(shallow);
    expect(result).toContain('<forum-terminal-tab title="Report">');
    expect(textContentFromHtml(result)).toBe('before colored <safe> & "quote" after second line');
    expect(
      parseHtml(result)
        .querySelectorAll('span')
        .map((node) => node.getAttribute('style'))
    ).toEqual(['color: rgb(34, 211, 238)', 'color: #00ff00; background-color: #000087']);
  });

  for (const { name, baseUrl, html, includes, excludes } of [
    {
      name: 'removes unsafe link and media protocols from sanitized content',
      baseUrl: 'https://example.com/base/',
      html: `
      <a href="javascript:alert(1)">js</a>
      <a href="data:text/html,<script>alert(1)</script>">data</a>
      <a href="vbscript:msgbox(1)">vb</a>
      <img src="data:text/html,hello">
      <img src="vbscript:msgbox(1)">
      <forum-video-sticker src="javascript:alert(1)" data-fallback-src="vbscript:msgbox(1)"></forum-video-sticker>
    `,
      includes: [],
      excludes: ['javascript:', 'data:text/html', 'vbscript:', 'href=', 'src=', 'data-fallback-src=']
    },
    {
      name: 'keeps allowed sanitized links and converts relative URLs',
      baseUrl: 'https://example.com/base/',
      html: `
      <a href="/topic/1">topic</a>
      <a href="mailto:user@example.com">mail</a>
      <img src="images/a.png">
      <img src="//cdn.example.com/a.png">
    `,
      includes: [
        'href="https://example.com/topic/1"',
        'href="mailto:user@example.com"',
        'src="https://example.com/base/images/a.png"',
        'src="https://cdn.example.com/a.png"'
      ],
      excludes: []
    },
    {
      name: 'preserves plain code blocks for the semantic compiler',
      baseUrl: 'https://example.com/base/',
      html: `
      <p>before</p>
      <pre><code>one two
three &lt; four</code></pre>
      <p>after</p>
    `,
      includes: ['<pre><code>one two\nthree &lt; four</code></pre>', '<p>before</p>', '<p>after</p>'],
      excludes: ['forum-terminal-code']
    },
    {
      name: 'keeps Bilibili player iframes while sanitizing their attributes',
      baseUrl: 'https://www.nodeseek.com/post-1-1',
      html: `
      <iframe
        src="//player.bilibili.com/player.html?isOutside=true&bvid=BV1GUdgBdESz&p=1"
        onload="alert(1)"
        style="width:100%"
        allowfullscreen="true"
      ></iframe>
    `,
      includes: [
        '<iframe',
        'src="https://player.bilibili.com/player.html?isOutside=true&amp;bvid=BV1GUdgBdESz&amp;p=1"'
      ],
      excludes: ['onload=', 'style=']
    },
    {
      name: 'keeps safe source text color while removing other inline styles',
      baseUrl: 'https://example.com/base/',
      html: `
      <p style="color: #e00; background: #fff; border-color: red" onclick="alert(1)">red</p>
      <span style="color: rgb(1, 2, 3)">rgb</span>
      <strong style="color: rebeccapurple">keyword</strong>
      <em style="color: url(javascript:alert(1)); font-weight: bold">bad</em>
      <i style="color: not-a-color">invalid</i>
    `,
      includes: ['style="color: #e00"', 'style="color: rgb(1, 2, 3)"', 'style="color: rebeccapurple"'],
      excludes: ['background', 'border-color', 'onclick', 'javascript:', 'font-weight', 'not-a-color']
    },
    {
      name: 'turns Bilibili video image syntax output into a player iframe',
      baseUrl: 'https://www.nodeseek.com/post-1-1',
      html: `
      <p><img src="https://www.bilibili.com/video/BV1GUdgBdESz/?p=2" alt="image"></p>
    `,
      includes: ['<iframe', 'src="https://player.bilibili.com/player.html?bvid=BV1GUdgBdESz&amp;p=2"'],
      excludes: ['<img']
    },
    {
      name: 'keeps NodeSeek video stickers as playable sticker elements',
      baseUrl: 'https://www.nodeseek.com/post-797740-1',
      html: `
      <p>
        <video autoplay="" loop="" muted="" playsinline="" class="sticker" width="100" height="100">
          <source src="/static/image/sticker/emoji/35.webm" type="video/webm">
          <source src="/static/image/sticker/emoji/35.mov" type="video/mp4">
        </video>
      </p>
    `,
      includes: [
        '<forum-video-sticker',
        'class="sticker"',
        'src="https://www.nodeseek.com/static/image/sticker/emoji/35.webm"',
        'data-fallback-src="https://www.nodeseek.com/static/image/sticker/emoji/35.png"',
        'width="100"',
        'height="100"'
      ],
      excludes: ['<video', '<source']
    },
    {
      name: 'keeps ordinary safe videos as playable content blocks',
      baseUrl: 'https://yaohuo.me/bbs-1560017.html',
      html: `
      <video controls onplay="alert(1)" poster="/cover.jpg">
        <source src="/uploads/demo.mp4" type="video/mp4">
      </video>
    `,
      includes: ['<forum-video', 'src="https://yaohuo.me/uploads/demo.mp4"', 'poster="https://yaohuo.me/cover.jpg"'],
      excludes: ['<video', '<source', 'onplay']
    },
    {
      name: 'drops ordinary videos without a safe http source',
      baseUrl: 'https://yaohuo.me/bbs-1560017.html',
      html: `
      <video src="javascript:alert(1)"></video>
      <video><source src="data:text/html,hello"></video>
    `,
      includes: [],
      excludes: ['<forum-video', 'javascript:', 'data:text/html']
    },
    {
      name: 'turns untrusted iframes into openable link blocks instead of inline playback',
      baseUrl: 'https://www.nodeseek.com/post-1-1',
      html: `
      <iframe src="https://www.youtube.com/embed/demo" onload="alert(1)"></iframe>
    `,
      includes: ['<a', 'href="https://www.youtube.com/embed/demo"', '嵌入内容 · www.youtube.com'],
      excludes: ['<iframe', 'onload=']
    },
    {
      name: 'keeps data image sources without allowing data links or non-image data media',
      baseUrl: 'https://example.com/base/',
      html: `
      <a href="data:image/png;base64,abc123">image link</a>
      <img src="data:image/png;base64,abc123">
      <img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">
      <img src="data:text/html,hello">
    `,
      includes: ['src="data:image/png;base64,abc123"'],
      excludes: ['data:image/svg+xml', 'href=', 'data:text/html']
    },
    {
      name: 'removes forum image dimension and file size metadata without stripping ordinary metadata',
      baseUrl: 'https://linux.do',
      html: `
      <p>
        <a class="lightbox" href="/uploads/default/original/1x/asset-123.png">
          <img src="/uploads/default/original/1x/asset-123.png" alt="photo">
          <div class="meta">
            <span class="filename">camera-shot.png</span>
            <span class="informations">1920×1080 210 KB</span>
          </div>
        </a>
      </p>
      <div class="meta">附件大小 300 KB</div>
      <div>
        <a href="/uploads/default/original/1x/asset-123.png">
          <img src="/uploads/default/original/1x/asset-123.png" alt="photo">
          <div>图片1468×946 116 KB</div>
        </a>
      </div>
    `,
      includes: ['<img', '附件大小 300 KB'],
      excludes: ['camera-shot.png', '1920×1080', '210 KB', '图片1468×946 116 KB']
    },
    {
      name: 'removes image metadata text that uses the original image label',
      baseUrl: 'https://linux.do',
      html: `
      <a href="/uploads/default/original/1x/asset-123.png">
        <img src="/uploads/default/original/1x/asset-123.png" alt="image">
        <div>image1244×152 8.4 KB</div>
      </a>
    `,
      includes: ['<img'],
      excludes: ['image1244×152 8.4 KB']
    },
    {
      name: 'turns Discourse oneboxes into safe link cards',
      baseUrl: 'https://linux.do',
      html: `
      <aside class="onebox allowlistedgeneric" data-onebox-src="https://bincheck.io/zh" onclick="alert(1)">
        <header class="source">
          <img src="https://cdn3.ldstatic.com/original/site.svg" class="site-icon" alt="">
          <a href="https://bincheck.io/zh" target="_blank">bincheck.io</a>
        </header>
        <article class="onebox-body">
          <div class="aspect-image"><img src="https://cdn3.ldstatic.com/optimized/thumb.png" class="thumbnail" alt=""></div>
          <h3><a href="https://bincheck.io/zh">检查、验证和验证 BIN - 银行识别号 - BIN Check</a></h3>
          <p>免费在线 BIN/IIN 检查器以验证和验证银行识别号的信息</p>
        </article>
      </aside>
    `,
      includes: [
        '<forum-link-card',
        'href="https://bincheck.io/zh"',
        'site="bincheck.io"',
        'title="检查、验证和验证 BIN - 银行识别号 - BIN Check"',
        'description="免费在线 BIN/IIN 检查器以验证和验证银行识别号的信息"',
        'image-src="https://cdn3.ldstatic.com/optimized/thumb.png"',
        'icon-src="https://cdn3.ldstatic.com/original/site.svg"'
      ],
      excludes: ['<aside', '<img', 'onclick']
    }
  ]) {
    it(name, () => {
      const result = sanitizeContentHtml(html, baseUrl);
      expectIncludes(result, ...includes);
      expectExcludes(result, ...excludes);
    });
  }

  it('restores protected email text and mail links while preserving their labels', () => {
    const encoded = '4230272326273002273a232f322e276c212d2f';
    const result = sanitizeContentHtml(
      `<p>写给 <a href="/cdn-cgi/l/email-protection" class="__cf_email__" data-cfemail="${encoded}">[email&nbsp;protected]</a></p>
       <p><span class="__cf_email__" data-cfemail="42aaedf9aac2c702273a232f322e276c212d2f">[email&nbsp;protected]</span></p>
       <a href="/cdn-cgi/l/email-protection#${encoded}"><strong>写信</strong></a>
       <a href="https://example.com/cdn-cgi/l/email-protection#${encoded}"><span class="__cf_email__" data-cfemail="${encoded}">[email&nbsp;protected]</span></a>`,
      'https://example.com/'
    );
    const root = parseHtml(result);

    expect(root.querySelectorAll('p').map((node) => node.text)).toEqual([
      '写给 reader@example.com',
      '读者@example.com'
    ]);
    expect(root.querySelectorAll('a').map((node) => ({ href: node.getAttribute('href'), text: node.text }))).toEqual([
      { href: 'mailto:reader@example.com', text: '写信' },
      { href: 'mailto:reader@example.com', text: 'reader@example.com' }
    ]);
    expect(result).not.toMatch(/data-cfemail|email-protection|__cf_email__/);
    expect(sanitizeContentHtml(result, 'https://example.com/')).toBe(result);
  });

  it('keeps malformed email protection readable and ignores unrelated markers and links', () => {
    const malformed = ['invalid', '42', '423', '42ff'];
    const result = sanitizeContentHtml(
      malformed
        .map((encoded) => `<span class="__cf_email__" data-cfemail="${encoded}">[email protected]</span>`)
        .join('') +
        '<span data-cfemail="4230272326273002273a232f322e276c212d2f">ordinary</span>' +
        '<a href="https://example.com/guide?next=/cdn-cgi/l/email-protection#4230272326273002273a232f322e276c212d2f">guide</a>' +
        '<a href="javascript:/cdn-cgi/l/email-protection#4230272326273002273a232f322e276c212d2f">unsafe</a>',
      'https://example.com/'
    );
    const root = parseHtml(result);

    expect(root.querySelectorAll('.__cf_email__').map((node) => node.text)).toEqual(
      malformed.map(() => '[email protected]')
    );
    expect(root.querySelector('span:not(.__cf_email__)')?.text).toBe('ordinary');
    expect(root.querySelectorAll('a').map((node) => node.getAttribute('href'))).toEqual([
      'https://example.com/guide?next=/cdn-cgi/l/email-protection#4230272326273002273a232f322e276c212d2f',
      undefined
    ]);
  });

  it('renders decoded email markup as inert text', () => {
    const result = sanitizeContentHtml(
      '<span class="__cf_email__" data-cfemail="427e2b2f25623130217f3a622d2c2730302d307f232e2730366a736b7c02273a232f322e276c212d2f">[email protected]</span>',
      'https://example.com/'
    );

    expect(parseHtml(result).querySelector('img')).toBeNull();
    expect(textContentFromHtml(result)).toBe('<img src=x onerror=alert(1)>@example.com');
    expect(result).toContain('&lt;img');
  });

  it('scrubs source-controlled forum image layout markers', () => {
    const result = sanitizeContentHtml(
      '<img src="photo.jpg" data-forum-inline-sized="true" data-forum-flow-image-context="standalone">',
      'https://example.com/base/'
    );

    expect(parseHtml(result).querySelector('img')?.getAttribute('src')).toBe('https://example.com/base/photo.jpg');
    expectExcludes(result, 'data-forum-inline-sized', 'data-forum-flow-image-context');
  });

  it('transforms an embed before removing unsafe media, including anything introduced by the transform', () => {
    const result = sanitizeContentHtml(
      '<p>before</p><iframe src="https://embed.example.com/post"></iframe>',
      'https://example.com/',
      (root) => {
        root
          .querySelector('iframe')
          ?.replaceWith(
            '<video src="javascript:alert(1)"></video><iframe src="javascript:alert(2)"></iframe><script>alert(3)</script><p>after</p>'
          );
      }
    );
    expect(
      parseHtml(result)
        .querySelectorAll('p')
        .map((node) => node.text)
    ).toEqual(['before', 'after']);
    expect(result).not.toMatch(/javascript:|<iframe|<script/i);
  });

  it('turns explicit LinuxDo math containers into canonical formula elements', () => {
    const result = sanitizeLinuxDoContentHtml(
      `
        <div class="math math-applied-mathjax math-hidden">(3362 - 2) \\times 24 = 80{,}640</div>
        <p>行内 <span class="math">x^2 + y^2</span>，普通 $z$ 不转换。</p>
      `,
      []
    );

    expect(result).toContain('<forum-math-block>(3362 - 2) \\times 24 = 80{,}640</forum-math-block>');
    expect(result).toContain('<forum-math-inline>x^2 + y^2</forum-math-inline>');
    expect(result).toContain('普通 $z$ 不转换');
    expect(result).not.toMatch(/class="[^"]*\bmath\b/);
  });

  it('sanitizes LinuxDo polls and Callouts together', () => {
    const result = sanitizeLinuxDoContentHtml(
      `
        <blockquote><p>[!warning] 注意<br>正文</p></blockquote>
        <div class="poll" data-poll-name="choice"></div>
      `,
      [{ name: 'choice', options: [{ id: 'yes', label: 'Yes' }] }]
    );

    expect(result).toContain('data-forum-callout-type="warning"');
    expect(result).toContain('<forum-discourse-poll name="choice"></forum-discourse-poll>');
  });

  it('normalizes the linux.do audio source shape without losing its fallback link', () => {
    const result = sanitizeLinuxDoContentHtml(
      `
      <audio preload="metadata" controls>
        <source src="https://media.example/song.mp3">
        <a href="https://media.example/song.mp3">https://media.example/song.mp3</a>
      </audio>
    `,
      []
    );

    expect(result).toContain('<forum-audio src="https://media.example/song.mp3">');
    expect(result).toContain('<a href="https://media.example/song.mp3">https://media.example/song.mp3</a>');
    expectExcludes(result, '<audio', '<source');
  });

  it('keeps the original fallback text when linux.do provides an empty audio source', () => {
    const result = sanitizeLinuxDoContentHtml(
      '<audio preload="metadata" controls><source src=""><a>(https://storage.to/DbsrI6Z2p)</a></audio>',
      []
    );

    expect(result).toContain('(https://storage.to/DbsrI6Z2p)');
    expectExcludes(result, '<audio', '<source', '<forum-audio', 'href=');
  });

  it('rejects unsafe audio sources without manufacturing a playable URL', () => {
    const result = sanitizeLinuxDoContentHtml(
      '<audio src="javascript:alert(1)"><source src="data:text/html,hello"><a href="javascript:alert(2)">fallback</a></audio>',
      []
    );

    expect(result).toContain('fallback');
    expect(result).not.toContain('<forum-audio');
    expect(result).not.toMatch(/javascript:|data:text\/html|href=/i);
  });
});
