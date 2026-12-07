import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { elementText, parseHtml, textContentFromHtml } from '@/domain/forum/html';
import {
  type TopicDraft,
  topicEditConflict,
  validateTopicEdit,
  type TopicEditContext,
  type TopicEditResult
} from '@/domain/forum/topicComposer';
import { fetchWithTimeout, withRequestBeforeSend, type Fetcher } from '@/platform/network/request';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { YAOHUO_ACTION_HEADERS } from './actionClient';
import { categoryNames } from './normalization';
import {
  extractYaohuoTopicParts,
  extractYaohuoUserIdFromHref,
  isYaohuoRequestUrl,
  queryValue,
  requireYaohuoRequestUrl,
  yaohuoBoardFromListLink,
  yaohuoReceiptTip,
  yaohuoReplyForm
} from './protocol';
import { yaohuoLoginRequirementReason } from './sessionParser';

type Options = { fetcher: Fetcher; userAgent: string; signal?: AbortSignal };
const EDIT_PATH = '/bbs/book_view_mod.aspx';
async function page(path: string, options: Options) {
  const url = requireYaohuoRequestUrl(path);
  const response = await fetchWithTimeout(
    url,
    withBrowserFetchIntent(
      {
        headers: {
          ...YAOHUO_ACTION_HEADERS,
          'user-agent': await resolveWebViewUserAgent(options.userAgent, options.signal),
          'cache-control': 'no-cache'
        }
      },
      { owner: 'topic', priority: 'foreground' }
    ),
    options
  );
  const html = await response.text();
  if (yaohuoLoginRequirementReason(html, response.url))
    throw Object.assign(new Error('请重新确认妖火登录状态'), { source: 'yaohuo', loginRequired: true });
  if (!response.ok) throw new Error(`妖火编辑表单读取失败：HTTP ${response.status}`);
  if (response.url) requireYaohuoRequestUrl(response.url);
  return { root: parseHtml(html), url };
}

async function editForm(options: Options & { topicId: string; identityKey: string }) {
  const { topicId, identityKey } = options;
  if (!/^\d+$/.test(topicId)) throw new Error('帖子 ID 不正确');
  const topic = await page(`/bbs-${topicId}.html`, options);
  const authorHref =
    topic.root
      .querySelector('div.subtitle a[href*="userinfo"], div.subtitle a[href*="touserid"]')
      ?.getAttribute('href') || '';
  const authorId = extractYaohuoUserIdFromHref(authorHref);
  if (!authorId || identityKey !== `yaohuo:${authorId}`) throw new Error('只能编辑本人主帖');
  const links = topic.root
    .querySelectorAll('a[href]')
    .filter((link) => !link.closest('.bbscontent, .recontent, blockquote'));
  const editLink = links.find((link) => {
    try {
      const target = new URL(requireYaohuoRequestUrl(link.getAttribute('href') || '', topic.url));
      return target.pathname.toLowerCase() === EDIT_PATH && queryValue(target, 'id') === topicId;
    } catch {
      return false;
    }
  });
  const formClassId = yaohuoReplyForm(topic.root, topicId, topic.url)?.fields.get('classid');
  const topicLinkClassId = links
    .map((link) => extractYaohuoTopicParts(link.getAttribute('href')))
    .find((parts) => parts.id === topicId && parts.classId && /^[1-9]\d*$/.test(parts.classId))?.classId;
  const navClassId = links
    .filter((link) => Boolean(link.closest('.Postinfo, .subtitle, .post-navigation')))
    .map((link) => yaohuoBoardFromListLink(link.getAttribute('href') || '', topic.url))
    .find(Boolean);
  const classId = formClassId || topicLinkClassId || navClassId;
  const path = editLink
    ? requireYaohuoRequestUrl(editLink.getAttribute('href')!, topic.url)
    : `${EDIT_PATH}?action=go&id=${topicId}&siteid=1000${classId ? `&classid=${classId}` : ''}&lpage=1`;
  const formPage = await page(path, options);
  const form = formPage.root.querySelectorAll('form').find((candidate) => {
    try {
      const target = new URL(requireYaohuoRequestUrl(candidate.getAttribute('action') || '', formPage.url));
      return (
        target.pathname.toLowerCase() === EDIT_PATH &&
        candidate.getAttribute('method')?.toLowerCase() === 'post' &&
        candidate.querySelector('input[name="id"]')?.getAttribute('value') === topicId &&
        candidate.querySelector('input[name="book_title"]') &&
        candidate.querySelector('textarea[name="book_content"]')
      );
    } catch {
      return false;
    }
  });
  if (!form) throw new Error('原站未提供目标主帖修改表单');
  const action = requireYaohuoRequestUrl(form?.getAttribute('action') || '', formPage.url);
  const fields = new URLSearchParams();
  for (const input of form.querySelectorAll('input[type="hidden"][name]')) {
    const name = input.getAttribute('name')!;
    if (!input.hasAttribute('disabled')) fields.append(name, input.getAttribute('value') || '');
  }
  const submit = form.querySelector(
    'button[type="submit"][name], input[type="submit"][name], button[name]:not([type])'
  );
  if (submit && !submit.hasAttribute('disabled')) {
    fields.set(submit.getAttribute('name')!, submit.getAttribute('value') || '');
  }
  const title = form.querySelector('input[name="book_title"]');
  const body = form.querySelector('textarea[name="book_content"]');
  const hasToken = Boolean(fields.get('__CSRFToken') || fields.get('token'));
  if (fields.get('id') !== topicId || !hasToken || !title || !body) throw new Error('原站未返回目标帖子的完整修改表单');
  const categoryId = fields.get('classid') || '';
  const positiveAttribute = (element: typeof title, attribute: string) => {
    const value = Number(element?.getAttribute(attribute));
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  };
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
      titleMin: positiveAttribute(title, 'minlength'),
      titleMax: positiveAttribute(title, 'maxlength') ?? 50,
      bodyMin: positiveAttribute(body, 'minlength'),
      bodyMax: positiveAttribute(body, 'maxlength')
    }
  };
  return { context, fields, action, formUrl: formPage.url };
}

