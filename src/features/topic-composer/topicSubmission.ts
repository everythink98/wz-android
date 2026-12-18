import {
  normalizedTopicEditInput,
  topicDraftTarget,
  topicEditChanges,
  topicSubmissionWithReceipt,
  type TopicDraft,
  type TopicEditContext,
  type TopicSubmissionAttempt,
  type TopicSubmissionReceipt
} from '@/domain/forum/topicComposer';
import { errorMessage } from '@/platform/network/errors';
import { withRequestBeforeSend, type Fetcher } from '@/platform/network/request';
import {
  beginTopicSubmissionAttempt,
  checkpointTopicEdit,
  readTopicSubmissionAttempt,
  settleTopicSubmissionAttempt
} from '@/platform/persistence/topicDrafts';
import { materializePendingNodeSeekPolls } from '@/sources/pendingNodeSeekPolls';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { nodeSeekTopicActions } from '@/sources/topicActionGateway';
import { publishTopic, saveTopicEdit } from '@/sources/topicPublishing';

function identifier() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export async function recordTopicSubmission(value: TopicDraft, editing: boolean) {
  const submission: TopicSubmissionAttempt = {
    id: identifier(),
    source: value.source,
    identityKey: value.identityKey,
    ...(editing ? { target: topicDraftTarget(value) } : {}),
    ...(editing && value.additionalReward ? { additionalReward: value.additionalReward } : {}),
    draftId: value.id,
    revision: value.revision,
    startedAt: Date.now(),
    status: 'sending'
  };
  await beginTopicSubmissionAttempt(submission);

  return submission;
}

// A child poll owns its delivery state. Only the main write can leave the topic awaiting reconciliation.
export async function sendRecordedTopic({
  submission,
  draft,
  editing,
  access,
  assertCurrent,
  confirmReplacement,
  notify
}: {
  submission: TopicSubmissionAttempt;
  draft: TopicDraft;
  editing: TopicEditContext | null | undefined;
  access: { fetcher: Fetcher; accountFetcher: Fetcher; userAgent: string };
  assertCurrent: () => void;
  confirmReplacement: () => Promise<boolean>;
  notify: (message: string) => void;
}) {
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
        const response = await nodeSeekTopicActions.createPoll({ poll })({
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
  if (stored?.id === attempt.id && stored.draftId === attempt.draftId && stored.revision === attempt.revision)
    return stored;
  return topicSubmissionWithReceipt(attempt, {
    status: 'unknown',
    message: '本机提交记录已变化，请先到原站核对，勿重复提交'
  });
}

export async function receiptAfterFailure(
  attempt: TopicSubmissionAttempt,
  mayHaveSent: boolean,
  cause: unknown,
  result?: TopicSubmissionReceipt
) {
  if (result)
    return topicSubmissionWithReceipt(attempt, {
      status: 'unknown',
      message: '原站已返回结果，但本机记录保存失败，请先到原站核对，勿重复提交',
      ...('confirmed' in result && result.confirmed ? { confirmed: result.confirmed } : {})
    });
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
