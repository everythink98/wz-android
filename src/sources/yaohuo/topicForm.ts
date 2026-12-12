import type { HTMLElement } from 'node-html-parser';
import { parseHtml } from '@/domain/forum/html';
import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { fetchWithTimeout, type Fetcher } from '@/platform/network/request';
import { YAOHUO_ACTION_HEADERS } from './actionClient';
import { requireYaohuoRequestUrl } from './protocol';
import { yaohuoLoginRequirementReason } from './sessionParser';

export type TopicFormOptions = { fetcher: Fetcher; userAgent: string; signal?: AbortSignal };
export type TopicFormPage = { root: HTMLElement; url: string };

export async function readTopicFormPage(
  operation: 'create' | 'edit',
  path: string,
  options: TopicFormOptions
): Promise<TopicFormPage> {
  const url = requireYaohuoRequestUrl(path);
  const { fetcher, userAgent, signal } = options;
  const creating = operation === 'create';
  const headers = {
    ...YAOHUO_ACTION_HEADERS,
    'user-agent': await resolveWebViewUserAgent(userAgent, signal),
    'cache-control': 'no-cache'
  };
  const response = await fetchWithTimeout(
    url,
    creating
      ? withBrowserFetchIntent({ method: 'GET', headers }, { owner: 'write', priority: 'write' })
      : withBrowserFetchIntent({ headers }, { owner: 'topic', priority: 'foreground' }),
    creating ? { fetcher, signal } : options
  );
  const html = await response.text();
  if (yaohuoLoginRequirementReason(html, response.url)) {
    const message = creating ? '请重新检测妖火登录后发帖' : '请重新确认妖火登录状态';
    throw Object.assign(new Error(message), { source: 'yaohuo', loginRequired: true });
  }
  if (!response.ok) throw new Error(`妖火${creating ? '发帖' : '编辑'}表单读取失败：HTTP ${response.status}`);
  if (response.url) requireYaohuoRequestUrl(response.url);
  return { root: parseHtml(html), url };
}

export function findTopicForm(page: TopicFormPage, path: string, target: { classId: string } | { topicId: string }) {
  const editing = 'topicId' in target;
  for (const form of page.root.querySelectorAll('form')) {
    if (form.getAttribute('method')?.toLowerCase() !== 'post') continue;
    try {
      const action = requireYaohuoRequestUrl(form.getAttribute('action') || (editing ? '' : page.url), page.url);
      if (new URL(action).pathname.toLowerCase() !== path) continue;
      const identity = form.querySelector(editing ? 'input[name="id"]' : '[name="classid"]');
      if (identity?.getAttribute('value') !== (editing ? target.topicId : target.classId)) continue;
      const title = form.querySelector(editing ? 'input[name="book_title"]' : '[name="book_title"]');
      const body = form.querySelector(editing ? 'textarea[name="book_content"]' : '[name="book_content"]');
      if (title && body) return { form, action, title, body };
    } catch {
      // A page may contain unrelated forms with invalid or external actions.
    }
  }
  throw new Error(editing ? '原站未提供目标主帖修改表单' : '妖火未返回匹配的发帖表单，请刷新后重试');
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
