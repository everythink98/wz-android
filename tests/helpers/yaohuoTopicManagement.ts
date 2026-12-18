import type { YaohuoTopicPage } from '@/domain/forum/yaohuoTopicManagement';

export const managementPage: YaohuoTopicPage = { mode: 'manage', topicId: '123', categoryId: '177', page: '1' };
export const managementUrl = 'https://www.yaohuo.me/bbs/Book_View_admin.aspx?siteid=1000&classid=177&id=123&lpage=1';
export const topicActions = [
  ['修改帖子', 'mod', 'action=go&id=123&siteid=1000&classid=177&lpage=1'],
  ['文字续帖', 'modadd', 'action=go&id=123&siteid=1000&classid=177&lpage=1'],
  ['文件续传', 'addfileadd', 'action=class&siteid=1000&classid=177&id=123&lpage=1'],
  ['附件管理', 'modfile', 'action=go&id=123&siteid=1000&classid=177&lpage=1'],
  ['结束帖子', 'end', 'action=go&tops=2&id=123&siteid=1000&classid=177&lpage=1'],
  ['删除帖子', 'del', 'action=go&id=123&siteid=1000&classid=177&lpage=1']
] as const;

export function managementHtml(actions: readonly (typeof topicActions)[number][] = topicActions) {
  return `<html><head><title>管理帖子</title></head><body>
    <div class="title">管理帖子</div>
    <div class="content"><a href="/bbs-123.html">测试主题</a>
      <a href="/bbs/userinfo.aspx?siteid=1000&amp;touserid=42">楼主</a>
      <a href="/bbs/book_list.aspx?siteid=1000&amp;classid=177&amp;page=1">茶馆</a></div>
    <div class="subtitle">楼主可选择操作</div>
    <div class="content">${actions
      .map(
        ([label, kind, query]) =>
          `[<a href="/bbs/book_view_${kind}.aspx?${query.replaceAll('&', '&amp;')}">${label}</a>]`
      )
      .join(' ')}</div>
    </body></html>`;
}
