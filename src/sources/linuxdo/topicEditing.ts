import { isRecord } from '@/domain/shared/record';
import { supportsTopicEditing } from '@/domain/forum/sourceCatalog';
import { discourseActionResponseMessage, discourseWriteEvidence } from '@/sources/discourse/actionRequest';
import { discoursePostId, discoursePostStream } from '@/sources/discourse/model';
import { collectForumReadResponses } from '@/sources/forumSourceReadAttempt';
import {
  type TopicDraft,
  type TopicTag,
  hasLinuxDoTopicMetadataConflict,
  sameTopicTag,
  topicEditChanges,
  validateTopicEdit,
  type TopicEditContext,
  type TopicEditableFields,
  type TopicEditResult
} from '@/domain/forum/topicComposer';
import { withRequestBeforeSend, type Fetcher, type RequestDispatchState } from '@/platform/network/request';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { isLinuxDoActionRejection, runLinuxDoAction } from './actionClient';
import { loadLinuxDoTopicCreationContext } from './topicCreation';

type Options = { fetcher: Fetcher; userAgent: string; signal?: AbortSignal };
type TopicEditSaveState = {
  confirmed: Partial<TopicEditableFields>;
  kind: 'preparing' | 'verifying-category' | 'checkpointing' | 'checkpointed';
};

const unconfirmedCategory = { status: 'unknown', message: 'linux.do 未确认版块的保存结果，请刷新核对' } as const;

function tags(value: unknown): TopicTag[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((tag) =>
    typeof tag === 'string'
      ? [{ name: tag }]
      : isRecord(tag) && typeof tag.name === 'string'
        ? [{ name: tag.name, ...(Number.isSafeInteger(tag.id) && Number(tag.id) > 0 ? { id: Number(tag.id) } : {}) }]
        : []
  );
}

// Discourse TextCleaner replaces non-ASCII spaces before PostRevisor strips
// trailing whitespace. Leading and internal Markdown whitespace is significant.
function normalizeDiscourseSpaces(text: string) {
  return text.replace(/[\u00a0\u1680\u180e\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g, ' ');
}

function normalizedRaw(text: string) {
  const raw = normalizeDiscourseSpaces(text);
  // Ruby's String#rstrip does not remove U+FEFF. Scan once, even for long Markdown.
  let end = raw.length;
  while (end && /[ \t\r\n\f\v]/.test(raw[end - 1])) end--;
  return raw.slice(0, end);
}

function matchesTitle(value: unknown, submitted: string): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (value === submitted) return true;
  const plain = normalizedRaw(submitted.replace(/ +/g, ' '))
    .replace(/^[ \t\r\n\f\v]+/, '')
    .replace(/\u200b/g, '');
  if (value === plain || value === plain.replace(/\.{3}/g, '…')) return true;
  // Title prettification is optional. Compare only transformations of the
  // submitted title, never arbitrary text returned under the same topic ID.
  const matchesPunctuation = (title: string) => value === title || value === title.replace(/\s+([!?])$/, '$1');
  let pretty = plain.replace(/([!?])\1+/g, '$1').replace(/\.+$/, '');
  if (!/[a-z]/.test(pretty) && pretty === pretty.toUpperCase()) {
    if (matchesPunctuation(pretty)) return true;
    pretty = pretty.toLowerCase();
  }
  const first = pretty.split(' ', 1)[0];
  if (first === first.toLowerCase()) pretty = pretty.charAt(0).toUpperCase() + pretty.slice(1);
  return matchesPunctuation(pretty);
}

function matchesId(value: unknown, expected: string) {
  return value === expected || (Number.isSafeInteger(value) && String(value) === expected);
}

function matchedTags(value: unknown, expected: TopicTag[]) {
  if (!Array.isArray(value) || value.length !== expected.length) return;
  const received = tags(value);
  if (received.length !== value.length) return;
  const remaining = [...received];
  for (const tag of expected) {
    const index = remaining.findIndex((actual) =>
      tag.id !== undefined && actual.id !== undefined ? tag.id === actual.id : sameTopicTag(tag, actual)
    );
    if (index < 0) return;
    remaining.splice(index, 1);
  }
  return received;
}

function confirmedEditFields(
  result: unknown,
  context: TopicEditContext,
  submitted: Partial<TopicEditableFields>
): Partial<TopicEditableFields> | 'mixed' | undefined {
  if (!isRecord(result)) return;
  if (submitted.body !== undefined) {
    const { post } = result;
    if (!isRecord(post) || !context.postId || discoursePostId(post.id) !== context.postId) return;
    if (post.topic_id !== undefined && !matchesId(post.topic_id, context.topicId)) return;
    if (post.post_number !== undefined && discoursePostId(post.post_number) !== 1) return;
    if (post.raw === submitted.body || post.raw === normalizedRaw(submitted.body)) return { body: post.raw };
    return;
  }
  const topic = result.basic_topic === undefined ? result : result.basic_topic;
  if (!isRecord(topic) || !matchesId(topic.id, context.topicId)) return;
  const confirmed: Partial<TopicEditableFields> = {};
  if (submitted.title !== undefined && matchesTitle(topic.title, submitted.title)) confirmed.title = topic.title;
  if (submitted.categoryId !== undefined && matchesId(topic.category_id, submitted.categoryId))
    confirmed.categoryId = submitted.categoryId;
  if (submitted.tags !== undefined) {
    const received = matchedTags(result.tags, submitted.tags);
    if (received) confirmed.tags = received;
  }
  // A missing category can be verified by reading the topic. A returned but
  // conflicting field makes a partially matching receipt unsafe to retry.
  const verifyCategory = submitted.categoryId !== undefined && topic.category_id === undefined;
  const matched = Object.keys(confirmed).length;
  if (matched + Number(verifyCategory) === Object.keys(submitted).length) return confirmed;
  return matched ? 'mixed' : undefined;
}

