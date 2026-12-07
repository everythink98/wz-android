import { isRecord } from '@/domain/forum/html';
import { collectForumReadResponses } from '@/sources/forumSourceReadAttempt';
import {
  type TopicDraft,
  type TopicTag,
  hasLinuxDoTopicMetadataConflict,
  topicEditChanges,
  validateTopicEdit,
  type TopicEditContext,
  type TopicEditableFields,
  type TopicEditResult
} from '@/domain/forum/topicComposer';
import {
  isDefinitiveHttpRejection,
  withRequestBeforeSend,
  type Fetcher,
  type RequestDispatchState
} from '@/platform/network/request';
import { LinuxDoCloudflareError } from '@/platform/network/cloudflareChallenge';
import { runLinuxDoAction } from './actionClient';
import { loadLinuxDoTopicCreationContext } from './topicCreation';

type Options = { fetcher: Fetcher; userAgent: string; signal?: AbortSignal };
type TopicEditSaveState = {
  confirmed: Partial<TopicEditableFields>;
} & ({ kind: 'preparing' } | { kind: 'checkpointing' } | { kind: 'checkpointed' } | { kind: 'checkpoint-failed' });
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

export async function loadLinuxDoTopicEditContext(
  options: Options & { topicId: string; identityKey: string }
): Promise<TopicEditContext> {
  const { topicId, identityKey } = options;
  if (!/^\d+$/.test(topicId)) throw new Error('帖子 ID 不正确');
  const required = collectForumReadResponses(options.fetcher);
  const read = (path: string) =>
    runLinuxDoAction({
      ...options,
      fetcher: required.fetcher,
      browserFetchIntent: { owner: 'topic', priority: 'foreground' },
      request: { path, method: 'GET', headers: {} }
    });
  const data = await read(`/t/${topicId}.json`);
  if (!isRecord(data)) throw new Error('linux.do 未返回主帖身份');
  if (data.archetype === 'private_message') throw new Error('主帖编辑入口不支持私信');
  const stream = isRecord(data.post_stream) ? data.post_stream : {};
  const first = Array.isArray(stream.posts)
    ? stream.posts.find((post) => isRecord(post) && post.post_number === 1)
    : null;
  if (!isRecord(first) || String(data.id) !== topicId || !Number.isSafeInteger(first.id))
    throw new Error('linux.do 未返回主帖身份');
  const post = await read(`/posts/${first.id}.json`);
  if (
    !isRecord(post) ||
    post.id !== first.id ||
    String(post.topic_id) !== topicId ||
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
      categoryId: /^[1-9]\d*$/.test(String(data.category_id)) ? String(data.category_id) : '',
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
  const save: { state: TopicEditSaveState } = { state: { kind: 'preparing', confirmed: {} } };
  let dispatch: RequestDispatchState = { mayHaveSent: false };
  const request = async ({
    path,
    payload,
    openingPostEdit
  }: {
    path: string;
    payload: Record<string, unknown>;
    openingPostEdit?: true;
  }) => {
    dispatch = { mayHaveSent: false };
    const sendWithReceipt = withRequestBeforeSend(options.fetcher, () => undefined, dispatch);
    return runLinuxDoAction({
      ...options,
      fetcher: (url, init) => (init?.method === 'PUT' ? sendWithReceipt : options.fetcher)(url, init),
      openingPostEdit,
      request: { path, method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
    });
  };
  const record = async (fields: Partial<TopicEditableFields>) => {
    const confirmed = { ...save.state.confirmed, ...fields };
    save.state = { kind: 'checkpointing', confirmed };
    try {
      await checkpoint(confirmed);
      save.state = { kind: 'checkpointed', confirmed };
    } catch (error) {
      save.state = { kind: 'checkpoint-failed', confirmed };
      throw error;
    }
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
      const result = await request({
        path: context.permissions.title ? `/t/-/${draft.edit.topicId}.json` : `/t/${draft.edit.topicId}/tags`,
        payload,
        ...(context.permissions.title && (metadata.title !== undefined || metadata.tags !== undefined)
          ? { openingPostEdit: true as const }
          : {})
      });
      const topic = isRecord(result) && isRecord(result.basic_topic) ? result.basic_topic : result;
      if (!isRecord(result) || !isRecord(topic) || String(topic.id) !== draft.edit.topicId)
        return { status: 'unknown', message: 'linux.do 未确认主题属性的保存结果' };
      await record({
        ...metadata,
        ...(topic && typeof topic.title === 'string' && metadata.title !== undefined ? { title: topic.title } : {}),
        ...(metadata.tags !== undefined && Array.isArray(result.tags) ? { tags: tags(result.tags) } : {})
      });
    }
    if (body !== undefined) {
      save.state = { kind: 'preparing', confirmed: save.state.confirmed };
      const result = await request({
        path: `/posts/${draft.edit.postId}.json`,
        payload: { post: { raw: body, original_text: draft.edit.original.body } },
        openingPostEdit: true
      });
      if (
        !isRecord(result) ||
        !isRecord(result.post) ||
        result.post.id !== draft.edit.postId ||
        typeof result.post.raw !== 'string'
      )
        return { status: 'unknown', message: 'linux.do 未确认正文的保存结果', confirmed: save.state.confirmed };
      await record({ body: result.post.raw });
    }
    return { status: 'saved', message: '修改已保存', confirmed: save.state.confirmed };
  } catch (error) {
    const status = isRecord(error) ? Number(error.status) : 0;
    const { confirmed } = save.state;
    if (error instanceof LinuxDoCloudflareError) {
      const uncertain = dispatch.mayHaveSent && status !== 403;
      return {
        status: uncertain ? 'unknown' : Object.keys(confirmed).length ? 'partial' : 'rejected',
        message: uncertain ? `${error.message}；保存结果未知，请到原站核对` : error.message,
        verificationRequired: true,
        confirmed
      };
    }
    const conflict = dispatch.mayHaveSent && isRecord(error) && error.editConflict === true;
    const known =
      save.state.kind !== 'checkpoint-failed' &&
      (!dispatch.mayHaveSent ||
        isDefinitiveHttpRejection(status) ||
        (isRecord(error) && error.serverRejected === true));
    const message = error instanceof Error ? error.message : '保存失败';
    return {
      status: !known ? 'unknown' : Object.keys(confirmed).length ? 'partial' : conflict ? 'conflict' : 'rejected',
      message: `${Object.keys(confirmed).length ? '部分修改已保存；' : ''}${!known ? '保存结果未知，请到原站核对' : message}`,
      confirmed
    };
  }
}
