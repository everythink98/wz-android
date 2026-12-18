import { resolveWebViewUserAgent } from '@/platform/android/resolveWebViewUserAgent';
import { elementText, parseHtml, textContentFromHtml } from '@/domain/forum/html';
import { createTrace, finishDiagnosticTrace } from '@/platform/diagnostics/diagnostics';
import { parseForumTopicLink } from '@/domain/forum/links';
import type {
  CreateTopicInput,
  CreateTopicResult,
  TopicCreationContext,
  YaohuoTopicKind
} from '@/domain/forum/topicComposer';
import { validateTopicDraft } from '@/domain/forum/topicComposer';
import { fetchWithTimeout, withUploadTransport } from '@/platform/network/request';
import { withBrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import { appendFileToFormData } from '@/sources/imageUpload';
import { YAOHUO_ACTION_HEADERS } from './actionClient';
import {
  YAOHUO_BASE_URL,
  isYaohuoLoginRedirect,
  isYaohuoRequestUrl,
  matchesYaohuoParameter,
  parseYaohuoAllowedFileExtensions,
  requireYaohuoRequestUrl,
  yaohuoReceiptTip
} from './protocol';
import { yaohuoLoginRequirementReason } from './sessionParser';
import {
  findTopicForm,
  readTopicFormPage,
  setTopicContent,
  topicFormLimits,
  yaohuoTopicReceiptTarget,
  type TopicFormOptions
} from './topicForm';

const PATHS: Record<YaohuoTopicKind, string> = {
  normal: '/bbs/book_view_add.aspx',
  gift: '/bbs/book_view_sendmoney.aspx',
  poll: '/bbs/book_view_addvote.aspx',
  resources: '/bbs/book_view_addurl.aspx',
  files: '/bbs/book_view_addfile.aspx'
};
const UNKNOWN = '妖火未返回明确发布结果，请在「我的帖子」中核对。';

export async function loadYaohuoTopicCreationContext(options: TopicFormOptions): Promise<TopicCreationContext> {
  const entry = await readTopicFormPage('create', '/wapindex.aspx?classid=206', options);
  const seen = new Set<string>();
  const categories = entry.root.querySelectorAll('a[href]').flatMap((link) => {
    try {
      const url = new URL(requireYaohuoRequestUrl(link.getAttribute('href') || '', entry.url));
      const id = url.searchParams.get('classid') || '';
      const name = elementText(link);
      if (url.pathname.toLowerCase() !== PATHS.normal || !/^\d+$/.test(id) || !name || seen.has(id)) return [];
      seen.add(id);
      return [{ id, name }];
    } catch {
      return [];
    }
  });
  if (!categories.length) throw new Error('妖火未返回可发帖版块，请在原站检查发帖权限');
  const first = await readTopicFormPage('create', `${PATHS.normal}?classid=${categories[0]!.id}`, options);
  if (!first.root.querySelector('input[name="book_title"]')) throw new Error('妖火未返回发帖表单');
  const kinds: YaohuoTopicKind[] = ['normal'];
  const available = new Set<string>();
  for (const link of first.root.querySelectorAll('a[href]')) {
    try {
      const url = new URL(requireYaohuoRequestUrl(link.getAttribute('href') || '', first.url));
      available.add(url.pathname.toLowerCase());
    } catch {
      // Only same-site links supply posting options.
    }
  }
  for (const kind of ['gift', 'poll', 'resources'] as const) {
    if (available.has(PATHS[kind])) kinds.push(kind);
  }
  let allowedFileExtensions: string[] = [];
  if (kinds.includes('resources')) {
    const resources = await readTopicFormPage(
      'create',
      `${PATHS.resources}?classid=${categories[0]!.id}&num=1`,
      options
    );
    const link = resources.root
      .querySelectorAll('a[href]')
      .find((item) => /book_view_addfile\.aspx/i.test(item.getAttribute('href') || ''));
    if (link) {
      const files = await readTopicFormPage(
        'create',
        requireYaohuoRequestUrl(link.getAttribute('href') || '', resources.url),
        options
      );
      const parsedExtensions = parseYaohuoAllowedFileExtensions(files.root);
      if (parsedExtensions.length) {
        allowedFileExtensions = parsedExtensions;
        kinds.push('files');
      }
    }
  }
  return {
    source: 'yaohuo',
    categories,
    kinds,
    allowedFileExtensions,
    ...topicFormLimits(
      'create',
      first.root.querySelector('[name="book_title"]'),
      first.root.querySelector('[name="book_content"]')
    )
  };
}

function postingResult(
  html: string,
  response: Response,
  input: CreateTopicInput,
  action: string,
  root: ReturnType<typeof parseHtml>
): CreateTopicResult {
  if (isYaohuoLoginRedirect(response, action) || yaohuoLoginRequirementReason(html, response.url))
    return { status: 'unknown', message: '妖火返回登录或访问验证页，发布结果待核对。请到原站核对后再操作。' };
  const receipt = new URL(response.url || action);
  const target = new URL(action);
  if (
    (response.status >= 300 && response.status < 400) ||
    !isYaohuoRequestUrl(receipt.href) ||
    receipt.pathname.toLowerCase() !== target.pathname.toLowerCase() ||
    !matchesYaohuoParameter(receipt.searchParams, 'classid', input.draft.categoryId, true)
  )
    return { status: 'unknown', message: UNKNOWN };
  const tip = yaohuoReceiptTip(root);
  if (tip?.closest('form') || tip?.querySelector('script, style, form, input, textarea'))
    return { status: 'unknown', message: UNKNOWN };
  // A validation response re-displays the posting form. Never apply another board's notice to this draft.
  const returnedForm = root.querySelector('form [name="book_title"]');
  if (returnedForm) {
    try {
      findTopicForm({ root, url: receipt.href }, target.pathname.toLowerCase(), { classId: input.draft.categoryId });
    } catch {
      return { status: 'unknown', message: UNKNOWN };
    }
  }
  if (!tip && !returnedForm && response.ok) {
    const topic = yaohuoTopicReceiptTarget(root, 'create');
    if (topic && (!topic.categoryId || topic.categoryId === input.draft.categoryId))
      return {
        status: 'posted',
        message: '发表主题成功！',
        topic: { ...topic, title: input.draft.title.trim(), categoryId: input.draft.categoryId }
      };
  }
  const plainReceipt =
    !tip && !root.querySelector('a[href], nav, form, article, blockquote, .bbscontent, .recontent, .listdata');
  const fullText = plainReceipt ? textContentFromHtml(html) : '';
  const message = tip ? elementText(tip) : fullText.length <= 120 ? fullText : '';
  const hasRejection = /失败|权限不足|请勿重复|重复提交|错误|禁止|无权|不允许|不能为空|不足|最少|最多/.test(message);
  if (hasRejection && /(?:发表|发帖|发布)(?:新帖|帖子|主题)?成功|等待审核|待审核/.test(message))
    return { status: 'unknown', message: UNKNOWN };
  if (hasRejection && message.length <= 200 && (response.ok || tip)) return { status: 'rejected', message };
  const reviewNotice =
    tip && message && message.length <= 200 ? `妖火提示「${message}」，请在「我的帖子」中核对。` : undefined;
  if (returnedForm && reviewNotice) return { status: 'unknown', message: reviewNotice };
  if (!response.ok) return { status: 'unknown', message: `妖火返回 HTTP ${response.status}，请到原站核对发布结果` };
  if (message && /^(?:发表|发帖|发布)(?:新帖|帖子|主题)?成功[！!。\s]*(?:.*等待审核.*|.*待审核.*)$/.test(message))
    return { status: 'enqueued', message };
  if (
    message &&
    /^(?:发表|发帖|发布)(?:新帖|帖子|主题)?成功[！!。\s]*(?:跳转中[.。…]*\s*)?(?:返回|查看帖子|查看主题)?$/.test(
      message
    )
  ) {
    const links =
      tip
        ?.querySelectorAll('a[href]')
        .map((link) => parseForumTopicLink(link.getAttribute('href') || '', YAOHUO_BASE_URL))
        .filter((topic) => topic?.source === 'yaohuo') || [];
    const topic =
      links.length === 1 && links[0]
        ? { ...links[0], title: input.draft.title.trim(), categoryId: input.draft.categoryId }
        : undefined;
    return { status: 'posted', message, ...(topic ? { topic } : {}) };
  }
  return { status: 'unknown', message: reviewNotice ?? UNKNOWN };
}

export async function createYaohuoTopic({
  input,
  ...options
}: TopicFormOptions & { input: CreateTopicInput }): Promise<CreateTopicResult> {
  const { draft, body } = input;
  if (draft.source !== 'yaohuo' || !/^\d+$/.test(draft.categoryId) || !draft.title.trim() || !body.trim())
    throw new Error('妖火发帖内容或版块不正确');
  const path = PATHS[draft.kind];
  const count =
    draft.kind === 'poll'
      ? draft.poll.options.length
      : draft.kind === 'resources'
        ? draft.resources.length
        : draft.attachments.filter((file) => file.kind === 'yaohuo-file').length;
  const page = await readTopicFormPage(
    'create',
    `${path}?classid=${encodeURIComponent(draft.categoryId)}${draft.kind === 'resources' ? `&num=${count}` : ''}`,
    options
  );
  const { form, action, title, body: content } = findTopicForm(page, path, { classId: draft.categoryId });
  const errors = validateTopicDraft(
    { ...draft, body },
    {
      source: 'yaohuo',
      categories: [{ id: draft.categoryId, name: '' }],
      kinds: [draft.kind],
      allowedFileExtensions: parseYaohuoAllowedFileExtensions(form),
      ...topicFormLimits('create', title, content)
    }
  );
  if (Object.keys(errors).length) throw new Error(Object.values(errors).join('；'));
  const fields = new URLSearchParams();
  for (const field of form.querySelectorAll('input[type="hidden"]')) {
    const name = field.getAttribute('name');
    if (name && !field.hasAttribute('disabled')) fields.append(name, field.getAttribute('value') || '');
  }
  const required = ['__CSRFToken', 'siteid', 'action', 'classid'];
  if (draft.kind === 'files') required.push('request_id');
  if (
    required.some((name) => fields.getAll(name).length !== 1 || !fields.get(name)?.trim()) ||
    fields.get('action') !== 'gomod' ||
    !matchesYaohuoParameter(fields, 'classid', draft.categoryId) ||
    !matchesYaohuoParameter(new URL(action).searchParams, 'classid', draft.categoryId, true)
  )
    throw new Error('妖火发帖表单不完整或版块已变更，请刷新后重试');
  setTopicContent(fields, draft.title.trim(), body);
  // SubmitGuard disables the submitter before the browser constructs the form data.
  const submit = form.querySelector('button[type="submit"][name], input[type="submit"][name]');
  if (submit && form.getAttribute('data-submit-guard') !== 'true' && !submit.hasAttribute('disabled'))
    fields.set(submit.getAttribute('name')!, submit.getAttribute('value') || '');
  if (draft.kind === 'normal') fields.set('sendmoney', draft.reward.trim());
  if (draft.kind === 'gift' || draft.kind === 'poll') {
    const gift = draft.kind === 'gift' ? draft.gift : draft.poll.giftEnabled ? draft.poll : undefined;
    fields.set('freemoney', gift?.total.trim() ?? '');
    fields.set('freerule2', gift?.perPerson.trim() ?? '');
  }
  if (draft.kind === 'poll' || draft.kind === 'resources') {
    fields.set('displayNum', String(count));
    fields.set('num', String(count));
  }
  if (draft.kind === 'poll') {
    fields.delete('vote');
    draft.poll.options.forEach((option) => fields.append('vote', option.trim()));
  }
  if (draft.kind === 'resources') {
    for (const resource of draft.resources) {
      fields.append('file_title', resource.title.trim());
      fields.append('file_url', resource.url.trim());
      fields.append('file_size', resource.size);
      fields.append('file_ext', resource.extension);
      fields.append('file_info', resource.description);
    }
  }
  let requestBody: string | FormData;
  if (draft.kind === 'files') {
    if (count < 1 || count > 9 || form.getAttribute('enctype')?.toLowerCase() !== 'multipart/form-data')
      throw new Error('妖火文件表单不正确，或文件数量超出 1–9 个');
    fields.set('num', String(count));
    const multipart = new FormData();
    for (const [name, value] of fields) multipart.append(name, value);
    for (const file of draft.attachments.filter((item) => item.kind === 'yaohuo-file')) {
      appendFileToFormData(multipart, 'book_file', file);
      multipart.append('book_file_info', file.description);
    }
    requestBody = multipart;
  } else {
    requestBody = fields.toString();
  }
  const init = withBrowserFetchIntent(
    {
      method: 'POST',
      headers: {
        ...YAOHUO_ACTION_HEADERS,
        'user-agent': await resolveWebViewUserAgent(options.userAgent, options.signal),
        referer: page.url,
        ...(typeof requestBody === 'string' ? { 'content-type': 'application/x-www-form-urlencoded' } : {})
      },
      body: requestBody
    },
    { owner: 'write', priority: 'write' }
  );
  const trace = createTrace('topic', 'createTopic');
  const response = await fetchWithTimeout(
    action,
    typeof requestBody === 'string' ? init : withUploadTransport(init, {}),
    options
  );
  const html = await response.text();
  const root = parseHtml(html);
  const result: CreateTopicResult =
    response.url && !isYaohuoRequestUrl(response.url)
      ? { status: 'unknown', message: UNKNOWN }
      : postingResult(html, response, input, action, root);
  finishDiagnosticTrace(
    trace,
    result.status === 'unknown' ? 'partial' : result.status === 'rejected' ? 'blocked' : 'success',
    {
      source: 'yaohuo',
      status: response.status,
      receiptStatus: result.status,
      hasTip: Boolean(yaohuoReceiptTip(root)),
      hasPostingForm: Boolean(root.querySelector('form [name="book_title"]')),
      hasTopicEntry: root.querySelectorAll('a[href]').some((link) => elementText(link) === '进入主题'),
      hasMetaRefresh: Boolean(root.querySelector('meta[http-equiv="refresh"]'))
    }
  );
  return result;
}
