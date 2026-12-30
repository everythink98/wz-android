import type { TopicEditContext } from '@/domain/forum/topicComposer';
import { categoryNames } from './normalization';
import type { HTMLElement } from 'node-html-parser';
import { elementText, forumNodeText, parseHtml, textContentFromHtml } from '@/domain/forum/html';
import { parseForumTopicLink } from '@/domain/forum/links';
import { YAOHUO_TOPIC_PATH } from '@/domain/forum/topicLinkIdentity.cjs';
import { isYaohuoRequestDestination } from '@/domain/session/yaohuoLogin';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, readTextResponse, withSingleShotRequest, type Fetcher } from '@/platform/network/request';
import { YAOHUO_ACTION_HEADERS } from './actionClient';
import {
  matchesYaohuoParameter,
  requireYaohuoRequestUrl,
  YAOHUO_BASE_URL,
  YAOHUO_RECEIPT_EXCLUSIONS,
  yaohuoReceiptTips
} from './protocol';
import { checkYaohuoChallenge, ensureYaohuoHtmlLoggedIn } from './sessionParser';

export type TopicFormOptions = { fetcher: Fetcher; userAgent: string; signal?: AbortSignal };
export type TopicFormPage = { root: HTMLElement; url: string };

const topicReceiptExclusions = 'form, ' + YAOHUO_RECEIPT_EXCLUSIONS;

function receiptTopic(href: string, categoryId?: string) {
  let url: URL;
  try {
    url = new URL(href, YAOHUO_BASE_URL);
  } catch {
    return;
  }
  if (!YAOHUO_TOPIC_PATH.test(url.pathname)) return;
  if (!isYaohuoRequestDestination(url)) return null;
  const topic = parseForumTopicLink(url.href);
  if (topic?.source !== 'yaohuo') return null;
  if (categoryId && !matchesYaohuoParameter(url.searchParams, 'classid', categoryId, true)) return null;
  return topic;
}

export function parseYaohuoTopicReceipt(html: string) {
  const root = parseHtml(html);
  const [tip, other] = yaohuoReceiptTips(root);
  const returnedForm = Boolean(root.querySelector('form [name="book_title"]'));
  if (tip) {
    const ambiguous =
      other || tip.closest('form') || tip.querySelector('script, style, input, textarea, ' + topicReceiptExclusions);
    return { root, tip, returnedForm, message: ambiguous ? '' : elementText(tip) };
  }
  // A notice inside a post or quote cannot become a plain receipt after filtering.
  const plain = !root.querySelector('a[href], nav, ' + topicReceiptExclusions);
  return { root, tip, returnedForm, message: plain ? textContentFromHtml(html) : '' };
}

// Plain successes need no link. A conflicting or unrecognizable topic link is not a confirmation.
export function yaohuoTipTopic(
  tip: HTMLElement | undefined,
  categoryId?: string,
  status: 'confirmed' | 'enqueued' = 'confirmed'
) {
  let topic;
  for (const link of tip?.querySelectorAll('a[href]') ?? []) {
    const parsed = receiptTopic(link.getAttribute('href')!, categoryId);
    if (parsed === undefined && (status === 'enqueued' || elementText(link) === '返回')) continue;
    if (!parsed || topic) return null;
    topic = parsed;
  }
  return topic;
}

// The success page can also contain a draft-saved notice. Only the operation result and its topic link count.
export function yaohuoTopicReceiptTarget(root: HTMLElement, operation: 'create' | 'edit', categoryId?: string) {
  const panel = root.querySelector('div.upload-container');
  if (!panel || panel.closest(topicReceiptExclusions) || panel.querySelector(topicReceiptExclusions)) return;
  const text = forumNodeText(panel, new Set(panel.querySelectorAll('script, style'))).trim();
  const success =
    operation === 'create'
      ? /发表主题成功！\s*(?:获得妖晶:\s*\d+、经验:\s*\d+\s*)?进入主题\s*返回首页$/
      : /修改帖子成功！\s*正在返回帖子\.{3}\s*返回主题\s*返回管理$/;
  if (!success.test(text) || /失败|错误|禁止|待审核/.test(text)) return;
  const label = operation === 'create' ? '进入主题' : '返回主题';
  const entries = panel.querySelectorAll('a[href]').filter((a) => elementText(a) === label);
  const href = entries.length === 1 && entries[0]?.getAttribute('href');
  return href ? receiptTopic(href, categoryId) : undefined;
}

