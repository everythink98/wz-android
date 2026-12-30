import { YAOHUO_URL } from './sourceUrls';
import type { TopicEditContext } from './topicComposer';
import type { YaohuoTopicPage } from './models';
export type { YaohuoTopicPage } from './models';

const routes = { manage: '/bbs/Book_View_admin.aspx', edit: '/bbs/book_view_mod.aspx' };

const managementLabels = {
  end: '结束帖子',
  del: '删除帖子'
} as const;

export type YaohuoManagementAction = {
  kind: keyof typeof managementLabels;
  label: string;
  url: string;
};

function matchingQuery(url: URL, expected: URLSearchParams) {
  return (
    [...expected].length === [...url.searchParams].length &&
    [...expected].every(([key, value]) => url.searchParams.get(key) === value)
  );
}

export function yaohuoTopicPageUrl({ mode, topicId, categoryId, page }: YaohuoTopicPage) {
  // Direct edit links may omit lpage. Keep the same form target when requesting a password.
  const ids = mode === 'edit' && page === undefined ? [topicId, categoryId] : [topicId, categoryId, page];
  if (!ids.every((value) => value && /^[1-9]\d*$/.test(value))) throw new Error('妖火帖子地址无效');
  const query: Record<string, string> =
    mode === 'manage'
      ? { siteid: '1000', classid: categoryId, id: topicId }
      : { action: 'go', id: topicId, siteid: '1000', classid: categoryId };
  if (page !== undefined) query.lpage = page;
  return YAOHUO_URL + routes[mode] + '?' + new URLSearchParams(query).toString();
}

// Retain only the navigation coordinates. Password redirects and action URLs are never entry points.
export function parseYaohuoTopicPage(
  href: string,
  mode: YaohuoTopicPage['mode'],
  topicId: string
): YaohuoTopicPage | undefined {
  try {
    const url = new URL(href, YAOHUO_URL);
    if (
      url.origin !== YAOHUO_URL ||
      url.username ||
      url.password ||
      url.pathname.toLowerCase() !== routes[mode].toLowerCase()
    )
      return;
    const categoryId = url.searchParams.get('classid') || '';
    const index = url.searchParams.get('lpage');
    if (index === null && mode === 'manage') return;
    const page: YaohuoTopicPage =
      index === null ? { mode: 'edit', topicId, categoryId } : { mode, topicId, categoryId, page: index };
    const expected = new URL(yaohuoTopicPageUrl(page)).searchParams;
    if (!matchingQuery(url, expected)) return;
    return page;
  } catch {
    return;
  }
}

// The two action=go links can take effect on the first GET. Only accept links offered by the owner panel.
export function parseYaohuoManagementAction(
  href: string,
  label: string,
  page: YaohuoTopicPage
): YaohuoManagementAction | undefined {
  if (page.mode !== 'manage') return;
  try {
    const url = new URL(href, yaohuoTopicPageUrl(page));
    if (url.origin !== YAOHUO_URL || url.username || url.password || url.hash) return;
    const kind = (Object.keys(managementLabels) as YaohuoManagementAction['kind'][]).find(
      (name) => url.pathname.toLowerCase() === '/bbs/book_view_' + name + '.aspx'
    );
    if (!kind || managementLabels[kind] !== label) return;
    const expected = new URLSearchParams({
      action: 'go',
      id: page.topicId,
      siteid: '1000',
      classid: page.categoryId,
      lpage: page.page
    });
    if (kind === 'end') expected.set('tops', '2');
    if (matchingQuery(url, expected)) return { kind, label, url: url.href };
  } catch {
    return;
  }
}

export class YaohuoEditPasswordRequired extends Error {
  constructor(readonly page: YaohuoTopicPage) {
    super('妖火要求本人验证密码后再修改帖子');
  }
}

export type YaohuoTopicOperation =
  { kind: 'edit'; page: YaohuoTopicPage } | { kind: 'manage'; page: YaohuoTopicPage; action: YaohuoManagementAction };

export type YaohuoOperationResult =
  | 'not-sent'
  | 'password'
  | 'verification-lost'
  | 'deleted'
  | 'ended'
  | 'unknown'
  | { kind: 'verified-edit'; context: TopicEditContext };
