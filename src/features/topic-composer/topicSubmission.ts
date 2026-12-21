import {
  hasLinuxDoTopicMetadataConflict,
  sameTopicTag,
  type CreateTopicResult,
  type TopicEditResult,
  type TopicCreationContext,
  normalizedTopicEditInput,
  topicDraftTarget,
  topicEditChanges,
  topicSubmissionWithReceipt,
  type TopicDraft,
  type TopicEditContext,
  type TopicSubmissionAttempt,
  type TopicSubmissionReceipt
} from '@/domain/forum/topicComposer';
import { sameTopicSubmission } from '@/domain/forum/topicDraftState';
import { errorMessage } from '@/platform/network/errors';
import { withRequestBeforeSend, type Fetcher, type RequestDispatchState } from '@/platform/network/request';
import {
  beginTopicSubmissionAttempt,
  checkpointTopicEdit,
  readTopicSubmissionAttempt,
  settleTopicSubmissionAttempt
} from '@/platform/persistence/topicDrafts';
import { materializePendingNodeSeekPolls } from '@/sources/pendingNodeSeekPolls';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { nodeSeekTopicActions } from '@/sources/topicActionGateway';
import { publishTopic, saveTopicEdit, searchLinuxDoTopicTags } from '@/sources/topicPublishing';

type TopicAccess = { fetcher: Fetcher; accountFetcher: Fetcher; userAgent: string };

export function topicSubmissionConfirmations(draft: TopicDraft, rules: TopicCreationContext) {
  const confirmations: [title: string, message: string, label: string][] = [];
  if (draft.edit) {
    if (draft.source === 'nodeseek' && draft.rank === 255 && draft.edit.original.rank !== 255)
      confirmations.push(['改为私有帖子', '原站将收取 10 鸡腿。', '确认保存']);
    if (draft.additionalReward)
      confirmations.push(['确认追加悬赏', `本次将追加 ${draft.additionalReward} 妖晶。`, '确认保存']);
  } else if (draft.source === 'nodeseek' && rules.source === 'nodeseek' && draft.categoryId === 'inside') {
    confirmations.push(['发布到内版', `本次发布将收取 ${rules.insideFee} 鸡腿。`, '确认发布']);
  } else if (draft.source === 'yaohuo') {
    const amount =
      draft.kind === 'gift'
        ? draft.gift.total
        : draft.kind === 'poll' && draft.poll.giftEnabled
          ? draft.poll.total
          : draft.kind === 'normal'
            ? draft.reward
            : '';
    if (amount) confirmations.push(['确认发布金额', `本帖包含 ${amount} 妖晶的悬赏或派币设置。`, '确认发布']);
  }
  return confirmations;
}

export async function linuxDoSubmissionTagIssue(
  draft: Extract<TopicDraft, { source: 'linuxdo' }>,
  editing: TopicEditContext | null | undefined,
  access: TopicAccess,
  assertCurrent: () => void
) {
  if (editing && hasLinuxDoTopicMetadataConflict(draft, editing)) return;
  const search = async (query: string) => {
    assertCurrent();
    const latest = await searchLinuxDoTopicTags({
      ...access,
      categoryId: draft.categoryId,
      selectedTags: draft.tags,
      query
    });
    assertCurrent();
    return latest;
  };
  if (!editing) {
    const { forbidden, forbiddenMessage, requiredGroup } = await search('');
    if (forbidden || forbiddenMessage) return forbiddenMessage || `此标签不可使用：${forbidden}`;
    if (requiredGroup) return `请从${requiredGroup.name}选择至少 ${requiredGroup.minCount} 个标签`;
  }
  const original = draft.edit?.original.tags ?? [];
  for (const tag of draft.tags) {
    if (tag.id || original.some((known) => sameTopicTag(tag, known))) continue;
    const latest = await search(tag.name);
    const match = latest.tags.find((known) => sameTopicTag(tag, known));
    if (latest.forbiddenMessage) return latest.forbiddenMessage;
    if (latest.forbidden || match?.disabled) return match?.disabledReason || `此标签不可使用：${tag.name}`;
    if (match) return `标签「${match.name}」已存在，请从原站结果重新选择`;
  }
}

type TopicSubmission = {
  draft: TopicDraft;
  editing: TopicEditContext | null | undefined;
  access: TopicAccess;
  assertCurrent(): void;
  confirmReplacement(): Promise<boolean>;
  notify(message: string): void;
  dispatchState: RequestDispatchState;
  onSending(attempt: TopicSubmissionAttempt): void;
  settle(
    attempt: TopicSubmissionAttempt,
    result: CreateTopicResult | TopicEditResult
  ): Promise<TopicSubmissionAttempt | null>;
};