function editReceipt(result: unknown, context: TopicEditContext, submitted: Partial<TopicEditableFields>) {
  const confirmed = confirmedEditFields(result, context, submitted);
  if (confirmed === 'mixed') return { confirmed: undefined, evidence: 'unknown' } as const;
  if (confirmed && Object.keys(confirmed).length)
    return { confirmed, evidence: discourseWriteEvidence(result, 'applied') } as const;

  // A 2xx error without an unchanged, identified version of the edited fields
  // gives no assurance that a gateway delivered the request or its response.
  const previous = Object.fromEntries(
    Object.entries(context.original).filter(([key]) => Object.hasOwn(submitted, key))
  );
  const echoed = confirmedEditFields(result, context, previous);
  const unchanged =
    echoed &&
    echoed !== 'mixed' &&
    Object.keys(echoed).length === Object.keys(submitted).length &&
    (echoed.title === undefined || echoed.title === context.original.title) &&
    (echoed.body === undefined || echoed.body === context.original.body);
  return { confirmed, evidence: discourseWriteEvidence(result, unchanged ? 'unchanged' : undefined) } as const;
}

function readEditResource(options: Options, path: string) {
  return runLinuxDoAction({
    ...options,
    browserFetchIntent: { owner: 'topic', priority: 'foreground' },
    request: { path, method: 'GET', headers: {} }
  });
}

async function readEditTopic(options: Options, topicId: string) {
  const data = await readEditResource(options, `/t/${topicId}.json`);
  if (!isRecord(data)) throw new Error('linux.do 未返回主帖身份');
  if (!supportsTopicEditing('linuxdo', data.archetype === 'private_message')) throw new Error('主帖编辑入口不支持私信');
  const first = discoursePostStream(data).embeddedPosts.find((post) => isRecord(post) && post.post_number === 1);
  if (!isRecord(first) || !matchesId(data.id, topicId) || !Number.isSafeInteger(first.id) || Number(first.id) <= 0)
    throw new Error('linux.do 未返回主帖身份');
  return { data, first };
}

export async function loadLinuxDoTopicEditContext(
  options: Options & { topicId: string; identityKey: string }
): Promise<TopicEditContext> {
  const { topicId, identityKey } = options;
  if (!/^\d+$/.test(topicId)) throw new Error('帖子 ID 不正确');
  const required = collectForumReadResponses(options.fetcher);
  const readOptions = { ...options, fetcher: required.fetcher };
  const { data, first } = await readEditTopic(readOptions, topicId);
  const post = await readEditResource(readOptions, `/posts/${first.id}.json`);
  if (
    !isRecord(post) ||
    post.id !== first.id ||
    !matchesId(post.topic_id, topicId) ||
    post.post_number !== 1 ||
    typeof post.username !== 'string' ||
    !post.username.trim() ||
    identityKey.toLowerCase() !== `linuxdo:${post.username.toLowerCase()}` ||
    typeof post.raw !== 'string' ||
    typeof data.title !== 'string'
  )
    throw new Error('原站未确认本人主帖或原始正文');
  const details = isRecord(data.details) ? data.details : {};
  const permissions = {
    title: details.can_edit === true,
    categoryId: details.can_edit === true,
    tags: details.can_edit === true || details.can_edit_tags === true,
    body: post.can_edit === true,
    rank: false,
    additionalReward: false
  };
  if (!Object.values(permissions).some(Boolean)) throw new Error('原站不允许编辑此主帖');
  const rules = await loadLinuxDoTopicCreationContext({ ...options, expectedIdentityKey: identityKey });
  required.accept();
  return {
    source: 'linuxdo',
    topicId,
    postId: Number(post.id),
    identityKey,
    permissions,
    rules,
    original: {
      title: data.title,
      body: post.raw,
      categoryId: String(discoursePostId(data.category_id) ?? ''),
      tags: tags(data.tags)
    }
  };
}

