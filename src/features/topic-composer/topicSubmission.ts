import { firstNodeSeekStardustIssue, validatePendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import {
  topicDraftTarget,
  topicEditChanges,
  normalizedTopicEditInput,
  requiredTagGroupMessage,
  sameTopicTag,
  validateTopicDraft,
  validateTopicEdit,
  type TopicDraft,
  type TopicEditContext,
  type TopicCreationContext,
  type TopicSubmissionAttempt,
  type TopicEditResult,
  type CreateTopicResult
} from '@/domain/forum/topicComposer';
import { errorMessage } from '@/platform/network/errors';
import { type Fetcher, withRequestBeforeSend } from '@/platform/network/request';
import { writeFailureOutcome } from '@/platform/network/writeOutcome';
import { beginTopicSubmissionAttempt, checkpointTopicEdit } from '@/platform/persistence/topicDrafts';
import { YaohuoEditPasswordRequired, type YaohuoTopicPage } from '@/domain/forum/yaohuoTopicManagement';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { materializePendingNodeSeekPolls } from '@/sources/pendingNodeSeekPolls';
import { publishTopic, saveTopicEdit, searchLinuxDoTopicTags } from '@/sources/topicPublishing';

type TopicAccess = { fetcher: Fetcher; userAgent: string };
type Editing = TopicEditContext | null | undefined;
export type TopicBodyIssue = {
  draftId: string;
  body: string;
  polls: TopicDraft['pendingNodeSeekPolls'];
  message: string;
};
export function validateTopicSubmission(
  value: TopicDraft,
  rules: TopicCreationContext,
  editing: Editing,
  issue: TopicBodyIssue | null,
  memberId?: string
) {
  const errors = editing ? validateTopicEdit(value, editing) : validateTopicDraft(value, rules);
  const { source, body, pendingNodeSeekPolls } = value;
  if (source === 'linuxdo' && editing && topicEditChanges(value).body === undefined) return errors;
  if (
    issue &&
    issue.draftId === value.id &&
    issue.body === body &&
    JSON.stringify(issue.polls) === JSON.stringify(pendingNodeSeekPolls)
  )
    errors.body = issue.message;
  if (source === 'nodeseek') {
    const problem = firstNodeSeekStardustIssue(body, memberId);
    if (problem) errors.body ??= problem;
    try {
      pendingNodeSeekPolls.forEach(validatePendingNodeSeekPoll);
    } catch (e) {
      errors.poll = errorMessage(e);
    }
  }
  return errors;
}
type Prompt = [title: string, message: string, label: string];
export function submissionReviewPrompt(decision: 'saved' | 'posted' | 'not-posted', editing: boolean): Prompt {
  const verb = editing ? '保存' : '发布';
  return decision === 'not-posted'
    ? ['确认原站未' + verb, '请先到原站核对。确认后可以再次提交，若原站已收到，可能造成重复。', '已核对，未' + verb]
    : ['确认原站已' + verb, '将按原提交版本更新本机草稿。之后输入的内容会保留。', '确认已' + verb];
}
export function topicSubmissionConfirmations(draft: TopicDraft, rules: TopicCreationContext): Prompt[] {
  const prompts: Prompt[] = [];
  const action = draft.edit ? '保存' : '发布';
  function cost(text: string) {
    prompts.push(['确认' + action, text + '，继续' + action + '？', '确认' + action]);
  }
  if (draft.source === 'nodeseek' && rules.source === 'nodeseek') {
    if (draft.edit && draft.rank === 255 && draft.edit.original.rank !== 255) cost('将公开主题改为私有需支付 10 鸡腿');
    if (!draft.edit && draft.categoryId === 'inside') cost('发布到内板需支付 ' + rules.insideFee + ' 鸡腿');
  }
  if (draft.source === 'yaohuo') {
    const reward = draft.edit ? draft.additionalReward : draft.kind === 'normal' ? draft.reward : undefined;
    if (reward) cost((draft.edit ? '追加悬赏 ' : '悬赏 ') + reward + ' 妖晶');
    if (!draft.edit) {
      const gift =
        draft.kind === 'gift' ? draft.gift : draft.kind === 'poll' && draft.poll.giftEnabled ? draft.poll : undefined;
      if (gift) cost('发放 ' + gift.total + ' 妖晶，每人 ' + gift.perPerson + ' 妖晶');
    }
  }
  return prompts;
}

export async function linuxDoSubmissionTagIssue(
  draft: Extract<TopicDraft, { source: 'linuxdo' }>,
  editing: Editing,
  access: TopicAccess,
  assertCurrent: () => void
) {
  const changes = editing && topicEditChanges(draft);
  if (changes && !changes.categoryId && !changes.tags) return;
  const { categoryId, tags } = draft;
  const lookup = (query: string, selectedTags: typeof tags) => {
    assertCurrent();
    return searchLinuxDoTopicTags({
      ...access,
      categoryId,
      query,
      selectedTags,
      expectedIdentityKey: draft.identityKey
    });
  };
  const rules = await lookup('', tags);
  if (rules.requiredGroup) return requiredTagGroupMessage(rules.requiredGroup);
  if (rules.forbidden) return rules.forbiddenMessage || rules.forbidden;
  for (const tag of tags) {
    const found = await lookup(
      tag.name,
      tags.filter((other) => other !== tag)
    );
    const match = found.tags.find((t) => sameTopicTag(tag, t) || t.name.toLowerCase() === tag.name.toLowerCase());
    if (found.forbidden) return found.forbiddenMessage || found.forbidden;
    if (match?.disabled || match?.id !== tag.id) return match?.disabledReason || '请重新选择标签「' + tag.name + '」';
  }
}

type TopicSubmission = {
  draft: TopicDraft;
  editing: Editing;
  access: TopicAccess;
  assertCurrent: () => void;
  confirmReplacement: () => Promise<boolean>;
  notify: (message: string) => void;
  onSending: (attempt: TopicSubmissionAttempt) => void;
};

async function prepareBody({ draft, access, assertCurrent, confirmReplacement, notify }: TopicSubmission) {
  if (draft.source !== 'nodeseek') return draft.body;
  return materializePendingNodeSeekPolls({
    content: draft.body,
    polls: draft.pendingNodeSeekPolls,
    identityKey: draft.identityKey,
    assertCurrent,
    confirmReplacement,
    notify,
    createPoll: (request, dispatch) =>
      request.send({
        userAgent: access.userAgent,
        fetcher: withRequestBeforeSend(access.fetcher, assertCurrent, dispatch)
      })
  });
}

export type TopicSubmissionOutcome = {
  sent: TopicSubmissionAttempt;
  result: CreateTopicResult | TopicEditResult;
  editPassword?: YaohuoTopicPage;
};

let serial = 0;
export async function submitTopicDraft(input: TopicSubmission): Promise<TopicSubmissionOutcome> {
  const { draft, editing, assertCurrent, access } = input;
  const { source, id: draftId, revision, identityKey, additionalReward } = draft;
  assertCurrent();
  const startedAt = Date.now();
  let sent: TopicSubmissionAttempt = {
    id: startedAt + '-' + ++serial,
    source,
    draftId,
    revision,
    identityKey,
    startedAt,
    target: topicDraftTarget(draft),
    status: 'sending',
    ...(editing ? { submitted: topicEditChanges(draft), additionalReward } : {})
  };
  await beginTopicSubmissionAttempt(sent);
  const dispatch = { mayHaveSent: false };
  let result: CreateTopicResult | TopicEditResult;
  try {
    // Once journaled, even a cancellation before dispatch needs a local receipt.
    input.onSending(sent);
    assertCurrent();
    const body = await prepareBody(input);
    assertCurrent();
    // Only the opening post's POST/PUT can lose its receipt. Form and CSRF reads
    // still check ownership, and a child poll has its own dispatch record.
    const read = withRequestBeforeSend(access.fetcher, assertCurrent);
    const write = withRequestBeforeSend(access.fetcher, assertCurrent, dispatch);
    const fetcher: Fetcher = (url, init) =>
      (init?.method === 'POST' || init?.method === 'PUT' ? write : read)(url, init);
    const { userAgent } = access;
    if (!editing) result = await publishTopic({ userAgent, fetcher, input: { draft, body } });
    else {
      const submitted = { ...draft, body };
      if (body !== draft.body) {
        const fields = topicEditChanges(submitted);
        const checkpoint = { submitted: fields, normalizedFrom: normalizedTopicEditInput(draft, fields) };
        await checkpointTopicEdit(sent, checkpoint);
        sent = { ...sent, ...checkpoint };
        assertCurrent();
      }
      result = await saveTopicEdit({
        userAgent,
        fetcher,
        draft: submitted,
        context: editing,
        checkpoint: (confirmed) =>
          checkpointTopicEdit(sent, { confirmed, normalizedFrom: normalizedTopicEditInput(draft, confirmed) })
      });
      if (result.status === 'saved' && draft.source !== 'linuxdo' && !result.confirmed)
        result = { ...result, confirmed: sent.submitted };
    }
  } catch (cause) {
    const outcome = writeFailureOutcome({ dispatchState: dispatch }, cause);
    const uncertain = outcome === 'uncertain';
    return {
      sent,
      editPassword: outcome === 'not-sent' && cause instanceof YaohuoEditPasswordRequired ? cause.page : undefined,
      result: {
        status: uncertain ? 'unknown' : 'rejected',
        message: uncertain ? '提交结果未知，请先到原站核对，勿重复提交' : errorMessage(cause),
        ...(sourceErrorFromUnknown(source, cause).kind === 'verification-required' && { verificationRequired: true })
      }
    };
  }
  const acknowledged: TopicSubmissionAttempt = editing
    ? { ...sent, normalizedFrom: normalizedTopicEditInput(draft, 'confirmed' in result ? result.confirmed : undefined) }
    : sent;
  return { sent: acknowledged, result };
}
