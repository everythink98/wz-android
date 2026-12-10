import type { Topic } from './models';
import type { ComposerMode, PendingNodeSeekPoll } from './structuredComposer';
import type { LinuxDoPollCapabilities } from './linuxDoPoll';
import { MAX_COMPOSER_MARKDOWN_LENGTH, validatePendingNodeSeekPoll } from './structuredComposer';

export type TopicCreationSource = 'nodeseek' | 'linuxdo' | 'yaohuo';
export type YaohuoTopicKind = 'normal' | 'gift' | 'poll' | 'files' | 'resources';
export type TopicTag = { id?: number; name: string };

export function sameTopicTag(left: TopicTag, right: TopicTag) {
  return (
    (left.id !== undefined && left.id === right.id) ||
    left.name.trim().toLowerCase() === right.name.trim().toLowerCase()
  );
}
export type TopicDraftAttachment = {
  id: string;
  uri: string;
  name: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'video' | 'attachment' | 'yaohuo-file';
  status: 'queued' | 'uploading' | 'uploaded' | 'failed' | 'unknown';
  description: string;
  markup?: string;
  error?: string;
};
type YaohuoTopicResource = { title: string; url: string; size: string; extension: string; description: string };
type TopicDraftBase = {
  edit?: TopicEditBaseline;
  additionalReward?: string;
  id: string;
  identityKey: string;
  revision: number;
  updatedAt: number;
  title: string;
  body: string;
  mode: ComposerMode;
  categoryId: string;
  pendingNodeSeekPolls: PendingNodeSeekPoll[];
  attachments: TopicDraftAttachment[];
};
export type TopicDraft = TopicDraftBase &
  (
    | { source: 'nodeseek'; rank: number }
    | { source: 'linuxdo'; tags: TopicTag[]; postVoting: boolean; appliedTemplate: string; onlyPostVoting?: boolean }
    | {
        source: 'yaohuo';
        kind: YaohuoTopicKind;
        reward: string;
        gift: { total: string; perPerson: string };
        poll: { options: string[]; giftEnabled: boolean; total: string; perPerson: string };
        resources: YaohuoTopicResource[];
      }
  );
export type TopicCreationCategory = {
  id: string;
  name: string;
  parentId?: string;
  template?: string;
  minimumTags?: number;
  requiredTagGroups?: { name?: string; minCount: number; tagNames?: string[] }[];
  canCreate?: boolean;
  defaultPostVoting?: boolean;
  onlyPostVoting?: boolean;
  minimumBodyLength?: number;
};
type TopicCreationContextBase = {
  categories: TopicCreationCategory[];
  titleMin?: number;
  titleMax?: number;
  bodyMin?: number;
  bodyMax?: number;
  defaultCategoryId?: string;
};
export type TopicCreationContext = TopicCreationContextBase &
  (
    | { source: 'nodeseek'; ranks: number[]; insideFee: number }
    | {
        source: 'linuxdo';
        maxTags: number;
        canCreateTopic?: boolean;
        maxTagLength?: number;
        canCreateTag: boolean;
        postVotingEnabled: boolean;
        allowedExtensions: string[];
        maxImageBytes: number;
        maxAttachmentBytes: number;
        canUploadAttachments: boolean;
        pollCapabilities: LinuxDoPollCapabilities;
      }
    | { source: 'yaohuo'; kinds: YaohuoTopicKind[]; allowedFileExtensions: string[] }
  );
export type TopicTagSearchResult = {
  tags: (TopicTag & { disabled?: boolean; disabledReason?: string })[];
  requiredGroup?: { name: string; minCount: number };
  forbidden?: string;
  forbiddenMessage?: string;
};
export type CreateTopicInput = { draft: TopicDraft; body: string };
export type CreateTopicResult =
  | { status: 'posted'; message: string; topic?: Topic }
  | { status: 'enqueued'; message: string }
  | { status: 'rejected'; message: string; verificationRequired?: true }
  | { status: 'unknown'; message: string; verificationRequired?: true };
