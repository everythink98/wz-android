import { describe, expect, it, vi } from 'vitest';
import { HTMLElement } from 'node-html-parser';

import { parseHtml } from '@/domain/forum/html';
import { parseYaohuoListHtml, parseYaohuoTopicHtml } from '../../../tests/helpers/yaohuoHtml';
import { parseYaohuoRepliesDocument } from './topicParser';
import * as actionRequest from './actionRequest';
import { parseYaohuoUserProfileDocument, parseYaohuoUserRepliesDocument } from './userParser';
import { sourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { withHtmlWorkBudget } from '../../../tests/helpers/htmlWorkBudget';
import { expectExcludes, expectIncludes } from '../../../tests/unit/checks';

function parseReplies(html: string, options?: Parameters<typeof parseYaohuoRepliesDocument>[1]) {
  return parseYaohuoRepliesDocument(parseHtml(html), options);
}

it('recognizes a modern own floor, its deletion fee and a stream inside its body', () => {
  const config =
    "<script>window.replyDeleteConfig = { myUserId: '52', unitMoney: 30, unitExp: 10, moneyName: '妖晶' };</script>";
  const row =
    '<div class="recontent"><div class="forum-container"><div class="forum-post" data-floor="5" data-reply-id="88" data-attach-count="1">' +
    '<div class="post-header"><span class="user-nick"><a href="/bbs/userinfo.aspx?touserid=52">本人</a></span></div>' +
    '<div class="post-content">直播<div data-yh-stream="hls" data-src="/live.m3u8"></div></div>' +
    '<div class="admin-actions"><span><a class="delete-myfloor" href="/bbs/Book_re_del.aspx?action=go&amp;id=42&amp;reid=88&amp;classid=177">删除</a></span></div></div></div></div>';
  const options = { url: 'https://www.yaohuo.me/bbs/book_re.aspx?id=42&classid=177' };
  const reply = parseReplies('<body>' + config + row + '</body>', options).items[0];
  expect(reply).toMatchObject({
    commentId: 88,
    authorId: '52',
    canDelete: true,
    yaohuoDeleteQuote: { userId: '52', money: 60, experience: 20, currency: '妖晶', attachments: 1 }
  });
  expectIncludes(reply.contentHtml, 'https://www.yaohuo.me/live.m3u8', 'data-stream-type="hls"');
  const flv = parseReplies(
    '<body>' +
      row.replace('data-yh-stream="hls"', 'data-yh-stream="flv"').replace('/live.m3u8', '/live.flv') +
      '</body>',
    options
  ).items[0];
  expect(flv.contentHtml).toContain('<forum-video src="https://www.yaohuo.me/live.flv"');
  const uploaded = row.replace(
    '直播<div data-yh-stream="hls" data-src="/live.m3u8"></div>',
    '<video class="ubbvideo" src="/upload/test.mp4" controls></video>'
  );
  expect(parseReplies(uploaded, options).items[0].preparedContent?.contentPlan).toMatchObject({
    rows: [{ type: 'video', src: 'https://www.yaohuo.me/upload/test.mp4' }]
  });
  expect(parseReplies(row.replace('/live.m3u8', 'javascript:invalid'), options).items[0].contentHtml).not.toContain(
    '<forum-video'
  );
  expect(reply.contentHtml).not.toContain('删除');
  const noControl = row.replace(/<div class="admin-actions">.*?<\/span><\/div>/, '');
  expect(parseReplies('<body>' + config + noControl + '</body>', options).items[0]).toMatchObject({
    canDelete: true,
    deletePath: expect.stringContaining('reid=88')
  });
  expect(
    parseReplies('<body>' + config.replace("'52'", "'21'") + noControl + '</body>', options).items[0].canDelete
  ).toBeUndefined();
});

it.each([
  {
    label: 'a marked HLS body',
    body: '<!--listS--><div data-yh-stream="hls" data-src="/live"></div><!--listE-->',
    following: '',
    path: '/live',
    contentType: 'hls'
  },
  {
    label: 'an unmarked FLV body',
    body: '<div data-yh-stream="flv" data-src="/live.flv"></div>',
    following: '',
    path: '/live.flv',
    contentType: undefined
  },
  {
    label: 'an adjacent stream before the reply form',
    body: '<p>正文</p>',
    following: '<section><div data-yh-stream="hls" data-src="/live"></div><form></form></section>',
    path: '/live',
    contentType: 'hls'
  }
])('renders a stream in $label', ({ body, following, path, contentType }) => {
  const html = '<body><div class="content"><div class="bbscontent">' + body + '</div>' + following + '</div></body>';
  const topic = parseYaohuoTopicHtml(html, { id: '42' });
  const video = parseHtml(topic.contentHtml).querySelector('forum-video');
  expect(video?.getAttribute('src')).toBe(`https://www.yaohuo.me${path}`);
  expect(video?.getAttribute('data-stream-type')).toBe(contentType);
});

it.each([
  { classes: 'tipmini', author: 'Jasmine', space: '' },
  { classes: 'meta tipmini accent', author: 'Jas{mine}', space: ' ' }
])('separates site edit records from authored examples with $classes', ({ classes, author, space }) => {
  const note = `<div class="${classes}">{${author}(ID21637)${space}修改此帖${space}12-09 23:01}</div>`;
  const nearMatch = note.replace('tipmini', 'tipmini-other').replace(author, '补充说明');
  const html =
    '<body><div class="content"><div class="bbscontent"><!--listS--><p>正文</p>' +
    note.replace(author, '示例') +
    '<!--listE--></div></div>' +
    nearMatch +
    note +
    '<div class="louzhuxinxi subtitle"></div></body>';
  const topic = parseYaohuoTopicHtml(html, { id: '42' });
  expect(topic.editHistory).toEqual([{ author, authorId: '21637', time: '12-09 23:01' }]);
  expectIncludes(topic.contentHtml, '示例', '补充说明');
  expect(topic.contentHtml).not.toContain(author);
});

it('selects a positive board for the current topic even after a global navigation link', () => {
  const global = '<a href="/bbs/book_list.aspx?classid=0">首页</a>';
  const article = '<div class="bbscontent"><a href="/bbs/book_list.aspx?classid=999">示例</a></div>';
  expect(
    parseYaohuoTopicHtml(global + article + '<a href="/bbs/book_re.aspx?id=12&amp;classid=213">回复</a>', { id: '12' })
      .categoryId
  ).toBe('213');
  expect(parseYaohuoTopicHtml(global + article, { id: '12' }).categoryId).toBeUndefined();
  const board = '<div class="post-navigation"><a href="/bbs/book_list.aspx?classid=293">当前版块</a></div>';
  expect(parseYaohuoTopicHtml(global + article + board, { id: '12' }).categoryId).toBe('293');
  expect(
    parseYaohuoTopicHtml(board + '<a href="/bbs/book_view.aspx?id=12&amp;classid=213">主题</a>', { id: '12' })
      .categoryId
  ).toBe('213');
});

function parseUserProfile(html: string, options: Parameters<typeof parseYaohuoUserProfileDocument>[1]) {
  return parseYaohuoUserProfileDocument(parseHtml(`<div class="uinfo-topics">${html}</div>`), options);
}

function parseUserReplies(html: string, options: Parameters<typeof parseYaohuoUserRepliesDocument>[1]) {
  return parseYaohuoUserRepliesDocument(parseHtml(html), options);
}

it('reads only the current topic reply counter when a title or an author is numeric', () => {
  const row = '<div class="listdata"><a href="/bbs-42.html">2026</a><a href="/bbs/userinfo.aspx?touserid=7">13579</a>';
  const replies = (body: string) => parseYaohuoListHtml(row + body + '</div>').items[0].replyCount;
  expect(replies('')).toBeUndefined();
  expect(replies('<a href="/bbs/book_re.aspx?id=43">17</a>')).toBeUndefined();
  expect(replies('<a href="/bbs/book_re.aspx?id=42">0</a>')).toBe(0);
});

it.each(['modern', 'legacy'])('retains floorless %s profile replies repeated on different dates', (layout) => {
  const row = (date: string) =>
    layout === 'modern'
      ? `<div class="reply-item"><div class="reply-item-header">火友 (7)</div><div class="reply-content">谢谢分享</div>
           <div class="reply-meta"><span class="reply-date">${date}</span><a href="/bbs-42.html">查看</a></div></div>`
      : `<div class="line1">火友 (7) 谢谢分享 ${date} <a href="/bbs-42.html">查看</a></div>`;
  const first = row('2026-12-10 08:00');
  const second = row('2026-12-11 09:00');
  const activities = parseUserReplies(first + second + first, { id: '7', username: '火友' });
  expect(activities.map((item) => item.createdAt)).toEqual(['2026-12-10T00:00:00.000Z', '2026-12-11T01:00:00.000Z']);
});

describe('yaohuo reply parsing', () => {
  it('reads the original controls before the bare text of an older reply row', () => {
    const header = '[2楼]<a class="replyicon" href="/bbs/book_re.aspx?id=123&amp;reply=2">回</a>';
    const del = '<a href="/bbs/book_re_del.aspx?action=go&amp;id=123&amp;reid=8&amp;classid=177">删</a>';
    const author = '<a href="/bbs/userinfo.aspx?touserid=7">作者</a>';
    const parse = (inside: string) =>
      parseReplies('<div class="line1" data-reid="8">' + header + inside + author + '</div>', {
        url: 'https://www.yaohuo.me/bbs-123.html'
      }).items[0];
    expect(parse(del + '普通回复')).toMatchObject({ canDelete: true, deletePath: expect.stringContaining('reid=8') });
    expect(parse('普通回复里引用的链接' + del)?.canDelete).toBeUndefined();
  });
  it('reads topic dates only from listing and opening post metadata', () => {
    const title = '活动截止 2025-09-18 15:00';
    const link = `<a href="/bbs-12.html">${title}</a>`;
    const row = `<div class="listdata">${link}/火友/阅12</div>`;
    const opening = `<div class="content"><div class="Postinfo">[标题] ${title} (阅12)</div><div class="bbscontent">往期活动 [时间] 2024-01-31 10:00</div></div>`;
    const summary = (markup: string) => parseYaohuoListHtml(markup).items[0];
    const profile = (markup: string) => parseUserProfile(markup, { id: '7', username: '火友' }).topics[0];
    const topic = (markup: string) => parseYaohuoTopicHtml(markup, { id: '12' });
    for (const item of [summary(row), profile(row), topic(opening)]) {
      expect(item.createdAt).toBe('');
      expect(item.lastReplyAt).toBeUndefined();
    }
    const datedRow = row.replace('阅12', '阅12/2026-03-01 10:00');
    const datedOpening = opening.replace('(阅12)', '(阅12) [时间] 2026-03-01 10:00');
    for (const item of [summary(datedRow), profile(datedRow), topic(datedOpening)]) {
      expect(item.createdAt).toBe('2026-03-01T02:00:00.000Z');
    }
  });

  it('retains view words, floor references and user numbers inside the actual reply text', () => {
    const reply = parseUserReplies(
      '<div class="line1"><a href="/userinfo-7.html">火友</a> (7) <span>#71</span> 请查看 <b>#42</b> 的说明 (7) 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div>',
      { id: '7', username: '火友' }
    )[0];
    expect(reply).toMatchObject({ floor: 71, excerpt: '请查看 #42 的说明 (7)', topicId: '66' });
  });

  it('keeps dates cited in profile reply text while reading its trailing activity timestamp', () => {
    const cited = '活动在 2025-09-18 15:00 截止。';
    const row = (date: string) =>
      `<div class="line1">火友 (7) #2 ${cited} ${date} <a href="/bbs-66.html">查看</a></div>`;
    const read = (date: string) => parseUserReplies(row(date), { id: '7', username: '火友' })[0];
    expect(read('2026-03-01 10:00')).toMatchObject({ excerpt: cited, createdAt: '2026-03-01T02:00:00.000Z' });
    expect(read('').excerpt).toBe(cited);
    expect(read('').createdAt).toBeUndefined();
  });

  it('keeps a structured reply undated if the only timestamp is inside quoted reply content', () => {
    const reply = parseReplies(
      '<div class="list-reply" data-floor="2"><span class="retext">原记录 <blockquote><span class="retime">2025-09-18 15:00</span></blockquote></span><span class="renick">火友</span></div>'
    ).items[0];
    expect(reply.createdAt).toBe('');
    expect(reply.contentHtml).toContain('2025-09-18 15:00');
  });

  it('keeps undated list, compact and profile topics without a synthetic timestamp', () => {
    const link = '<a href="/bbs-12.html?classid=177">Topic</a>';
    const row = `<div class="listdata">${link}<span class="post-time">时间待定</span></div>`;
    const standard = parseYaohuoListHtml(row).items[0];
    const compact = parseYaohuoListHtml(`<div class="list">${link}</div>`).items[0];
    const profile = parseUserProfile(row, { id: '7', username: 'Alice' }).topics[0];
    const detail = parseYaohuoTopicHtml('<title>Topic</title><div class="bbscontent">Body</div>', { id: '12' });
    for (const topic of [standard, compact, profile, detail]) {
      expect(topic.createdAt).toBe('');
      expect(topic.lastReplyAt).toBeUndefined();
    }
    expect(standard.displayTimeText).toBe('时间待定');
  });

  it('keeps literal HTML and repeated escapes in parsed list and reply excerpts', () => {
    const literal = '&amp;#32; &lt;x&gt;';
    const list = parseYaohuoListHtml(
      '<div class="listdata"><a href="/bbs-1.html">sample</a><span>' + literal + '</span></div>'
    );
    expect(list.items[0].excerpt).toContain('&#32; <x>');
    const replies = parseUserReplies(
      '<div class="listdata">1 <a href="/bbs-1.html">查看</a><span>' + literal + '</span></div>',
      { id: '1' }
    );
    expect(replies[0].excerpt).toBe('&#32; <x>');
    expect(replies[0].floor).toBeUndefined();
  });
  it.each(['ordinary outside divs', 'outside vote', 'outside floor link'])(
    'parses deep %s with bounded work while keeping body and poll navigation semantics',
    (layout) => {
      const depth = 512;
      const base = '<title>sample</title><section><div class="bbscontent">ordinary body</div></section>';
      const content =
        layout === 'ordinary outside divs'
          ? '<div>'.repeat(depth) + 'ordinary other' + '</div>'.repeat(depth)
          : '<span>'.repeat(depth) +
            (layout === 'outside vote'
              ? '<div class="vote-container"><div class="vote-option-row"><button class="vote-button" data-id="42" data-vid="1"></button><span class="vote-option-text">A</span></div></div>'
              : '<a href="/bbs/book_re.aspx?id=42&amp;tofloor=12">12楼</a>') +
            '</span>'.repeat(depth);
      const { result } = withHtmlWorkBudget(depth * 256 + 10000, () =>
        parseYaohuoTopicHtml(base + '<section>' + content + '</section>', { id: '42' })
      );
      expect(result.contentHtml).toBe('ordinary body');
      if (layout === 'outside vote')
        expect(result.polls?.[0].options).toEqual([{ id: '1', label: 'A', selected: false }]);
      if (layout === 'outside floor link') expect(result.replyWatermark).toBe(12);
    }
  );

  it('normalizes adjacent attachment blocks without processing already consumed siblings', () => {
    const detail = parseYaohuoTopicHtml(
      '<title>sample</title><div class="bbscontent">before<div class="attachment"><a href="/bbs/download.aspx?id=1">first</a></div><div class="attachment"><a href="/bbs/download.aspx?id=2">second</a></div>after</div>',
      { id: '42' }
    );
    expectIncludes(detail.contentHtml, 'before', 'after');
    expect(parseHtml(detail.contentHtml).querySelectorAll('.forum-attachment')).toHaveLength(2);
    expect(
      parseHtml(detail.contentHtml)
        .querySelectorAll('a')
        .map((node) => node.getAttribute('href'))
    ).toEqual(['https://www.yaohuo.me/bbs/download.aspx?id=1', 'https://www.yaohuo.me/bbs/download.aspx?id=2']);
  });
  it('removes repeated loaded poll copies in one phase while retaining the original poll and ordinary body', () => {
    const width = 512;
    const vote =
      '<div class="vote-container"><div class="vote-option-row"><button class="vote-button" data-id="42" data-vid="1"></button><span class="vote-option-text">A</span></div></div>';
    const html =
      '<title>sample</title><section><div class="bbscontent">body' + vote.repeat(width) + '</div></section>' + vote;
    const { result } = withHtmlWorkBudget(width * 700 + 10000, () => parseYaohuoTopicHtml(html, { id: '42' }));
    expect(result.contentHtml).toBe('body');
    expect(result.polls).toHaveLength(1);
    expect(result.polls?.[0].options).toEqual([{ id: '1', label: 'A', selected: false }]);
  });
  it('retains nested nonmatching poll containers without serializing every ancestor subtree', () => {
    const depth = 512;
    const vote =
      '<div class="vote-container"><div class="vote-option-row"><button class="vote-button" data-id="42" data-vid="1"></button><span class="vote-option-text">A</span></div></div>';
    const html =
      '<title>sample</title><section><div class="bbscontent">body' +
      '<div class="vote-container">'.repeat(depth) +
      'ordinary body' +
      '</div>'.repeat(depth) +
      '</div></section>' +
      vote;
    const { result } = withHtmlWorkBudget(depth * 700 + 10000, () => parseYaohuoTopicHtml(html, { id: '42' }));
    expect(parseHtml(result.contentHtml).textContent).toBe('bodyordinary body');
    expect(result.polls).toHaveLength(1);
    expect(result.polls?.[0].options).toEqual([{ id: '1', label: 'A', selected: false }]);
  });
  it('keeps reply totals distinct from origin floor evidence', () => {
    const onlyCount = parseYaohuoTopicHtml(
      '<div class="bbscontent">body</div><a href="/bbs/book_re.aspx?id=42">更多回帖(8)</a>',
      { id: '42' }
    );
    expect(onlyCount.replyCount).toBe(8);
    expect(onlyCount.replyWatermark).toBeUndefined();
    const withFloor = parseYaohuoTopicHtml(
      '<div class="bbscontent">body</div><span class="reother"><a href="/bbs/book_re.aspx?id=42&amp;tofloor=12">12楼</a></span>',
      { id: '42' }
    );
    expect(withFloor.replyWatermark).toBe(12);
    const authored = parseYaohuoTopicHtml(
      '<div class="bbscontent"><a href="/bbs/book_re.aspx?id=42&amp;tofloor=999">quoted link</a></div><a href="/bbs/book_re.aspx?id=99&amp;tofloor=888">other topic</a>',
      { id: '42' }
    );
    expect(authored.replyWatermark).toBeUndefined();
  });
  it('keeps external download blocks in document order without duplicating nested or main content', () => {
    const downloads = Array.from(
      { length: 64 },
      (_, index) => `<div><p>下载 ${index}<a href="https://pan.example.com/${index}">资源 ${index}</a></p></div>`
    ).join('');
    const detail = parseYaohuoTopicHtml(
      `<div><p>ancestor-only text</p><section><div class="bbscontent"><p>主楼下载</p></div></section></div>
       <section>${downloads}</section><div class="footer">下载 footer-only text</div>`,
      { id: '1' }
    );
    const content = parseHtml(detail.contentHtml);
    expect(content.querySelectorAll('a').map((link) => link.getAttribute('href'))).toEqual(
      Array.from({ length: 64 }, (_, index) => `https://pan.example.com/${index}`)
    );
    expect(detail.contentHtml.match(/主楼下载/g)).toHaveLength(1);
    expectExcludes(detail.contentHtml, 'ancestor-only text', 'footer-only text');
  });

  it('trims large empty article edges and attachment gaps with one bulk update per parent', () => {
    const setContent = vi.spyOn(HTMLElement.prototype, 'set_content');
    try {
      const detail = parseYaohuoTopicHtml(
        `<div class="content"><div class="bbscontent">${'<br>'.repeat(200)}<p>first</p><br><p>second</p><section><br><p>nested</p>${'<br>'.repeat(200)}<div class="attachment"><a href="/bbs/download.aspx?id=1">download</a></div><br><p>after</p><br></section>${'<br>'.repeat(200)}</div></div>`,
        { id: '1' }
      );
      expect(detail.contentHtml).toMatch(/^<p>first<\/p><br><p>second<\/p>/);
      expectIncludes(detail.contentHtml, '<p>nested</p><div class="forum-attachment">', '<p>after</p>');
      expect(detail.contentHtml).not.toMatch(/<br>$/);
      const updates = setContent.mock.calls.filter(([nodes]) => Array.isArray(nodes));
      expect(updates).toHaveLength(2);
      for (const [nodes] of updates) {
        if (!Array.isArray(nodes)) throw new Error('Expected bulk child update');
        expect(nodes.every((node) => node.parentNode?.childNodes.includes(node))).toBe(true);
      }
    } finally {
      setContent.mockRestore();
    }
  });

  it('summarizes invalid list candidates and source replies with synthesized floors', () => {
    const list = parseYaohuoListHtml('<div class="listdata">broken row</div>');
    const replies = parseReplies('<div class="line1">reply <a href="/userinfo.aspx?touserid=1">bob</a></div>');
    const repeated = parseYaohuoListHtml(
      `
      <div class="listdata"><a href="/bbs-1.html">topic</a>/author/阅1/2026-07-10 10:00</div>
      <a href="?page=1">下一页</a>
    `,
      { page: 1 }
    );

    expect(sourceDiagnosticSummary(list)).toMatchObject({
      parserVariant: 'html-list',
      candidateCount: 1,
      validCount: 0,
      droppedCount: 1,
      isParseEmpty: true
    });
    expect(sourceDiagnosticSummary(replies)).toMatchObject({
      parserVariant: 'html-replies',
      candidateCount: 1,
      validCount: 1,
      missingFloorCount: 1
    });
    expect(sourceDiagnosticSummary(repeated)).toMatchObject({ hasRepeatedCursor: true });
  });

  it('marks only replies with the original own-delete link as deletable', () => {
    const replies = parseReplies(
      `
      <div class="reline list-reply" data-floor="3">
        [<span class="floornumber">3</span><span>楼</span>]
        <span class="user-remanage">[
          <a class='delete-myfloor' href="/bbs/Book_re_del.aspx?action=go&amp;siteid=1000&amp;classid=177&amp;lpage=1&amp;page=1&amp;reid=17080475&amp;id=798458">删</a>]
        </span>
        <span class="renick"><a href="/bbs/userinfo.aspx?touserid=45245">流金岁月</a></span>
        <span class="retime">2026-06-30 21:30</span>
        <span class="retext">谢谢</span>
      </div>
      <div class="reline list-reply" data-floor="4">
        [<span class="floornumber">4</span><span>楼</span>]
        <span class="renick"><a href="/bbs/userinfo.aspx?touserid=99">别人</a></span>
        <span class="retime">2026-06-30 21:31</span>
        <span class="retext">普通回复</span>
      </div>
    `,
      { url: 'https://www.yaohuo.me/bbs-798458.html' }
    );

    expect(replies.items[0]).toMatchObject({
      author: '流金岁月',
      authorId: '45245',
      floor: 3,
      canDelete: true,
      deletePath: '/bbs/Book_re_del.aspx?action=go&siteid=1000&classid=177&lpage=1&page=1&reid=17080475&id=798458'
    });
    expect(replies.items[0]).not.toHaveProperty('commentId');
    expect(replies.items[1]).toMatchObject({
      author: '别人',
      authorId: '99',
      floor: 4
    });
    expect(replies.items[1].canDelete).toBeUndefined();
    expect(replies.items[1].deletePath).toBeUndefined();
  });

  it('keeps quoted rows inside the reply when class names are separated by a non-breaking space', () => {
    const { items } = parseReplies(
      '<div class="recontent"><div class="line1" data-floor="1">' +
        '<span class="renick"><a href="/bbs/userinfo.aspx?touserid=2">Alice</a></span>' +
        '<div class="other&nbsp;retext">正文<div class="line2" data-floor="2">引用</div></div></div></div>'
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ author: 'Alice', floor: 1, contentHtml: expect.stringMatching(/正文.*引用/) });
  });

  it('never takes reply actions from authored text or a quote, even before the real action area', () => {
    const marker = '<a class="delete-myfloor" href="#example">示例</a>';
    const body =
      '<div class="post-content"><span class="retext">' +
      marker +
      '<blockquote>' +
      marker +
      '</blockquote></span></div>';
    const admin =
      '<div class="admin-actions"><a href="/bbs/book_re_del.aspx?action=go&amp;id=123&amp;reid=8&amp;classid=177">删</a></div>';
    const row = (content: string) =>
      '<div class="recontent"><div class="forum-container"><div class="forum-post" data-floor="2">' +
      content +
      '</div></div></div>';
    const options = { url: 'https://www.yaohuo.me/bbs-123.html' };
    const normalize = vi.spyOn(actionRequest, 'normalizeYaohuoReplyDeletePath');
    try {
      expect(parseReplies(row(body), options).items[0]).not.toHaveProperty('canDelete');
      const quoted = `<blockquote>${admin}</blockquote>${admin.replace('admin-actions', 'admin-actions retext')}`;
      expect(parseReplies(row(quoted), options).items[0]).not.toHaveProperty('canDelete');
      expect(parseReplies(`<div class="retext">${row(admin)}</div>`, options).items).toEqual([]);
      expect(normalize).not.toHaveBeenCalled();
      expect(parseReplies(row(body + admin), options).items[0]).toMatchObject({
        canDelete: true,
        deletePath: '/bbs/book_re_del.aspx?action=go&id=123&reid=8&classid=177'
      });
    } finally {
      normalize.mockRestore();
    }
  });

  it.each([
    ['another topic', '124', '8', '2'],
    ['another reply id', '123', '9', '2'],
    ['inconsistent floor metadata', '123', '8', '3']
  ])('withholds a row action for %s', (_reason, topicId, replyId, replyFloor) => {
    const reply = parseReplies(
      `<div class="list-reply" data-floor="2" data-reid="8">
        <span class="user-remanage"><a href="/bbs/book_re_del.aspx?action=go&amp;id=${topicId}&amp;reid=${replyId}&amp;classid=177">删</a></span>
        <a class="replyicon" href="/bbs/book_re.aspx?id=123&amp;reply=${replyFloor}">回</a>
        <span class="retext">普通回复</span></div>`,
      { url: 'https://www.yaohuo.me/bbs-123.html' }
    ).items[0];
    expect(reply).not.toHaveProperty('canDelete');
    expect(reply).not.toHaveProperty('deletePath');
  });

  it('bounds ancestor lookups for nested floor links and keeps the real reply target', () => {
    const depth = 128;
    const link = '<a href="/bbs/book_re.aspx?id=42&amp;tofloor=1">1楼</a>';
    const links = '<span>'.repeat(depth) + link.repeat(depth) + '</span>'.repeat(depth);
    const root = parseHtml(
      `<div class="recontent"><div class="forum-container"><div class="forum-post" data-floor="13">
        <div class="post-content">
          ${links}
          <blockquote><span class="reother">${link}</span></blockquote>
          <span class="retext"><span class="replay-other">${link}</span></span>
          <span class="reother">回复<a href="/bbs/book_re.aspx?id=42&amp;tofloor=12">12楼</a></span>
          <span class="recolon">:</span>正文
        </div>
      </div></div></div>`
    );
    const { result } = withHtmlWorkBudget(depth * 512, () => parseYaohuoRepliesDocument(root), root);
    expect(result.items[0]).toMatchObject({ floor: 13, replyTarget: { floor: 12 } });
    expectIncludes(result.items[0].contentHtml, '1楼', '正文');
    expectExcludes(result.items[0].contentHtml, '12楼');
  });

  it('sorts Yaohuo windows by floor and preserves reply targets', () => {
    const replies = parseReplies(
      `
      <div class="list-reply line1" id="floor-90" data-floor="90">
        [<span class="floornumber">90</span><span>楼</span>]
        [<a class="replyicon" href="/bbs/book_re.aspx?reply=90&amp;touserid=1000">回</a>]
        <span class="reother">回复<a href="/bbs/book_re.aspx?classid=177&amp;id=1560939&amp;tofloor=88&amp;page=16#floor-88">88楼</a></span>
        <span class="recolon">:</span>
        <span class="retext">阿根廷当然赢，但能赢几个是不确定的</span>
        <span class="renick"><a href="/bbs/userinfo.aspx?touserid=1000">Clover</a></span>
        <span class="retime">07-03 13:46</span>
      </div>
      <div class="list-reply line2" id="floor-88" data-floor="88">
        [<span class="floornumber">88</span><span>楼</span>]
        <span class="retext">阿根廷没问题。</span>
        <span class="renick"><a href="/bbs/userinfo.aspx?touserid=45245">流金岁月</a></span>
        <span class="retime">07-03 13:45</span>
      </div>
      `,
      {
        page: 16,
        url: 'https://www.yaohuo.me/bbs/book_re.aspx?classid=177&id=1560939&page=16'
      }
    );

    expect(replies.items.map(({ floor }) => floor)).toEqual([88, 90]);
    expect(replies.items.find(({ floor }) => floor === 90)).toMatchObject({
      floor: 90,
      replyTarget: {
        floor: 88,
        author: {
          id: '45245',
          name: '流金岁月',
          url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=45245'
        }
      }
    });

    const crossPage = parseReplies(
      `
      <div class="list-reply line1" id="floor-61" data-floor="61">
        <span class="reother">回复<a href="/bbs/book_re.aspx?id=1560939&amp;tofloor=30">30楼</a></span>
        <span class="retext">跨页回复</span>
        <span class="renick"><a href="/bbs/userinfo.aspx?touserid=1000">Clover</a></span>
      </div>
      `,
      { page: 17, url: 'https://www.yaohuo.me/bbs/book_re.aspx?id=1560939&page=17' }
    );
    expect(crossPage.items[0]).toMatchObject({ replyTarget: { floor: 30 } });
    expect(crossPage.items[0]?.replyTarget?.author).toBeUndefined();
  });

  it('does not duplicate user reply rows when the page wraps replies in outer divs', () => {
    const replies = parseUserReplies(
      `
      <div>
        <div>火友 (7) #71 妖火回复内容。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div>
      </div>
      <div>
        <div>火友 (7) #70 另一条回复。 2026-05-19 09:10 <a href="/bbs-66.html">查看</a></div>
      </div>
    `,
      { id: '7', username: '火友' }
    );

    expect(replies).toHaveLength(2);
    expect(replies.map((reply) => reply.id)).toEqual(['66:71', '66:70']);
  });

  it('keeps the same reply identity on overlapping pages with relative timestamps', () => {
    const now = Date.parse('2026-12-04T08:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const row = '<div>火友 (7) #71 妖火回复内容。 3分钟前 <a href="/bbs-66.html">查看</a></div>';
    const user = { id: '7', username: '火友' };
    try {
      const first = parseUserReplies(row, user)[0];
      clock.mockReturnValue(now + 5000);
      const second = parseUserReplies(row, user)[0];
      expect(first).toMatchObject({ floor: 71, createdAt: '2026-12-04T07:57:00.000Z' });
      expect(second).toMatchObject({ id: first.id, createdAt: '2026-12-04T07:57:05.000Z', topicUrl: first.topicUrl });
    } finally {
      clock.mockRestore();
    }
  });

  it('drops the link-only duplicate of a relative-time reply when the clock advances between rows', () => {
    let now = Date.parse('2026-12-04T08:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now++);
    try {
      const replies = parseUserReplies(
        `<div>火友 3分钟前 <a href="/bbs-66.html">查看</a></div>
         <div>火友 (7) #71 妖火回复内容。 3分钟前 <a href="/bbs-66.html">查看</a></div>`,
        { id: '7', username: '火友' }
      );
      expect(replies).toMatchObject([{ floor: 71, excerpt: '妖火回复内容。' }]);
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds work for nested legacy rows and keeps only rows with one topic link', () => {
    const depth = 256;
    const root = parseHtml(
      '<div class="line1">'.repeat(depth) +
        '<div class="line1">火友 #2 正文 <a href="/bbs-7.html">查看</a></div>' +
        '<div class="line2">火友 #1 另一条 <a href="/bbs-8.html">查看</a></div>' +
        '</div>'.repeat(depth)
    );
    const { result } = withHtmlWorkBudget(depth * 64, () =>
      parseYaohuoUserRepliesDocument(root, { id: '42', username: '火友' })
    );
    expect(result.map((reply) => reply.id)).toEqual(['7:2', '8:1']);
    expect(sourceDiagnosticSummary(result)).toMatchObject({ candidateCount: 2, validCount: 2 });
  });

  it('ignores outer containers that wrap multiple user reply rows', () => {
    const replies = parseUserReplies(
      `
      <div>
        <div>火友 (7) #71 妖火回复内容。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div>
        <div>火友 (7) #70 另一条回复。 2026-05-19 09:10 <a href="/bbs-66.html">查看</a></div>
      </div>
    `,
      { id: '7', username: '火友' }
    );

    expect(replies).toHaveLength(2);
    expect(replies.map((reply) => reply.floor)).toEqual([71, 70]);
    expect(replies[0].excerpt).toBe('妖火回复内容。');
    expect(replies[1].excerpt).toBe('另一条回复。');
  });

  it.each([false, true])(
    'drops link-only duplicate blocks regardless of document order (link first: %s)',
    (linkFirst) => {
      const full = '<div>火友 (7) #71 阿根廷没问题。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div>';
      const link = '<div>火友 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div>';
      const replies = parseUserReplies((linkFirst ? [link, full] : [full, link]).join(''), {
        id: '7',
        username: '火友'
      });

      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({
        floor: 71,
        excerpt: '阿根廷没问题。'
      });
    }
  );

  it.each([
    { label: 'short content', prefix: '' },
    { label: 'the same truncated excerpt', prefix: '相同的长正文前缀'.repeat(30) }
  ])('keeps distinct floorless replies in the same minute with $label', ({ prefix }) => {
    const rows = ['第一条说明', '第二条补充'].map(
      (content, index) =>
        `<div class="line${index + 1}">火友 (7) ${prefix}${content} 2026-09-20 10:30 <a href="/bbs-66.html">查看</a></div>`
    );
    const replies = parseUserReplies(rows.join(''), { id: '7', username: '火友' });
    expect(replies).toHaveLength(2);
    expect(new Set(replies.map((reply) => reply.id)).size).toBe(2);
    expect(replies.every((reply) => reply.excerpt && reply.createdAt && !reply.floor)).toBe(true);
    const reversed = parseUserReplies([...rows].reverse().join(''), { id: '7', username: '火友' });
    expect(reversed.map((reply) => reply.id)).toEqual(replies.map((reply) => reply.id).reverse());
  });

  it('keeps yaohuo user topic and reply display times identical to the source text', () => {
    const profile = parseUserProfile(
      `
      <div class="content">昵称:火友<br/>贴子(1).回复(1)</div>
      <div class="listdata"><a href="/bbs-66.html?classid=177">妖火主题</a>/火友/阅1/2026-05-20 10:30</div>
    `,
      { id: '7', username: '火友' }
    );
    const replies = parseUserReplies(
      `
      <div>火友 (7) #71 阿根廷没问题。 2026-05-20 10:30 <a href="/bbs-66.html">查看</a></div>
    `,
      { id: '7', username: '火友' }
    );

    expect(profile.topics[0]).toMatchObject({
      displayTimeText: '2026-05-20 10:30'
    });
    expect(replies[0]).toMatchObject({
      createdAt: '2026-05-20T02:30:00.000Z',
      displayTimeText: '2026-05-20 10:30'
    });
  });

  it('preserves explicit zero statistics for a new Yaohuo user', () => {
    const profile = parseUserProfile(
      `
      <div class="content">昵称:新用户<br/>贴子(0).回复(0)</div>
    `,
      { id: '7', username: '新用户' }
    );

    expect(profile).toMatchObject({ topicCount: 0, replyCount: 0, postCount: 0 });
  });

  it.each(['今天不下雨', '昨天', '动态规划', '人气王', '留言板'])('keeps the dedicated profile nickname %s', (name) => {
    const profile = parseUserProfile(`<div class="uinfo-nickname">${name}</div>`, { id: '7' });
    expect(profile).toMatchObject({ id: '7', username: name, displayName: name });
  });

  it('prefers a labeled username over page text and rejects a generic activity heading as a name', () => {
    const markup = '<div>昵称:旧称</div><strong class="username">动态规划</strong><h1>查看更多动态</h1>';
    expect(parseUserProfile(markup, { id: '7' }).displayName).toBe('动态规划');
    expect(parseUserProfile('<h1>查看更多动态</h1>', { id: '7' }).displayName).toBe('7');
  });

  it('uses the current profile nickname for user identity and authored replies', () => {
    const profile = parseUserProfile(
      `
      <div class="uinfo-page"><div class="uinfo-profile"><div class="uinfo-nickname">火友</div></div>
        <div class="uinfo-stat posts"><div class="uinfo-stat-inner"><div class="uinfo-text">
          <div class="label">帖子</div><div class="value">3</div>
        </div></div></div>
        <div class="uinfo-stat replies"><div class="uinfo-stat-inner"><div class="uinfo-text">
          <div class="label">回复</div><div class="value">8</div>
        </div></div></div>
        <div class="uinfo-stat level"><div class="uinfo-stat-inner"><div class="uinfo-text">
          <div class="value">2<span class="unit">级</span></div><div class="label">等级</div>
        </div></div></div>
        <div class="uinfo-stat reg"><div class="uinfo-stat-inner"><div class="uinfo-text">
          <div class="value">1<span class="unit">年</span></div><div class="label">注册时长</div>
        </div></div></div>
      </div>
    `,
      { id: '7', username: '7' }
    );

    expect(profile).toMatchObject({
      id: '7',
      username: '火友',
      displayName: '火友',
      topicCount: 3,
      replyCount: 8,
      postCount: 11,
      levelLabel: '2级'
    });
    expect(sourceDiagnosticSummary(profile)).toMatchObject({ validCount: 1, isParseEmpty: false });
    const replies = parseUserReplies(
      '<div class="line1">火友 (7) #2 回帖正文 2026-10-09 12:00 <a href="/bbs-66.html">查看</a></div>',
      { id: profile.id, username: profile.displayName }
    );
    expect(replies[0]).toMatchObject({ author: '火友', excerpt: '回帖正文' });
  });

  it('parses modern DIV.reply-item user replies with nested meta links, body links, and duplicate rows', () => {
    const rowHtml = (floor: number, content: string, topicId: string, date: string) => `
      <div class="reply-item">
        <div class="reply-item-header">火友 (25933) #${floor}</div>
        <div class="reply-content retext">${content}</div>
        <div class="reply-meta">
          <span class="reply-date">${date}</span>
          <a class="reply-view-link" href="/bbs-${topicId}.html">查看</a>
        </div>
      </div>
    `;
    const html = `
      <div class="reply-card">
        ${rowHtml(18, '第一条回复 <a href="/bbs-999.html">引用原帖</a>', '1615469', '2026-12-07 18:10')}
        ${rowHtml(18, '第一条回复 <a href="/bbs-999.html">引用原帖</a>', '1615469', '2026-12-07 18:10')}
        ${rowHtml(5, '第二条回复', '1615470', '2026-12-07 17:05')}
        <div class="reply-item">
          <div class="reply-item-header">他人 (99999) #1</div>
          <div class="reply-content retext">不应归属他人</div>
          <div class="reply-meta"><span class="reply-date">2026-12-07 16:00</span><a class="reply-view-link" href="/bbs-1615471.html">查看</a></div>
        </div>
        <div class="reply-item">
          <div class="reply-item-header">火友 (99999) #2</div>
          <div class="reply-content retext">同名不同ID不应归属本人</div>
          <div class="reply-meta"><span class="reply-date">2026-12-07 16:01</span><a class="reply-view-link" href="/bbs-1615472.html">查看</a></div>
        </div>
      </div>
    `;
    const replies = parseUserReplies(html, { id: '25933', username: '火友' });
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({
      id: '1615469:18',
      topicId: '1615469',
      floor: 18,
      excerpt: '第一条回复 引用原帖',
      displayTimeText: '2026-12-07 18:10',
      createdAt: '2026-12-07T10:10:00.000Z'
    });
    expect(replies[1]).toMatchObject({
      id: '1615470:5',
      topicId: '1615470',
      floor: 5,
      excerpt: '第二条回复',
      displayTimeText: '2026-12-07 17:05'
    });
  });

  it('extracts .uinfo-avatar-img from Yaohuo user profiles', () => {
    const profile = parseUserProfile(
      '<div class="uinfo-page"><img class="uinfo-avatar-img" src="/album/upload/25933.jpg"><div class="uinfo-nickname">火友</div></div>',
      { id: '25933' }
    );
    expect(profile.avatar).toBe('https://www.yaohuo.me/album/upload/25933.jpg');
  });
});
it.each([true, false])(
  'stops at a structural footer or reply boundary in a Yaohuo opening with markers %s',
  (marked) => {
    const content =
      '<div class="bbscontent">' + (marked ? '<!--listS-->主楼<!--listE-->' : '主楼') + '</div><p>紧邻原文</p>';
    for (const boundary of [
      '<footer>站点说明</footer>',
      '<div class="recontent"><p>其他人回复</p></div>',
      '<section class="other recontent selected"><p>其他人回复</p></section>',
      '<form><label>表单内容</label></form>'
    ]) {
      const detail = parseYaohuoTopicHtml('<title>标题</title>' + content + boundary + '<p>旁注</p>', { id: '42' });
      expect(detail.contentHtml).toContain('紧邻原文');
      expect(detail.contentHtml).not.toMatch(/站点说明|其他人回复|表单内容|旁注/);
    }
  }
);

it('does not recover a download link inside another reader’s reply as an opening attachment', () => {
  const detail = parseYaohuoTopicHtml(
    '<section><div class="bbscontent">主楼</div></section><div><div class="recontent"><p><a href="/file">他人下载</a></p></div></div><p>下载页脚</p>',
    { id: '42' }
  );
  expect(detail.contentHtml).toContain('主楼');
  expect(detail.contentHtml).not.toMatch(/他人下载|下载页脚/);
});