export async function editLinuxDoTopic(
  options: Options & {
    draft: TopicDraft;
    context: TopicEditContext;
    checkpoint: (confirmed: Partial<TopicEditableFields>) => Promise<void>;
  }
): Promise<TopicEditResult> {
  const { draft, context, checkpoint } = options;
  if (draft.source !== 'linuxdo' || !draft.edit?.postId || context.postId !== draft.edit.postId)
    throw new Error('linux.do 首帖身份不正确');
  const changes = topicEditChanges(draft);
  if (hasLinuxDoTopicMetadataConflict(draft, context))
    return { status: 'conflict', message: '原站分类或标签已变化，请核对最新内容', latest: context.original };
  const errors = validateTopicEdit(draft, context);
  if (Object.keys(errors).length) return { status: 'rejected', message: Object.values(errors).join('；') };
  const save: TopicEditSaveState = { kind: 'preparing', confirmed: {} };
  let dispatch: RequestDispatchState = { mayHaveSent: false };
  const request = async ({
    path,
    payload,
    submitted,
    checksOriginal
  }: {
    path: string;
    payload: Record<string, unknown>;
    submitted: Partial<TopicEditableFields>;
    checksOriginal: boolean;
  }) => {
    dispatch = { mayHaveSent: false };
    const sendWithReceipt = withRequestBeforeSend(options.fetcher, () => undefined, dispatch);
    const receipt = await runLinuxDoAction({
      ...options,
      fetcher: (url, init) => (init?.method === 'PUT' ? sendWithReceipt : options.fetcher)(url, init),
      openingPostEdit: { checksOriginal, evidence: (data) => editReceipt(data, context, submitted).evidence },
      request: { path, method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
    });
    const { confirmed, evidence } = editReceipt(receipt, context, submitted);
    if (isRecord(receipt) && evidence === 'rejected') {
      throw Object.assign(new Error(discourseActionResponseMessage(receipt, 'linux.do 拒绝了修改')), {
        serverRejected: true
      });
    }
    if (evidence === 'success' || evidence === 'unmarked') return confirmed;
  };
  const record = async (fields: Partial<TopicEditableFields>) => {
    save.confirmed = { ...save.confirmed, ...fields };
    save.kind = 'checkpointing';
    await checkpoint(save.confirmed);
    save.kind = 'checkpointed';
  };
  try {
    const { body, ...metadata } = changes;
    if (Object.keys(metadata).length) {
      const payload: Record<string, unknown> = {};
      if (metadata.title !== undefined) {
        payload.title = metadata.title;
        payload.original_title = draft.edit.original.title;
      }
      if (metadata.categoryId !== undefined) payload.category_id = Number(metadata.categoryId);
      if (metadata.tags !== undefined) {
        payload.tags = metadata.tags;
        payload.original_tags = draft.edit.original.tags || [];
      }
      let confirmed = await request({
        path: context.permissions.title ? `/t/-/${draft.edit.topicId}.json` : `/t/${draft.edit.topicId}/tags`,
        payload,
        submitted: metadata,
        checksOriginal: context.permissions.title && (metadata.title !== undefined || metadata.tags !== undefined)
      });
      // BasicTopicSerializer does not normally include category_id. Verify
      // the move against the same opening post before advancing the edit.
      if (confirmed && metadata.categoryId !== undefined && confirmed.categoryId === undefined) {
        save.kind = 'verifying-category';
        const { data, first } = await readEditTopic(options, context.topicId);
        const readback = editReceipt(data, context, metadata);
        confirmed = readback.confirmed;
        if (first.id !== context.postId || !confirmed?.categoryId || readback.evidence !== 'success')
          return { ...unconfirmedCategory };
      }
      if (!confirmed) return { status: 'unknown', message: 'linux.do 未确认主题属性的保存结果' };
      await record(confirmed);
    }
    if (body !== undefined) {
      save.kind = 'preparing';
      const confirmed = await request({
        path: `/posts/${draft.edit.postId}.json`,
        payload: { post: { raw: body, original_text: draft.edit.original.body } },
        submitted: { body },
        checksOriginal: true
      });
      if (!confirmed) return { status: 'unknown', message: 'linux.do 未确认正文的保存结果', confirmed: save.confirmed };
      await record(confirmed);
    }
    return { status: 'saved', message: '修改已保存', confirmed: save.confirmed };
  } catch (error) {
    const status = isRecord(error) ? Number(error.status) : 0;
    const { confirmed, kind } = save;
    const partial = Object.keys(confirmed).length > 0;
    if (kind === 'verifying-category')
      return {
        ...unconfirmedCategory,
        ...(error instanceof LinuxDoCloudflareError ? { verificationRequired: true } : {})
      };
    if (error instanceof LinuxDoCloudflareError) {
      const uncertain = dispatch.mayHaveSent && status !== 403;
      return {
        status: uncertain ? 'unknown' : partial ? 'partial' : 'rejected',
        message: uncertain ? `${error.message}；保存结果未知，请到原站核对` : error.message,
        verificationRequired: true,
        confirmed
      };
    }
    const conflict = dispatch.mayHaveSent && isRecord(error) && error.editConflict === true;
    const known = kind !== 'checkpointing' && (!dispatch.mayHaveSent || isLinuxDoActionRejection(error));
    const message = error instanceof Error ? error.message : '保存失败';
    return {
      status: !known ? 'unknown' : partial ? 'partial' : conflict ? 'conflict' : 'rejected',
      message: `${partial ? '部分修改已保存；' : ''}${!known ? '保存结果未知，请到原站核对' : message}`,
      confirmed
    };
  }
}