export async function loadYaohuoTopicEditContext(options: Options & { topicId: string; identityKey: string }) {
  return (await editForm(options)).context;
}

export async function editYaohuoTopic(options: Options & { draft: TopicDraft }): Promise<TopicEditResult> {
  const { draft } = options;
  if (draft.source !== 'yaohuo' || !draft.edit) throw new Error('妖火编辑目标不正确');
  const target = { ...options, topicId: draft.edit.topicId, identityKey: draft.identityKey };
  const { context, fields, action, formUrl } = await editForm(target);
  const errors = validateTopicEdit(draft, context);
  if (Object.keys(errors).length) return { status: 'rejected', message: Object.values(errors).join('；') };
  if (topicEditConflict(draft.edit.original, context.original))
    return { status: 'conflict', message: '原站内容已变化，请核对最新内容', latest: context.original };
  fields.set('book_title', draft.title);
  fields.set('book_content', draft.body.replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n'));
  if (draft.additionalReward) fields.set('additionalReward', draft.additionalReward);
  const unknown = { status: 'unknown', message: '妖火未确认保存结果，请到原站核对；不要重复追加悬赏' } as const;
  const dispatch = { mayHaveSent: false };
  let response: Response;
  let html: string;
  try {
    response = await fetchWithTimeout(
      action,
      withBrowserFetchIntent(
        {
          method: 'POST',
          headers: {
            ...YAOHUO_ACTION_HEADERS,
            referer: formUrl,
            'user-agent': await resolveWebViewUserAgent(options.userAgent, options.signal),
            'content-type': 'application/x-www-form-urlencoded'
          },
          body: fields.toString()
        },
        { owner: 'write', priority: 'write' }
      ),
      { ...options, fetcher: withRequestBeforeSend(options.fetcher, () => undefined, dispatch) }
    );
    html = await response.text();
  } catch (error) {
    if (!dispatch.mayHaveSent) throw error;
    return unknown;
  }
  if (response.status >= 500) return unknown;
  const receiptUrl = new URL(response.url || action);
  if (!isYaohuoRequestUrl(receiptUrl.href)) return unknown;
  if (yaohuoLoginRequirementReason(html, response.url))
    return { status: 'unknown', message: '妖火返回登录或访问验证页，保存结果待核对；不要重复追加悬赏' };
  const onEditPage =
    receiptUrl.pathname.toLowerCase() === EDIT_PATH &&
    (!receiptUrl.searchParams.has('id') || receiptUrl.searchParams.get('id') === target.topicId);
  const onTargetPage = receiptUrl.pathname.toLowerCase() === `/bbs-${target.topicId}.html`;
  if (!onEditPage && !onTargetPage) return unknown;
  const root = parseHtml(html);
  const tip = yaohuoReceiptTip(root);
  const message =
    elementText(tip) ||
    (onEditPage && !root.querySelector('form, a[href], nav, blockquote, article') ? textContentFromHtml(html) : '');
  if (
    tip &&
    message.length <= 200 &&
    /失败|权限不足|重复提交|错误|禁止|无权|不允许|不能为空|不足|最少|最多/.test(message)
  )
    return { status: 'rejected', message };
  if (
    response.ok &&
    onEditPage &&
    /^(?:修改|编辑)(?:帖子|主题)?成功[！!。\s]*(?:跳转中[.。…]*\s*)?(?:返回|查看帖子|查看主题)?$/.test(message)
  )
    return { status: 'saved', message: '修改已保存' };
  if (!draft.additionalReward && response.ok) {
    try {
      const latest = await loadYaohuoTopicEditContext(target);
      if (
        latest.original.title === draft.title &&
        latest.original.body.replace(/\r\n?/g, '\n') === draft.body.replace(/\r\n?/g, '\n')
      )
        return { status: 'saved', message: '已回读确认修改' };
    } catch {
      /* A failed read cannot prove whether the preceding write succeeded. */
    }
  }
  return unknown;
}