// A durable receipt needs only the fields accepted by the existing on-disk schema.
export type TopicSubmissionReceipt =
  | { status: 'posted'; message: string; topic?: Pick<Topic, 'id' | 'source' | 'title'> }
  | Exclude<CreateTopicResult, { status: 'posted' }>
  | TopicEditResult;
type TopicSubmissionFields = {
  target?: string;
  confirmed?: Partial<TopicEditableFields>;
  normalizedFrom?: Partial<TopicEditableFields>;
  additionalReward?: string;
  /** The submitting editor can still deliver a newer snapshot after this revision was removed. */
  canResumeRemovedDraft?: true;
  id: string;
  source: TopicCreationSource;
  identityKey: string;
  draftId: string;
  revision: number;
  startedAt: number;
};
type SettledTopicSubmissionAttempt = {
  [Status in TopicSubmissionReceipt['status']]: TopicSubmissionFields & {
    readonly status: Status;
    readonly result: Readonly<TopicSubmissionReceipt & { status: Status }>;
  };
}[TopicSubmissionReceipt['status']];
export type TopicSubmissionAttempt =
  (TopicSubmissionFields & { readonly status: 'sending'; readonly result?: never }) | SettledTopicSubmissionAttempt;

export function topicSubmissionWithReceipt(
  attempt: TopicSubmissionFields,
  result: TopicSubmissionReceipt
): TopicSubmissionAttempt {
  const fields = { ...attempt, ...('confirmed' in result && result.confirmed ? { confirmed: result.confirmed } : {}) };
  switch (result.status) {
    case 'posted':
      return { ...fields, status: 'posted', result: { ...result, status: 'posted' } };
    case 'enqueued':
      return { ...fields, status: 'enqueued', result: { ...result, status: 'enqueued' } };
    case 'rejected':
      return { ...fields, status: 'rejected', result: { ...result, status: 'rejected' } };
    case 'unknown':
      return { ...fields, status: 'unknown', result: { ...result, status: 'unknown' } };
    case 'saved':
      return { ...fields, status: 'saved', result: { ...result, status: 'saved' } };
    case 'partial':
      return { ...fields, status: 'partial', result: { ...result, status: 'partial' } };
    case 'conflict':
      return { ...fields, status: 'conflict', result: { ...result, status: 'conflict' } };
    default: {
      const exhausted: never = result;
      return exhausted;
    }
  }
}

export function emptyTopicDraft(source: TopicCreationSource, identityKey: string): TopicDraft {
  const now = Date.now();
  const base = {
    id: `${source}-${now}-${Math.random().toString(36).slice(2, 10)}`,
    identityKey,
    revision: 0,
    updatedAt: now,
    title: '',
    body: '',
    mode: 'rich' as const,
    categoryId: '',
    pendingNodeSeekPolls: [],
    attachments: []
  };
  if (source === 'nodeseek') return { ...base, source, rank: 0 };
  if (source === 'linuxdo') return { ...base, source, tags: [], postVoting: false, appliedTemplate: '' };
  return {
    ...base,
    source,
    kind: 'normal',
    reward: '',
    gift: { total: '', perPerson: '' },
    poll: { options: ['', '', ''], giftEnabled: false, total: '', perPerson: '' },
    resources: [{ title: '', url: '', size: '', extension: '', description: '' }]
  };
}

function validAmount(value: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  return (
    /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value)) && Number(value) >= min && Number(value) <= max
  );
}

const YAOHUO_MAX_SENDMONEY = 99_999_999;
const YAOHUO_MAX_FREEMONEY = 999_999_999;

function giftError(total: string, perPerson: string) {
  if (!validAmount(total, 2000, YAOHUO_MAX_FREEMONEY)) return '派币总额必须为 2000–999999999 的整数';
  if (!validAmount(perPerson, 200, 10000)) return '每人妖晶必须为 200–10000 的整数';
  return Number(perPerson) > Number(total) ? '每人妖晶不能超过派币总额' : '';
}

