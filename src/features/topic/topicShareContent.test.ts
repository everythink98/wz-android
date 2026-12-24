import { describe, expect, it } from 'vitest';
import { htmlElementAttribute, parseForumContentHtml } from '@/domain/forum/html';
import type { TopicDetail } from '@/domain/forum/models';
import { prepareSanitizedForumContent } from '@/domain/forum/topicContentSplit';
import { prepareLinuxDoContent } from '@/sources/linuxdo/parser';
import { prepareNodeSeekForumContent } from '@/sources/nodeseek/topicParser';
import { prepareTopicShareContent } from './topicShareContent';
import { expectIncludes } from '../../../tests/unit/checks';
import { createTestTopic } from '../../../tests/helpers/topicFixtures';

const topic: TopicDetail = {
  ...createTestTopic('linuxdo', '1', { title: '测试主题', url: 'https://linux.do/t/topic/1' }),
  contentHtml: '',
  replies: []
};
const nodeSeek = { source: 'nodeseek', url: 'https://www.nodeseek.com/post-1-1' } as const;

function shareBody(contentHtml: string, options: Partial<TopicDetail> = {}) {
  const share = prepareTopicShareContent({ ...topic, ...options, contentHtml });
  const html = share.rows.map((row) => ('html' in row ? row.html : '')).join('');
  return { ...share, html, root: parseForumContentHtml(html) };
}

function magicTabs(...tabs: [string, string][]) {
  let html = '<div class="nsk-magic-tabs enabled">';
  for (const [title, body] of tabs) {
    html += `<div class="nsk-magic-tab-title">${title}</div><div class="nsk-magic-tab-body">${body}</div>`;
  }
  return html + '</div>';
}

function sharePreparedBody(raw: string, { source, url }: Pick<TopicDetail, 'source' | 'url'> = topic) {
  const preparedContent = prepareSanitizedForumContent(raw, {
    baseUrl: url,
    role: 'opening',
    source,
    topicId: topic.id
  });
  return { preparedContent, ...shareBody(preparedContent.contentHtml, { preparedContent, url, source }) };
}