export async function readTopicFormPage(
  operation: 'create' | 'edit' | 'manage',
  path: string,
  options: TopicFormOptions
): Promise<TopicFormPage> {
  const url = requireYaohuoRequestUrl(path);
  const { fetcher, userAgent, signal } = options;
  const creating = operation === 'create';
  const headers = {
    ...YAOHUO_ACTION_HEADERS,
    'user-agent': await resolveWebViewUserAgent(userAgent, signal),
    // React Native adds a timestamp to GET URLs when RequestInit.cache is set.
    'cache-control': 'no-cache, no-store'
  };
  const { response, text: html } = await fetchWithTimeout(
    url,
    creating
      ? withBrowserFetchIntent({ method: 'GET', headers }, { owner: 'write', priority: 'write' })
      : withBrowserFetchIntent(
          operation === 'manage' ? withSingleShotRequest({ method: 'GET', headers, redirect: 'manual' }) : { headers },
          { owner: 'topic', priority: 'foreground' }
        ),
    creating ? { fetcher, signal } : options,
    readTextResponse
  );
  checkYaohuoChallenge(response, html);
  ensureYaohuoHtmlLoggedIn(html, response.url);
  if (operation === 'manage' && (!response.ok || (response.url && response.url !== url)))
    throw new Error('妖火未返回当前帖子的管理页');
  if (!response.ok) throw new Error(`妖火${creating ? '发帖' : '编辑'}表单读取失败：HTTP ${response.status}`);
  if (response.url) requireYaohuoRequestUrl(response.url);
  return { root: parseHtml(html), url };
}

export function findTopicForm(page: TopicFormPage, path: string, target: { classId: string } | { topicId: string }) {
  const editing = 'topicId' in target;
  const candidates = [];
  for (const form of page.root.querySelectorAll('form')) {
    if (form.getAttribute('method')?.toLowerCase() !== 'post') continue;
    try {
      const action = requireYaohuoRequestUrl(form.getAttribute('action') || (editing ? '' : page.url), page.url);
      if (new URL(action).pathname.toLowerCase() !== path) continue;
      const identity = form.querySelector(editing ? 'input[name="id"]' : '[name="classid"]');
      if (identity?.getAttribute('value') !== (editing ? target.topicId : target.classId)) continue;
      const title = form.querySelector(editing ? 'input[name="book_title"]' : '[name="book_title"]');
      const body = form.querySelector(editing ? 'textarea[name="book_content"]' : '[name="book_content"]');
      if (title && body) candidates.push({ form, action, title, body });
    } catch {
      // A page may contain unrelated forms with invalid or external actions.
    }
  }
  const [match, ...others] = candidates;
  if (match && others.every(({ form }) => form.outerHTML === match.form.outerHTML)) return match;
  throw new Error(editing ? '原站未提供目标主帖修改表单' : '妖火未返回匹配的发帖表单，请刷新后重试');
}

export function parseYaohuoEditForm(formPage: TopicFormPage, topicId: string, identityKey: string) {
  const { form, action, title, body } = findTopicForm(formPage, '/bbs/book_view_mod.aspx', { topicId });
  const fields = new URLSearchParams();
  for (const input of form.querySelectorAll('input[type="hidden"][name]')) {
    const name = input.getAttribute('name')!;
    if (!input.hasAttribute('disabled')) fields.append(name, input.getAttribute('value') || '');
  }
  const submit = form.querySelector(
    'button[type="submit"][name], input[type="submit"][name], button[name]:not([type])'
  );
  if (submit && !submit.hasAttribute('disabled')) {
    fields.append(submit.getAttribute('name')!, submit.getAttribute('value') || '');
  }
  const hasToken = Boolean(fields.get('__CSRFToken') || fields.get('token'));
  if (
    !matchesYaohuoParameter(fields, 'id', topicId) ||
    !matchesYaohuoParameter(new URL(action).searchParams, 'id', topicId, true) ||
    !hasToken
  )
    throw new Error('原站未返回目标帖子的完整修改表单');
  const categoryId = fields.get('classid') || '';
  const context: TopicEditContext = {
    source: 'yaohuo',
    topicId,
    identityKey,
    original: { title: title.getAttribute('value') || '', body: body.textContent.replace(/\r\n?/g, '\n'), categoryId },
    permissions: {
      title: true,
      body: true,
      categoryId: false,
      rank: false,
      tags: false,
      additionalReward: Boolean(form.querySelector('[name="additionalReward"]'))
    },
    rules: {
      source: 'yaohuo',
      categories: [{ id: categoryId, name: categoryNames.get(categoryId) || categoryId }],
      kinds: ['normal'],
      allowedFileExtensions: [],
      ...topicFormLimits('edit', title, body)
    }
  };
  return { context, fields, action, formUrl: formPage.url };
}

function positiveAttribute(element: HTMLElement | null, name: string) {
  const value = Number(element?.getAttribute(name));
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function topicFormLimits(operation: 'create' | 'edit', title: HTMLElement | null, body: HTMLElement | null) {
  return {
    titleMin: positiveAttribute(title, 'minlength') ?? (operation === 'create' ? 5 : undefined),
    titleMax: positiveAttribute(title, 'maxlength') ?? 50,
    bodyMin: positiveAttribute(body, 'minlength') ?? (operation === 'create' ? 15 : undefined),
    bodyMax: positiveAttribute(body, 'maxlength')
  };
}

export function setTopicContent(fields: URLSearchParams, title: string, body: string) {
  fields.set('book_title', title);
  fields.set('book_content', body.replace(/\r\n?|\n/g, '\r\n'));
}