export async function submitTopicDraft(input: TopicSubmission) {
  const { draft } = input;
  input.assertCurrent();
  const submission: TopicSubmissionAttempt = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    source: draft.source,
    identityKey: draft.identityKey,
    ...(draft.edit ? { target: topicDraftTarget(draft) } : {}),
    ...(draft.edit && draft.additionalReward ? { additionalReward: draft.additionalReward } : {}),
    draftId: draft.id,
    revision: draft.revision,
    startedAt: Date.now(),
    status: 'sending'
  };
  await beginTopicSubmissionAttempt(submission);

  let response;
  try {
    // Storage can finish after an account or draft switch. The old attempt still needs a receipt.
    input.assertCurrent();
    input.onSending(submission);
    response = await sendRecordedTopic(submission, input);
  } catch (cause) {
    const receipt = await receiptAfterFailure(submission, input.dispatchState.mayHaveSent, cause);
    return { kind: 'send-error' as const, receipt, cause };
  }

  const { result, acknowledged } = response;
  try {
    const receipt = await input.settle(acknowledged, result);
    return { kind: 'settled' as const, receipt, result };
  } catch {
    // A server response already arrived. Never reinterpret a local failure as a failed write.
    return { kind: 'receipt-error' as const, draft, receipt: topicSubmissionWithReceipt(acknowledged, result), result };
  }
}

// A child poll owns its delivery state. Only the main write can leave the topic awaiting reconciliation.
async function sendRecordedTopic(
  submission: TopicSubmissionAttempt,
  { draft, editing, access, assertCurrent, confirmReplacement, notify }: TopicSubmission
) {
  let body = draft.body;
  if (draft.source === 'nodeseek' && (!editing || draft.pendingNodeSeekPolls.length)) {
    body = await materializePendingNodeSeekPolls({
      content: body,
      polls: draft.pendingNodeSeekPolls,
      identityKey: draft.identityKey,
      assertCurrent,
      confirmReplacement,
      notify,
      createPoll: async (poll, options) => {
        const response = await nodeSeekTopicActions.createPoll({ poll }).send({
          fetcher: withRequestBeforeSend(access.accountFetcher, assertCurrent, options.dispatchState),
          userAgent: access.userAgent
        });
        await options.persistResult(response);
        assertCurrent();
        return response;
      }
    });
  }
  assertCurrent();
  const fetcher = withRequestBeforeSend(access.fetcher, assertCurrent);

  if (!editing) {
    const result = await publishTopic({ input: { draft, body }, fetcher, userAgent: access.userAgent });
    return { acknowledged: submission, result };
  }
  const sentDraft = { ...draft, body };
  const response = await saveTopicEdit({
    draft: sentDraft,
    fetcher,
    userAgent: access.userAgent,
    context: editing,
    checkpoint: (fields) => checkpointTopicEdit(submission, fields, normalizedTopicEditInput(draft, fields))
  });
  const result =
    response.status === 'saved'
      ? { ...response, confirmed: { ...topicEditChanges(sentDraft), ...response.confirmed } }
      : response;
  const acknowledged = { ...submission, normalizedFrom: normalizedTopicEditInput(draft, result.confirmed) };
  return { acknowledged, result };
}

export async function readReconciledAttempt(attempt: TopicSubmissionAttempt) {
  const stored = await readTopicSubmissionAttempt(attempt.source, attempt.identityKey, attempt.target);
  if (stored && sameTopicSubmission(stored, attempt)) return stored;
  return topicSubmissionWithReceipt(attempt, {
    status: 'unknown',
    message: '本机提交记录已变化，请先到原站核对，勿重复提交'
  });
}

async function receiptAfterFailure(attempt: TopicSubmissionAttempt, mayHaveSent: boolean, cause: unknown) {
  const verificationRequired =
    attempt.source === 'linuxdo' && sourceErrorFromUnknown('linuxdo', cause).kind === 'verification-required';
  const failure: TopicSubmissionReceipt = {
    status: mayHaveSent ? 'unknown' : 'rejected',
    message: mayHaveSent ? '提交结果未知，请先到原站核对，勿重复提交' : errorMessage(cause),
    ...(verificationRequired ? { verificationRequired: true } : {})
  };
  try {
    await settleTopicSubmissionAttempt(attempt, failure);
    return await readReconciledAttempt(attempt);
  } catch {
    return topicSubmissionWithReceipt(attempt, {
      status: 'unknown',
      message: '本机记录保存失败，请先到原站核对，勿重复提交'
    });
  }
}