export const yaohuoFileBytePolicy = {
  maxBytes: 1024 * 1024,
  alternate: {
    maxBytes: 10 * 1024 * 1024,
    mimeTypes: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic', 'image/heif'],
    extensions: ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif']
  }
} as const;

export function topicAttachmentExtension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function yaohuoFileSizeLimit(file: Pick<TopicDraftAttachment, 'name' | 'mimeType'>) {
  const extension = topicAttachmentExtension(file.name);
  const { maxBytes, alternate } = yaohuoFileBytePolicy;
  const staticImage =
    alternate.mimeTypes.some((mime) => mime === file.mimeType.toLowerCase()) ||
    alternate.extensions.some((known) => known === extension);
  return staticImage ? alternate.maxBytes : maxBytes;
}

export function validateTopicDraft(
  draft: TopicDraft,
  context: TopicCreationContext,
  existingTags: readonly TopicTag[] = []
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (draft.source !== context.source) return { categoryId: '发帖站点与当前规则不一致，请重新加载' };
  const category = context.categories.find((item) => item.id === draft.categoryId);
  const title = draft.title.trim();
  const body = draft.body.trim();
  const minimumBody = category?.minimumBodyLength ?? context.bodyMin;
  if (!title) errors.title = '请输入标题';
  else if (context.titleMin && title.length < context.titleMin)
    errors.title = `标题至少需要 ${context.titleMin} 个字符`;
  else if (context.titleMax && title.length > context.titleMax) errors.title = `标题最多 ${context.titleMax} 个字符`;
  if (!body) errors.body = '请输入正文';
  else if (minimumBody && body.length < minimumBody) errors.body = `正文至少需要 ${minimumBody} 个字符`;
  else if (body.length > Math.min(context.bodyMax ?? MAX_COMPOSER_MARKDOWN_LENGTH, MAX_COMPOSER_MARKDOWN_LENGTH)) {
    errors.body = `正文超过 ${Math.min(context.bodyMax ?? MAX_COMPOSER_MARKDOWN_LENGTH, MAX_COMPOSER_MARKDOWN_LENGTH)} 个字符`;
  }
  if (!category || category.canCreate === false) errors.categoryId = '请选择可发帖的版块';
  if (draft.attachments.some((file) => file.kind !== 'yaohuo-file' && file.status !== 'uploaded')) {
    errors.attachments = '请先完成附件上传，或移除未完成的附件';
  }
  if (draft.source === 'nodeseek' && context.source === 'nodeseek') {
    if (!context.ranks.includes(draft.rank)) errors.rank = '当前账号不能使用这个阅读权限';
    try {
      draft.pendingNodeSeekPolls.forEach(validatePendingNodeSeekPoll);
    } catch (error) {
      errors.poll = error instanceof Error ? error.message : '投票内容不正确';
    }
  }
  if (draft.source === 'linuxdo' && context.source === 'linuxdo') {
    const names = draft.tags.map((tag) => tag.name.trim());
    if (names.length < (category?.minimumTags ?? 0)) errors.tags = `此版块至少需要 ${category!.minimumTags} 个标签`;
    if (names.length > context.maxTags) errors.tags = `最多选择 ${context.maxTags} 个标签`;
    if (
      names.some((name) => !name || name.length > (context.maxTagLength ?? 20)) ||
      new Set(names.map((name) => name.toLowerCase())).size !== names.length
    )
      errors.tags = '标签不能为空、重复或超出长度限制';
    if (
      !context.canCreateTag &&
      draft.tags.some((tag) => !tag.id && !existingTags.some((known) => known.name === tag.name))
    )
      errors.tags = '当前账号不能创建新标签，请选择已有标签';
    for (const group of category?.requiredTagGroups ?? []) {
      if (!group.tagNames) continue;
      const count = names.filter((name) => group.tagNames!.includes(name)).length;
      if (count < group.minCount) errors.tags = `请从${group.name || '要求的标签组'}选择至少 ${group.minCount} 个标签`;
    }
    if (!draft.edit) {
      if (context.canCreateTopic === false) errors.categoryId = '当前账号不能创建主题';
      if (draft.postVoting && !context.postVotingEnabled) errors.categoryId = '当前站点未开放帖子投票话题';
      if (category?.onlyPostVoting && !draft.postVoting) errors.categoryId = '此版块只允许帖子投票话题';
    }
    for (const file of draft.attachments) {
      const extension = topicAttachmentExtension(file.name);
      const maximum = file.kind === 'image' ? context.maxImageBytes : context.maxAttachmentBytes;
      if (!context.allowedExtensions.includes(extension) || file.size > maximum || file.size <= 0)
        errors.attachments = '附件格式或大小不符合当前站点限制';
      if (file.kind !== 'image' && !context.canUploadAttachments) errors.attachments = '当前账号不能上传附件';
    }
  }
  if (draft.source === 'yaohuo' && context.source === 'yaohuo') {
    if (!context.kinds.includes(draft.kind)) errors.categoryId = '当前版块未开放这种发帖类型';
    if (draft.kind === 'normal' && draft.reward.trim() && !validAmount(draft.reward, 1000, YAOHUO_MAX_SENDMONEY))
      errors.reward = '悬赏必须为 1000–99999999 的整数';
    if (draft.kind === 'gift') {
      const message = giftError(draft.gift.total, draft.gift.perPerson);
      if (message) errors.gift = message;
    }
    if (draft.kind === 'poll') {
      if (
        draft.poll.options.length < 2 ||
        draft.poll.options.length > 9 ||
        draft.poll.options.some((option) => !option.trim() || option.trim().length > 15)
      )
        errors.poll = '投票需要 2–9 个选项，每项 1–15 个字符';
      if (draft.poll.giftEnabled) {
        const message = giftError(draft.poll.total, draft.poll.perPerson);
        if (message) errors.gift = message;
      }
    }
    if (draft.kind === 'resources') {
      if (
        draft.resources.length < 1 ||
        draft.resources.length > 9 ||
        draft.resources.some((resource) => {
          let validUrl = false;
          try {
            validUrl = /^https?:$/.test(new URL(resource.url.trim()).protocol);
          } catch {
            /* Invalid URL. */
          }
          return (
            !resource.title.trim() ||
            resource.title.trim().length > 35 ||
            !validUrl ||
            resource.size.length > 7 ||
            resource.extension.length > 5
          );
        })
      )
        errors.resources = '资源需要 1–9 项；名称必填且最多 35 字，链接必须为 http/https，大小最多 7 字、后缀最多 5 字';
    }
    if (draft.kind === 'files') {
      const files = draft.attachments.filter((file) => file.kind === 'yaohuo-file');
      if (files.length < 1 || files.length > 9) errors.attachments = '请选择 1–9 个本地文件';
      for (const file of files) {
        const extension = topicAttachmentExtension(file.name);
        const maximum = yaohuoFileSizeLimit(file);
        if (!file.uri || file.size <= 0 || !context.allowedFileExtensions.includes(extension) || file.size > maximum)
          errors.attachments = `文件格式不支持，或文件超过 ${maximum / 1024 / 1024} MiB`;
        if (file.status === 'unknown' || file.status === 'failed' || file.status === 'uploading')
          errors.attachments = '请重新选择不可用的本地文件';
      }
    }
  }
  return errors;
}

