import { parseHtml } from '@/domain/forum/html';
import type { FeedResponse, TopicDetail } from '@/domain/forum/models';
import { parseYaohuoListDocument } from '@/sources/yaohuo/feedParser';
import { ensureYaohuoHtmlLoggedIn } from '@/sources/yaohuo/sessionParser';
import { parseYaohuoTopicDocument } from '@/sources/yaohuo/topicParser';

export function parseYaohuoListHtml(
  html: string,
  options: Parameters<typeof parseYaohuoListDocument>[2] & { url?: string } = {}
): FeedResponse {
  ensureYaohuoHtmlLoggedIn(html, options.url);
  return parseYaohuoListDocument(parseHtml(html), html, options);
}

export function parseYaohuoTopicHtml(html: string, location: { id: string; url?: string }): TopicDetail {
  ensureYaohuoHtmlLoggedIn(html, location.url);
  return parseYaohuoTopicDocument(parseHtml(html), html, location);
}

export function yaohuoOpeningPageHtml(
  page: number,
  body: string,
  id = '1622471',
  {
    placement = 'inside',
    board = '201',
    listPage = '1',
    total = 2
  }: {
    placement?: 'inside' | 'following';
    board?: string;
    listPage?: string;
    total?: number;
  } = {}
) {
  const path = `/bbs/book_view.aspx?siteid=1000&amp;classid=${board}&amp;lpage=${listPage}&amp;id=${id}`;
  const attachment = '<div class="attachment"><a href="/bbs/download.aspx?id=9">下载附件</a></div>';
  return `<body><div class="content" id="book-view-content">
    <div class="Postinfo"><span>[标题]</span>分段正文</div><div class="dashed"></div>
    <div class="bbscontent"><!--listS-->${body}<br/><!--listE-->
      <div id="KL_show_next_list" style="display:none"></div>
      ${placement === 'inside' ? attachment : ''}
    </div>${placement === 'following' ? attachment : ''}</div>
    <div class="btBox"><div class="bt1"><a id="KL_loadmore" href="javascript:;"
      onclick="KL_show_next('${total}','32767','${page}','${path}','vpage')"><span id="KL_show_loadimg"></span>
      <span id="KL_show_tip">加载更多(${page}/${total})</span></a></div></div>
    <div class="tipmini"></div><div class="louzhuxinxi subtitle">
      <a href="/bbs/book_re.aspx?id=${id}&amp;classid=${board}">更多回帖(2)</a>
    </div></body>`;
}
