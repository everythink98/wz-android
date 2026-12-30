import { elementText, forumNodeText, parseHtml } from '@/domain/forum/html';
import {
  parseYaohuoManagementAction,
  yaohuoTopicPageUrl,
  type YaohuoTopicPage,
  type YaohuoTopicOperation,
  type YaohuoOperationResult
} from '@/domain/forum/yaohuoTopicManagement';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, withRequestBeforeSend, withSingleShotRequest } from '@/platform/network/request';
import { YAOHUO_ACTION_HEADERS } from './actionClient';
import {
  extractYaohuoTopicParts,
  extractYaohuoUserIdFromHref,
  isYaohuoRequestUrl,
  yaohuoBoardFromListLink
} from './protocol';
import { parseYaohuoEditForm, readTopicFormPage, type TopicFormOptions, type TopicFormPage } from './topicForm';
import { parseYaohuoTopicDocument } from './topicParser';
import { yaohuoLoginRequirementReason } from './sessionParser';

export async function loadYaohuoTopicManagement(page: YaohuoTopicPage, authorId: string, options: TopicFormOptions) {
  if (page.mode !== 'manage' || !/^[1-9]\d*$/.test(authorId)) return [];
  const { root } = await readTopicFormPage('manage', yaohuoTopicPageUrl(page), options);
  const sections = root.querySelector('body')?.children ?? [];
  const index = sections.findIndex(
    (node) => node.classList.contains('subtitle') && elementText(node) === '楼主可选择操作'
  );
  const summary = sections[index - 1];
  const panel = sections[index + 1];
  if (index < 1 || !summary?.classList.contains('content') || !panel?.classList.contains('content')) return [];
  const links = summary.children.filter((node) => node.tagName === 'A').map((node) => node.getAttribute('href') || '');
  if (
    links.length !== 3 ||
    extractYaohuoTopicParts(links[0]).id !== page.topicId ||
    extractYaohuoUserIdFromHref(links[1]) !== authorId ||
    yaohuoBoardFromListLink(links[2] || '') !== page.categoryId
  )
    return [];
  const actions = panel.children.flatMap((node) => {
    if (node.tagName !== 'A') return [];
    const action = parseYaohuoManagementAction(node.getAttribute('href') || '', elementText(node), page);
    return action ? [action] : [];
  });
  return actions.filter((action) => actions.filter((other) => other.kind === action.kind).length === 1);
}

export function matchesYaohuoPasswordForm(root: TopicFormPage['root'], url: string) {
  const forms = root.querySelectorAll('form');
  const form = forms[0];
  if (
    forms.length !== 1 ||
    !form ||
    form.getAttribute('method')?.toLowerCase() !== 'post' ||
    elementText(root.querySelector('title')) !== '请输入密码' ||
    form.closest('.bbscontent, .recontent, article, blockquote') ||
    form.hasAttribute('onsubmit')
  )
    return false;
  const fields = form.querySelectorAll('[name]');
  const input = fields[0];
  if (
    fields.length !== 1 ||
    input?.tagName !== 'INPUT' ||
    input.getAttribute('type') !== 'password' ||
    input.getAttribute('name') !== 'needpassword' ||
    input.hasAttribute('disabled')
  )
    return false;
  try {
    const action = form.getAttribute('action');
    return !!action && new URL(action, url).href === url;
  } catch {
    return false;
  }
}

function isDeletionReceipt(root: TopicFormPage['root']) {
  const body = root.querySelector('body') ?? root;
  if (root.querySelector('form, .bbscontent, .recontent, article, blockquote, .post-content')) return false;
  const text = forumNodeText(body, new Set(body.querySelectorAll('style, script, head, title'))).replace(/\s+/g, '');
  return text === '温馨提示已删除返回返回首页';
}