export function applyTopicCategory(draft: TopicDraft, categoryId: string, context: TopicCreationContext): TopicDraft {
  if (draft.source !== context.source) return draft;
  const category = context.categories.find((item) => item.id === categoryId);
  if (draft.source !== 'linuxdo' || context.source !== 'linuxdo') return { ...draft, categoryId };
  const template = category?.template || '';
  const canReplaceTemplate = !draft.body.trim() || draft.body === draft.appliedTemplate;
  return {
    ...draft,
    categoryId,
    body: canReplaceTemplate ? template : draft.body,
    appliedTemplate: canReplaceTemplate ? template : draft.appliedTemplate,
    onlyPostVoting: Boolean(category?.onlyPostVoting),
    postVoting:
      context.postVotingEnabled &&
      (Boolean(category?.onlyPostVoting) ||
        (categoryId !== draft.categoryId ? Boolean(category?.defaultPostVoting) : draft.postVoting))
  };
}

export type TopicComposerIntent =
  | { kind: 'create'; initialSource?: TopicCreationSource }
  | { kind: 'edit'; source: TopicCreationSource; topicId: string };
export type TopicEditableFields = {
  title: string;
  body: string;
  categoryId: string;
  rank?: number;
  tags?: TopicTag[];
};
type TopicEditPermissions = Record<keyof TopicEditableFields | 'additionalReward', boolean>;
type TopicEditBaseline = {
  topicId: string;
  postId?: number;
  original: TopicEditableFields;
  confirmedAttemptId?: string;
};
export type TopicEditContext = TopicEditBaseline & {
  source: TopicCreationSource;
  identityKey: string;
  permissions: TopicEditPermissions;
  rules: TopicCreationContext;
};
export type TopicEditResult = {
  message: string;
  confirmed?: Partial<TopicEditableFields>;
  latest?: TopicEditableFields;
} & ({ status: 'saved' | 'conflict' } | { status: 'partial' | 'rejected' | 'unknown'; verificationRequired?: true });