describe('topic share content', () => {
  it.each([
    ['<p>介绍 nsapp://vote?id=1</p><p>正文</p>', '介绍 投票标题选项A正文'],
    ['<details><summary>介绍 nsapp://vote?id=1</summary><p>正文</p></details>', '介绍 投票标题选项A正文'],
    ['<details><summary>nsapp://vote?id=1</summary><p>正文</p></details>', '投票标题选项A正文']
  ])('prints the bound NodeSeek poll where the author placed it in %s', (html, expected) => {
    const polls = [{ id: '1', title: '投票标题', options: [{ id: 'a', label: '选项A' }] }];
    const preparedContent = prepareNodeSeekForumContent(html, { role: 'opening', topicId: topic.id, polls });
    const { root } = shareBody(preparedContent.contentHtml, { source: 'nodeseek', preparedContent, polls });
    expect(root.textContent).toBe(expected);
  });

  it('reuses the prepared reading rows for prose and code including the original quote frames', () => {
    const { preparedContent, rows } = sharePreparedBody(
      '<blockquote><p>前文<strong>分行的文字</strong>后文</p></blockquote><pre>  代码\n  结尾</pre>'
    );
    const reading = preparedContent.contentPlan.rows;
    expect(reading.map((row) => row.type)).toEqual(['richText', 'codeBlock']);
    expect(rows).toHaveLength(reading.length);
    for (const [index, row] of reading.entries()) expect(rows[index]).toBe(row);
  });

  it.each(['<p>主帖</p>', ''])('includes the separate Yaohuo poll when sharing a prepared body %s', (body) => {
    const polls = [
      {
        id: '42',
        title: '投票',
        options: [
          { id: 'a', label: '选项甲', count: 3 },
          { id: 'b', label: '选项乙', count: 0 }
        ]
      }
    ];
    const preparedContent = prepareSanitizedForumContent(body, {
      baseUrl: 'https://www.yaohuo.me/',
      role: 'opening',
      source: 'yaohuo',
      topicId: topic.id,
      polls
    });
    const { root, rows } = shareBody(preparedContent.contentHtml, { source: 'yaohuo', preparedContent, polls });
    expect(root.textContent).toBe((body ? '主帖' : '') + '投票选项甲 · 3 票选项乙 · 0 票');
    expect(new Set(rows.map((row) => row.keySuffix)).size).toBe(rows.length);
  });

  it('keeps safe legacy font colors and relative sizes in prepared content', () => {
    const { root } = sharePreparedBody(
      '<p><font color="magenta" size="+1">大</font><font color="url(bad)" size="-1">小</font></p>'
    );
    expect(root.querySelectorAll('font').map((node) => node.attributes)).toEqual([
      { style: 'color: magenta', size: '+1' },
      { size: '-1' }
    ]);
  });

  it('preserves authored breaks and emphasis in disclosure headings with or without inline pictures', () => {
    const { root, images } = sharePreparedBody(
      '<details><summary>首行<br><em>次行</em></summary>正文甲</details>' +
        '<details><summary><em>标签<img class="emoji" src="/face.png"></em></summary>正文乙</details>',
      nodeSeek
    );
    expect(root.querySelectorAll('em').map((element) => element.textContent.trim())).toEqual(['次行', '标签\uFFFC']);
    expect(root.querySelectorAll('br')).toHaveLength(1);
    expect(images).toHaveLength(1);
  });

  it('keeps original nested NodeSeek tabs and their images in their own reports', () => {
    const inner = magicTabs(['内甲', '<p>内容一<img src="/inner.png"></p>'], ['内乙', '']);
    const outer = magicTabs(['外甲', `<section>${inner}</section>`], ['外乙', '<p>内容二<img src="/outer.png"></p>']);
    const { preparedContent, root, images } = sharePreparedBody(outer, nodeSeek);
    const reports = preparedContent.contentPlan.rows.flatMap((row) =>
      row.type === 'terminalReportHeader' ? [row.tabs.map((tab) => tab.title)] : []
    );
    expect(reports).toEqual([
      ['外甲', '外乙'],
      ['内甲', '内乙']
    ]);
    expect(root.textContent.replace(/\s/g, '')).toBe('外甲内甲内容一\uFFFC内乙外乙内容二\uFFFC');
    expect(images.map(({ uri }) => uri)).toEqual([
      'https://www.nodeseek.com/inner.png',
      'https://www.nodeseek.com/outer.png'
    ]);
  });

  it.each([true, false])(
    'numbers a list item only once when expanding NodeSeek tab labels (last tab populated %s)',
    (populated) => {
      const tabs = magicTabs(['甲', '<p>内容一</p>'], ['乙', populated ? '<p>内容二</p>' : '']);
      const { rows } = sharePreparedBody(`<ol start="3"><li>${tabs}</li></ol>`, nodeSeek);
      const frames = rows.flatMap((row) => row.ancestorFrames.filter((frame) => frame.kind === 'listItem'));
      expect(frames.map(({ part }) => part)).toEqual(
        populated ? ['first', 'middle', 'middle', 'last'] : ['first', 'middle', 'last']
      );
      expect(frames.filter(({ part }) => part === 'first' || part === 'only').map(({ marker }) => marker)).toEqual([3]);
    }
  );

  it.each([true, false])('finishes nested empty tabs before the next outer label (body %s)', (populated) => {
    const tab = (title: string, body = '') => `<forum-terminal-tab title="${title}">${body}</forum-terminal-tab>`;
    const report = (...tabs: string[]) => `<forum-terminal-report>${tabs.join('')}</forum-terminal-report>`;
    const inner = report(tab('内甲', '<p>正文</p>'), tab('内乙'), tab('内丙'));
    const raw = report(tab('外甲', inner), tab('外乙', populated ? '<p>后文</p>' : ''));
    const { root } = sharePreparedBody(raw);
    expect(root.textContent.replace(/\s/g, '')).toBe('外甲内甲正文内乙内丙外乙' + (populated ? '后文' : ''));
  });

  it('orders empty tab headings beside populated panels and closes the frames around headings', () => {
    const { root, rows } = shareBody(
      '<details><summary>标题</summary><p>正文</p></details>' +
        '<forum-terminal-report><forum-terminal-tab title="CPU"><p>甲</p></forum-terminal-tab>' +
        '<forum-terminal-tab title="空页"></forum-terminal-tab><forum-terminal-tab title="网络"><p>乙</p></forum-terminal-tab></forum-terminal-report>'
    );
    expect(root.textContent.replace(/\s/g, '')).toBe('标题正文CPU甲空页网络乙');
    expect(rows.map((r) => r.ancestorFrames.at(-1)?.part)).toEqual([
      'first',
      'last',
      'first',
      'last',
      'only',
      'first',
      'last'
    ]);
  });

  it('rejects private messages and whispers even for direct share preparation', () => {
    for (const detail of [{ isPrivateMessage: true }, { postType: 4 as const }])
      expect(() => shareBody('<p>私密内容</p>', detail)).toThrow('分享');
  });

  it.each([
    '<p>开始</p><div class="poll" data-poll-name="poll"></div><p>结束</p>',
    '<aside class="quote" data-post="8" data-topic="1" data-username="alice"><blockquote>开始<div class="poll" data-poll-name="poll"></div>结束</blockquote></aside>'
  ])('prints the current poll attached to the reader slot in %s', (html) => {
    const poll = { name: 'poll', title: '旧标题', options: [{ id: 'a', label: '旧选项' }] };
    const { preparedContent } = prepareLinuxDoContent(html, [poll], { role: 'opening', topicId: topic.id });
    const { root } = shareBody(preparedContent.contentHtml, {
      preparedContent,
      polls: [{ ...poll, title: '新标题', options: [{ id: 'a', label: '新选项' }] }]
    });
    expect(root.textContent).toBe('开始新标题新选项结束');
  });

  it.each([
    ['?a=1&copy=2', '?a=1&copy=2'],
    ['?a=1&amp;copy;', '?a=1&copy;']
  ])('preserves the detail lazy image address %s when preparing a share', (markupQuery, expectedQuery) => {
    const imagePath = 'https://images.example/lazy.png';
    const detail = prepareSanitizedForumContent(
      '<p><img src="/thumbnail.png" data-src="' + imagePath + markupQuery + '" alt="&amp;copy;"></p>',
      { baseUrl: topic.url, role: 'opening', source: topic.source }
    );
    const { root, images } = shareBody(detail.contentHtml);
    const shareImage = root.querySelector('[data-share-image-index]');

    expect(images).toHaveLength(1);
    expect(detail.contentPlan.previewImages[0]?.dataSource).toBe(imagePath + expectedQuery);
    expect(images[0].uri).toBe(imagePath + expectedQuery);
    expect(htmlElementAttribute(shareImage, 'src')).toBe('https://linux.do/thumbnail.png');
    expect(htmlElementAttribute(shareImage, 'alt')).toBe('&copy;');
  });

  it.each(['nodeseek', 'linuxdo', 'v2ex', 'yaohuo'] as const)('allows an image-only opening body from %s', (source) => {
    const { images } = shareBody('<figure><img srcset="https://images.example/only.png 1000w"></figure>', { source });
    expect(images).toHaveLength(1);
    expect(images[0].uri).toBe('https://images.example/only.png');
  });

  it('includes a linked picture cover in an image-only share', () => {
    const { root, images } = shareBody(
      '<a href="/packet"><picture><source type="image/svg+xml" srcset="/cover.svg 1x"><img alt="红包"></picture></a>'
    );
    expect(images).toHaveLength(1);
    expect(root.querySelector('a img')?.getAttribute('src')).toBe('https://linux.do/cover.svg');
    expect(images[0]).toMatchObject({ uri: 'https://linux.do/cover.svg', svg: true });
    expect(root.querySelector('source')).toBeNull();
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://linux.do/packet');
  });

  it('uses the format of the selected picture source only for its own image', () => {
    const { images } = shareBody(
      '<picture><source media="print" type="image/svg+xml" srcset="/print"><img src="/print"></picture>' +
        '<picture><source type="image/png" srcset="/shared"><source type="image/svg+xml" srcset="/shared"><img></picture>' +
        '<picture><source type="image/svg+xml" srcset="/shared"><img></picture>' +
        '<picture><source type="image/svg+xml" srcset="/shared"><img data-original="/original.jpg"></picture>' +
        '<picture><source type="image/svg+xml" srcset="/small 1x, /big 2x"><img data-original="/small"></picture>'
    );
    expect(images.map((image) => image.svg)).toEqual([false, false, true, false, true]);
  });

  it('keeps complete paragraphs, emphasis, lists, code whitespace and table cells without source layout', () => {
    const { root, html, images, rows } = shareBody(
      '<h2 style="color:red" class="source">正文</h2><p>前<strong>加粗</strong><br>后</p>' +
        '<ol start="3"><li>第一项</li><li>第二项</li></ol><pre><code>  a &lt; b\n    中文 👩‍💻</code></pre>' +
        '<table width="9999"><tr><th colspan="2">表头</th></tr><tr><td>左</td><td>右</td></tr></table><p>末尾</p>'
    );
    expect(root.querySelector('h2')?.attributes).toEqual({ style: 'color: red', class: 'source' });
    expect(root.querySelector('p')?.innerHTML).toBe('前<strong>加粗</strong><br>后');
    expect(
      rows.flatMap((row) =>
        row.ancestorFrames.filter((frame) => frame.kind === 'listItem').map((frame) => frame.marker)
      )
    ).toEqual([3, 4]);
    expect(rows.find((row) => row.type === 'codeBlock')?.text).toBe('  a < b\n    中文 👩‍💻');
    expect(root.querySelector('th')?.getAttribute('colspan')).toBe('2');
    expect(root.querySelectorAll('td').map((node) => node.textContent)).toEqual(['左', '右']);
    expect(root.querySelectorAll('p').at(-1)?.textContent).toBe('末尾');
    expect(images).toHaveLength(0);
    expect(html).not.toMatch(/width=/);
  });

  it('keeps sanitized reading styles, semantic classes and legacy font sizes without active CSS', () => {
    const { root, html } = shareBody(
      '<p style="text-align:center;color:#b02030;font-size:99px;background-image:url(javascript:bad())">' +
        '<span class="bbcode-b bbcode-u">强调</span><font size="5" color="magenta">大字</font>' +
        '<font size="99" color="url(javascript:bad())">普通文字</font></p>'
    );
    expect(root.querySelector('p')?.getAttribute('style')).toBe('text-align: center; color: #b02030');
    expect(root.querySelector('span')?.getAttribute('class')).toBe('bbcode-b bbcode-u');
    expect(root.querySelector('font')?.attributes).toEqual({ size: '5', style: 'color: magenta' });
    expect(root.querySelectorAll('font')[1].attributes).toEqual({});
    expect(root.textContent).toBe('强调大字普通文字');
    expect(html).not.toMatch(/javascript:|font-size|background-image/);
  });

  it('uses safe canonical and full resolution sources instead of thumbnails', () => {
    const { html, images } = shareBody(
      '<img src="/canonical-thumb.png" data-forum-original-src="/canonical.png" data-original="/smaller-original.png">' +
        '<img src="/lazy-thumb.png" data-original="/original.png">' +
        '<img src="/responsive-thumb.png" srcset="https://images.example/640.png 640w, https://images.example/2048.png 2048w">' +
        '<a class="lightbox" href="/lightbox-original.png"><img src="/lightbox-thumb.png"></a>' +
        '<img src="/safe.png" data-forum-original-src="file:///secret" data-original="javascript:bad()" ' +
        'srcset="content://secret 9999w">'
    );
    expect(images).toHaveLength(5);
    expect(images.map((image) => image.uri)).toEqual([
      'https://linux.do/canonical.png',
      'https://linux.do/original.png',
      'https://images.example/2048.png',
      'https://linux.do/lightbox-original.png',
      'https://linux.do/safe.png'
    ]);
    expect(html).not.toMatch(/file:|javascript:|content:|data-original|srcset|data-forum-original-src/);
  });

  it('preserves repeated image instances in order, resolves lazy URLs and restores canonical inline media', () => {
    const { root, html, images } = shareBody(
      '<p>前<img src="/first.png" referrerpolicy="no-referrer">中<img src="/first.png"></p>' +
        '<forum-inline-image src="/inline.png">inline</forum-inline-image>' +
        '<forum-sticker src="/sticker.gif" alt="表情"></forum-sticker>' +
        '<img src="/blank.png" data-src="/last.png" width="100" height="100">' +
        '<img src="/valid.png" data-src="javascript:bad()">' +
        '<img srcset="https://images.example/srcset.png 1000w">'
    );
    const nodes = root.querySelectorAll('img, forum-inline-image, forum-sticker');
    expect(images).toHaveLength(7);
    expect(images.map((image) => image.uri)).toEqual([
      ...['first.png', 'first.png', 'inline.png', 'sticker.gif', 'last.png', 'valid.png'].map(
        (name) => `https://linux.do/${name}`
      ),
      'https://images.example/srcset.png'
    ]);
    expect(nodes.map((node) => node.getAttribute('data-share-image-index'))).toEqual(
      Array.from({ length: 7 }, (_, index) => String(index))
    );
    expect(nodes[0].getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(root.querySelector('forum-inline-image[src="https://linux.do/inline.png"]')).not.toBeNull();
    expect(root.querySelector('forum-sticker')?.getAttribute('src')).toBe('https://linux.do/sticker.gif');
    expect(html).not.toMatch(/\swidth=|\sheight=/);
  });

  it('keeps bounded authored image sizes and emoji semantics without accepting arbitrary styling or forged sizes', () => {
    const { root, html, images } = shareBody(
      '<img src="/emoji.png" class="emoji" width="20" height="20">' +
        '<img src="/twemoji.png" class="emoji">' +
        '<forum-sticker src="https://www.nodeseek.com/static/image/sticker/ac/1.png"></forum-sticker>' +
        '<img src="/small.png" width="120px" height="80px">' +
        '<img src="/large.png" width="10000" height="6000" data-share-width="24" data-share-height="24">' +
        '<img src="/percent.png" width="100%" style="width:20px;height:20px">'
    );
    const nodes = root.querySelectorAll('img, forum-inline-image, forum-sticker');
    expect(images.map(({ attributes }) => [attributes.width, attributes.height])).toEqual([
      ['20', '20'],
      [undefined, undefined],
      [undefined, undefined],
      ['120', '80'],
      [undefined, undefined],
      [undefined, undefined]
    ]);
    expect(nodes.slice(0, 2).map((node) => node.rawTagName)).toEqual(['forum-inline-image', 'forum-inline-image']);
    expect(root.querySelector('forum-sticker')?.getAttribute('src')).toBe(
      'https://www.nodeseek.com/static/image/sticker/ac/1.png'
    );
    expect(html).not.toMatch(/\sstyle=|\swidth=|\sheight=/);
  });

  it('recomputes trusted Yaohuo face markers from the site and sanitized URL', () => {
    const html =
      '<p><img src="/face/face.gif"></p>' +
      '<p><img src="https://external.example/face/face.gif" data-forum-bounded-inline-image="true"></p>';
    const { root } = shareBody(html, { source: 'yaohuo', url: 'https://www.yaohuo.me/bbs-1570569.html' });
    expect(root.querySelector('forum-inline-image')?.getAttribute('data-forum-bounded-inline-image')).toBe('true');
    expect(root.querySelector('img')?.getAttribute('src')).toBe('https://external.example/face/face.gif');
    expect(root.querySelector('img')?.getAttribute('data-forum-bounded-inline-image')).toBeUndefined();
    expect(shareBody(html).root.querySelectorAll('img')).toHaveLength(2);
  });

  it('keeps sticker rows and mixed media lines in their authored order', () => {
    const { root, images } = shareBody(
      '<forum-sticker-row><forum-sticker src="/row.png" width="48" height="48"></forum-sticker></forum-sticker-row>' +
        '<forum-inline-media-line>前<forum-sticker src="/mixed.png" width="40" height="40"></forum-sticker>后</forum-inline-media-line>'
    );
    expect(root.childNodes.map((node) => node.toString())).toEqual([
      expect.stringMatching(/^<forum-sticker-row><forum-sticker /),
      expect.stringMatching(/^<forum-inline-media-line>前<forum-sticker /)
    ]);
    expect(root.querySelectorAll('forum-sticker').map((image) => image.getAttribute('data-share-image-index'))).toEqual(
      ['0', '1']
    );
    expect(root.textContent).toBe('前后');
    expect(images).toHaveLength(2);
  });

  it('expands details and every terminal tab, preserves formulas and makes rich media visible without players', () => {
    const { root, html, images, rows } = shareBody(
      '<details><summary>展开标题</summary><p>折叠正文<img src="/inside.png"></p></details>' +
        '<forum-terminal-report><forum-terminal-tab title="CPU"><div class="forum-terminal-code">  A<br>B</div></forum-terminal-tab>' +
        '<forum-terminal-tab title="网络"><div class="forum-terminal-code">  C</div></forum-terminal-tab></forum-terminal-report>' +
        '<p><forum-math-inline>x &lt; y</forum-math-inline></p><forum-math-block>\\frac{a}{b}</forum-math-block>' +
        '<forum-link-card href="/linked" title="标题 &amp; 内容" description="完整描述" site="本站" image-src="/thumb.png" image-referrerpolicy="same-origin"></forum-link-card>' +
        '<audio src="/audio.mp3"></audio><forum-video src="/video.mp4"></forum-video>' +
        '<forum-video-sticker src="/sticker.webm" data-fallback-src="/fallback.png"></forum-video-sticker>' +
        '<iframe src="https://embed.example/page"></iframe>'
    );
    expect(root.textContent).toContain('展开标题折叠正文');
    expect(rows.filter((row) => row.type === 'codeBlock').map((row) => row.text)).toEqual(['  A\nB', '  C']);
    expect(
      rows.map((row) => (row.type === 'codeBlock' ? row.text : parseForumContentHtml(row.html).textContent)).join('')
    ).toContain('CPU  A\nB网络  C');
    expect(root.querySelector('pre')?.textContent).toBe('\\frac{a}{b}');
    expect(root.querySelector('code')?.textContent).toBe('x < y');
    expectIncludes(root.textContent, '标题 & 内容', '完整描述', 'CPU', '网络');
    expect(root.querySelector('img[src="https://linux.do/thumb.png"]')?.getAttribute('referrerpolicy')).toBe(
      'same-origin'
    );
    expect(root.querySelectorAll('a').map((node) => node.getAttribute('href'))).toEqual(
      expect.arrayContaining([
        'https://linux.do/linked',
        'https://linux.do/audio.mp3',
        'https://linux.do/video.mp4',
        'https://linux.do/sticker.webm',
        'https://embed.example/page'
      ])
    );
    expect(images).toHaveLength(3);
    expect(html).not.toMatch(/<forum-(?!inline-image\b)|<details|<summary|<audio|<video|<iframe/);
  });

  it('keeps spaces and nested replacements inside audio and terminal tabs', () => {
    const { root } = shareBody(
      '  a <forum-terminal-tab title="abc">  x <forum-audio src="/foo.mp3">  y ' +
        '<forum-nodeseek-stardust amount="3"></forum-nodeseek-stardust> z </forum-audio> b  </forum-terminal-tab>  c  '
    );
    expect(root.textContent).toBe(
      '  a abc  x 音频 · https://linux.do/foo.mp3  y 星尘支付 · 3 星尘，请在原站查看 z  b    c  '
    );
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://linux.do/foo.mp3');
    expect(root.querySelector('strong')?.textContent).toBe('abc');
  });

  it('selects the first nonempty poll key per marker and appends unmatched objects in order', () => {
    const first = { id: '1', name: 'A', title: 'first', options: [] };
    const marker = '<forum-nodeseek-poll id="1"></forum-nodeseek-poll>';
    const { root } = shareBody(
      marker +
        '<forum-discourse-poll name="A"></forum-discourse-poll>' +
        marker +
        '<forum-nodeseek-poll id=""></forum-nodeseek-poll><p>end</p>',
      { polls: [first, { ...first, title: 'other' }, first, { id: '', title: 'empty', options: [] }] }
    );
    expect(root.textContent).toBe('firstfirstfirst投票，请在原站查看endotherempty');
  });

  it('enforces the body limit after expanding polls', () => {
    expect(() =>
      prepareTopicShareContent({
        ...topic,
        contentHtml: '<forum-discourse-poll name="p"></forum-discourse-poll>',
        polls: [{ name: 'p', title: '字'.repeat(150_000), options: [] }]
      })
    ).toThrow('正文过长');
  });

  it('keeps poll options at their authored position and includes unmarked polls without duplicating them', () => {
    const { root, html } = shareBody(
      '<p>投票前</p><forum-discourse-poll name="poll"></forum-discourse-poll><p>投票后</p>',
      {
        polls: [
          {
            name: 'poll',
            title: '选择',
            options: [
              { id: 'a', label: 'A < B' },
              { id: 'b', label: 'B' }
            ]
          },
          { id: '2', title: '另一个投票', options: [{ id: 'c', label: 'C' }] }
        ]
      }
    );
    const text = root.textContent;
    expect(text).toBe('投票前选择A < BB投票后另一个投票C');
    expect(html.match(/选择/g)).toHaveLength(1);
  });

  it('removes active content and unsafe URLs, retains ordinary text and never trusts supplied image indices', () => {
    const { root, html, images } = shareBody(
      '<script>alert(1)</script><style>p {color:red}</style><p onclick="bad()">安全文字</p>' +
        '<a href="javascript:alert(1)">危险链接</a><img src="file:///secret" data-share-image-index="999">' +
        '<forum-inline-image src="javascript:bad()">bad image</forum-inline-image>' +
        '<forum-link-card href="javascript:bad()" image-src="content://secret" title="安全标题"></forum-link-card>' +
        '<iframe src="javascript:bad()"></iframe><img src="https://images.example/good.png" data-share-image-index="999">'
    );
    expect(html).not.toMatch(/javascript:|file:|content:|onclick|<script|<style|999/);
    expectIncludes(html, '安全文字', '安全标题');
    expect(images).toHaveLength(1);
    expect(root.querySelector('img, forum-inline-image, forum-sticker')?.getAttribute('data-share-image-index')).toBe(
      '0'
    );
  });

  it.each([
    magicTabs(['题'.repeat(12_001), '第一'], ['乙', '第二']),
    '<table><tr><td>' + '正文'.repeat(6500) + '</td></tr></table>',
    '<details><summary>' + '<b>标题</b>'.repeat(100) + '</summary>正文</details>',
    '<details><summary><em>标题<img class="emoji" src="/' + 'x'.repeat(9000) + '.png"></em></summary>正文</details>',
    '<img src="/oversized.png" alt="' + 'x'.repeat(17_000) + '">'
  ])('refuses a partial export when a reading row exceeds structural or size limits (%#)', (body) => {
    expect(() => sharePreparedBody(`<p>开头</p>${body}<p>结尾</p>`, nodeSeek)).toThrow('无法生成完整分享图片');
  });

  it('keeps a complexity notice written by the author', () => {
    const notice = '内容过于复杂，请在原站查看。';
    expect(sharePreparedBody(`<p>${notice}</p>`, nodeSeek).root.textContent).toBe(notice);
  });

  it('rejects unloaded, empty, restricted and oversized bodies without truncating valid content', () => {
    expect(() => prepareTopicShareContent(topic)).toThrow('正文尚未加载');
    expect(() => prepareTopicShareContent({ ...topic, contentHtml: '<script>bad()</script>' })).toThrow(
      '正文没有可分享'
    );
    expect(() =>
      prepareTopicShareContent({
        ...topic,
        contentHtml: '<p>权限不足</p>',
        accessRequirement: { type: 'permission', label: '需权限' }
      })
    ).toThrow('没有权限');
    expect(() => prepareTopicShareContent({ ...topic, contentHtml: '文'.repeat(150_001) })).toThrow('正文过长');
    const { root } = shareBody(`<p>${'完整正文'.repeat(1000)}</p>`, {
      accessRequirement: { type: 'level', label: '需等级' }
    });
    expect(root.textContent).toBe('完整正文'.repeat(1000));
  });
});