// Only follow the site's own one-time continuation for this operation. A redirect alone says nothing about its result.
function passwordContinuation(response: Response, url: string) {
  if (![302, 303].includes(response.status)) return;
  const location = response.headers.get('location');
  if (!location) return;
  const next = new URL(location, url);
  const original = new URL(url);
  const params = new URLSearchParams(next.search);
  if (
    next.origin !== original.origin ||
    !isYaohuoRequestUrl(next.href) ||
    next.hash ||
    next.pathname !== original.pathname ||
    params.getAll('pwdStatus').length !== 1 ||
    params.get('pwdStatus') !== 'success'
  )
    return;
  params.delete('pwdStatus');
  if (
    [...params].length !== [...original.searchParams].length ||
    [...original.searchParams].some(([key, value]) => params.get(key) !== value)
  )
    return;
  return next.href;
}

function validatedEntry(target: YaohuoTopicOperation) {
  const { page } = target;
  const pageUrl = yaohuoTopicPageUrl(page);
  if (target.kind === 'edit' && page.mode === 'edit') return pageUrl;
  if (target.kind === 'manage') {
    const { action } = target;
    const entry = parseYaohuoManagementAction(action.url, action.label, page);
    if (entry && entry.kind === action.kind) return entry.url;
  }
  throw new Error('帖子操作入口已变化，请重新打开菜单');
}

export async function submitYaohuoTopicOperation(
  target: YaohuoTopicOperation,
  password: string | undefined,
  options: TopicFormOptions & { authorId: string; assertCurrent: () => void }
): Promise<YaohuoOperationResult> {
  const entry = validatedEntry(target);
  if (password === '' || (target.kind === 'edit' && password === undefined)) throw new Error('请输入密码');
  const dispatch = { mayHaveSent: false };
  const transport = { ...options, fetcher: withRequestBeforeSend(options.fetcher, options.assertCurrent, dispatch) };
  const agent = await resolveWebViewUserAgent(options.userAgent, options.signal);
  const send = (url: string, secret?: string) =>
    fetchWithTimeout(
      url,
      withBrowserFetchIntent(
        withSingleShotRequest({
          method: secret === undefined ? 'GET' : 'POST',
          redirect: 'manual',
          headers: {
            ...YAOHUO_ACTION_HEADERS,
            'user-agent': agent,
            'cache-control': 'no-cache, no-store',
            referer: secret !== undefined || url !== entry ? entry : yaohuoTopicPageUrl(target.page),
            ...(secret !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {})
          },
          ...(secret !== undefined ? { body: new URLSearchParams({ needpassword: secret }).toString() } : {})
        }),
        { owner: 'write', priority: 'write' }
      ),
      transport,
      async (response) => {
        if (response.url && response.url !== url) return {};
        const next = secret !== undefined && passwordContinuation(response, url);
        if (next) return { next };
        return response.ok ? { html: await response.text() } : {};
      }
    );
  try {
    let url = entry;
    let receipt = await send(entry, password);
    if (receipt.next) {
      url = receipt.next;
      receipt = await send(url);
    }
    const { html } = receipt;
    if (html === undefined) return 'unknown';
    if (yaohuoLoginRequirementReason(html, url)) return 'unknown';
    const root = parseHtml(html);
    if (matchesYaohuoPasswordForm(root, entry) || (url !== entry && matchesYaohuoPasswordForm(root, url)))
      return url === entry ? 'password' : 'verification-lost';
    if (target.kind === 'edit') {
      const { context } = parseYaohuoEditForm({ root, url }, target.page.topicId, 'yaohuo:' + options.authorId);
      if (context.original.categoryId !== target.page.categoryId) return 'unknown';
      return { kind: 'verified-edit', context };
    }
    if (target.action.kind === 'del') return isDeletionReceipt(root) ? 'deleted' : 'unknown';
    const { topicId, categoryId } = target.page;
    const fresh = await readTopicFormPage('manage', '/bbs-' + topicId + '.html', transport);
    const topic = parseYaohuoTopicDocument(fresh.root, fresh.root.toString(), { id: topicId, url: fresh.url });
    return topic.closed && topic.authorId === options.authorId && topic.yaohuoManagement?.categoryId === categoryId
      ? 'ended'
      : 'unknown';
  } catch {
    return dispatch.mayHaveSent ? 'unknown' : 'not-sent';
  }
}