export function topicDraftTarget(draft: Pick<TopicDraft, 'edit'>) {
  return draft.edit ? `edit:${draft.edit.topicId}` : 'create';
}

export function editableTopicFields(draft: TopicDraft): TopicEditableFields {
  return {
    title: draft.title,
    body: draft.body,
    categoryId: draft.categoryId,
    ...(draft.source === 'nodeseek' ? { rank: draft.rank } : {}),
    ...(draft.source === 'linuxdo' ? { tags: draft.tags } : {})
  };
}

function sameTopicField(a: unknown, b: unknown) {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    const remaining: TopicTag[] = [...b];
    return (a as TopicTag[]).every((tag) => {
      const index = remaining.findIndex((other) =>
        tag.id !== undefined && other.id !== undefined ? tag.id === other.id : tag.name === other.name
      );
      if (index < 0) return false;
      remaining.splice(index, 1);
      return true;
    });
  }
  return a === b;
}

export function topicEditChanges(draft: TopicDraft): Partial<TopicEditableFields> {
  if (!draft.edit) return {};
  return Object.fromEntries(
    Object.entries(editableTopicFields(draft)).filter(
      ([key, value]) => !sameTopicField(value, draft.edit!.original[key as keyof TopicEditableFields])
    )
  );
}

/** Only normalized fields need their submitted value to merge a later revision. */
export function normalizedTopicEditInput(
  draft: TopicDraft,
  confirmed?: Partial<TopicEditableFields>
): Partial<TopicEditableFields> | undefined {
  if (!confirmed) return undefined;
  const submitted = Object.entries(editableTopicFields(draft)).filter(
    ([key, value]) =>
      Object.hasOwn(confirmed, key) && !sameEditValue(value, confirmed[key as keyof TopicEditableFields])
  );
  return submitted.length ? Object.fromEntries(submitted) : undefined;
}

function sameEditValue(left: unknown, right: unknown) {
  return (
    left === right || (Array.isArray(left) && Array.isArray(right) && JSON.stringify(left) === JSON.stringify(right))
  );
}

export function applyTopicEditReceipt(draft: TopicDraft, attempt: TopicSubmissionAttempt): TopicDraft {
  if (!draft.edit || attempt.draftId !== draft.id || draft.edit.confirmedAttemptId === attempt.id) return draft;
  const saved = attempt.status === 'saved';
  const original = { ...draft.edit.original, ...attempt.confirmed };
  const current = editableTopicFields(draft);
  const confirmed = Object.entries(attempt.confirmed || {}).filter(([key, value]) => {
    const field = key as keyof TopicEditableFields;
    return (
      !sameEditValue(current[field], value) &&
      (draft.revision === attempt.revision ||
        (attempt.normalizedFrom &&
          Object.hasOwn(attempt.normalizedFrom, field) &&
          sameEditValue(current[field], attempt.normalizedFrom[field])))
    );
  });
  if (!saved && !confirmed.length && JSON.stringify(original) === JSON.stringify(draft.edit.original)) return draft;
  return {
    ...draft,
    ...Object.fromEntries(confirmed),
    ...(saved && attempt.additionalReward && draft.additionalReward === attempt.additionalReward
      ? { additionalReward: '' }
      : {}),
    edit: {
      ...draft.edit,
      original,
      ...(saved || attempt.status === 'partial' ? { confirmedAttemptId: attempt.id } : {})
    },
    revision: draft.revision + 1,
    updatedAt: Date.now()
  } as TopicDraft;
}

export function hasTopicEditChanges(draft: TopicDraft) {
  return Object.keys(topicEditChanges(draft)).length > 0 || Boolean(draft.edit && draft.additionalReward);
}

export function draftFromTopicEdit(context: TopicEditContext): TopicDraft {
  const value = emptyTopicDraft(context.source, context.identityKey);
  const { topicId, postId, original } = context;
  return {
    ...value,
    ...original,
    mode: 'source',
    edit: { topicId, postId, original },
    additionalReward: ''
  } as TopicDraft;
}

const linuxDoMetadataFields = ['categoryId', 'tags'] as const;

export function hasLinuxDoTopicMetadataConflict(draft: TopicDraft, context: TopicEditContext) {
  const edit = draft.edit;
  if (
    draft.source !== 'linuxdo' ||
    context.source !== 'linuxdo' ||
    !edit?.postId ||
    edit.postId !== context.postId ||
    edit.topicId !== context.topicId ||
    draft.identityKey !== context.identityKey
  )
    return false;
  const changes = topicEditChanges(draft);
  const changedFields = linuxDoMetadataFields.filter((field) => changes[field] !== undefined);
  return (
    changedFields.length > 0 &&
    changedFields.every((field) => context.permissions[field]) &&
    linuxDoMetadataFields.some((field) => !sameTopicField(edit.original[field], context.original[field]))
  );
}

export function validateTopicEdit(draft: TopicDraft, context: TopicEditContext): Record<string, string> {
  if (
    !draft.edit ||
    draft.source !== context.source ||
    draft.edit.topicId !== context.topicId ||
    draft.identityKey !== context.identityKey
  )
    return { body: '编辑目标或账号不一致，请重新进入' };
  const changes = topicEditChanges(draft);
  const validation = validateTopicDraft(draft, context.rules, context.original.tags);
  if (hasLinuxDoTopicMetadataConflict(draft, context)) {
    // Let the adapter return the current remote fields for conflict resolution.
    delete validation.categoryId;
    delete validation.tags;
  }
  const errors: Record<string, string> = {};
  for (const key of Object.keys(changes) as (keyof TopicEditableFields)[]) {
    if (!context.permissions[key]) errors[key] = '原站不允许修改此字段';
    else if (validation[key]) errors[key] = validation[key]!;
  }
  if (changes.categoryId !== undefined && validation.tags && !errors.tags) errors.tags = validation.tags;
  if (changes.body !== undefined && validation.attachments) errors.attachments = validation.attachments;
  if (changes.body !== undefined && validation.poll) errors.poll = validation.poll;
  if (
    draft.additionalReward &&
    (!context.permissions.additionalReward ||
      !/^\d+$/.test(draft.additionalReward) ||
      !Number.isSafeInteger(Number(draft.additionalReward)) ||
      Number(draft.additionalReward) <= 0)
  )
    errors.additionalReward = '追加悬赏必须为允许范围内的正整数';
  return errors;
}

export function topicEditConflict(original: TopicEditableFields, latest: TopicEditableFields) {
  return Object.keys(original).some(
    (key) => !sameTopicField(original[key as keyof TopicEditableFields], latest[key as keyof TopicEditableFields])
  );
}

export type LinuxDoTemplate = { id: string; title: string; content: string };
