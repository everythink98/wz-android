import { sameDraftItems, type ComposerSnapshot } from './structuredComposer';
import { applyTopicEditReceipt, topicDraftTarget, type TopicDraft, type TopicSubmissionAttempt } from './topicComposer';

export function sameTopicSubmission(left: TopicSubmissionAttempt, right: TopicSubmissionAttempt) {
  return (
    left.id === right.id &&
    left.source === right.source &&
    left.identityKey === right.identityKey &&
    (left.target ?? 'create') === (right.target ?? 'create') &&
    left.draftId === right.draftId &&
    left.revision === right.revision
  );
}

export function isUnresolvedSubmission(attempt: TopicSubmissionAttempt | null) {
  return attempt?.status === 'sending' || attempt?.status === 'unknown';
}

export function manualSubmissionOutcome(attempt: TopicSubmissionAttempt | null) {
  if (attempt?.status !== 'unknown' || attempt.additionalReward) return;
  return !attempt.target || attempt.target === 'create' ? 'posted' : 'saved';
}

function isAcceptedCreation(status: TopicSubmissionAttempt['status']) {
  return status === 'posted' || status === 'enqueued';
}

export function isCompletedSubmission(status: TopicSubmissionAttempt['status']) {
  return status === 'saved' || isAcceptedCreation(status);
}

// Both the editor and the transaction must decide from the revision they actually see.
export function draftDisposition(draft: TopicDraft | null, attempt: TopicSubmissionAttempt) {
  if (
    !draft ||
    draft.id !== attempt.draftId ||
    draft.source !== attempt.source ||
    draft.identityKey !== attempt.identityKey ||
    topicDraftTarget(draft) !== (attempt.target ?? 'create')
  )
    return 'other-draft';
  if (!isCompletedSubmission(attempt.status)) return 'unsettled';
  if (draft.revision > attempt.revision) return 'continue';
  if (draft.revision < attempt.revision) return 'older';
  if (
    draft.attachments.some(
      (file) => file.status === 'unknown' || (attempt.status === 'saved' && file.status !== 'uploaded')
    )
  )
    return 'keep-files';
  return 'consume';
}

function savedThisRevision(draft: TopicDraft | null, attempt: TopicSubmissionAttempt | null) {
  if (attempt?.status !== 'saved') return false;
  const disposition = draftDisposition(draft, attempt);
  return disposition === 'consume' || disposition === 'keep-files';
}

// An unresolved submission still blocks a replacement draft for the same account and target.
export function restoredSubmission(draft: TopicDraft, attempt: TopicSubmissionAttempt | null) {
  if (!attempt || isUnresolvedSubmission(attempt)) return attempt;
  if (attempt.status === 'saved') return savedThisRevision(draft, attempt) ? attempt : null;
  if (draftDisposition(draft, attempt) === 'other-draft') return null;
  return attempt;
}

// The editor restarts at zero after each INIT. Its first rendering can normalize the
// original markup, so only a user edit may replace the draft's text and poll payload.
export function applyTopicDraftSnapshot(
  current: TopicDraft,
  snapshot: ComposerSnapshot,
  stored: boolean,
  receipt: TopicSubmissionAttempt | null
) {
  const changedBody =
    snapshot.revision !== 0 &&
    (current.body !== snapshot.markdown ||
      !sameDraftItems(current.pendingNodeSeekPolls, snapshot.pendingNodeSeekPolls));
  if (!changedBody && (current.mode === snapshot.mode || (snapshot.revision === 0 && current.edit))) return;
  if (!snapshot.revision && !stored && !current.revision)
    return { draft: { ...current, mode: snapshot.mode }, changedBody };

  const next = {
    ...current,
    ...(changedBody && { body: snapshot.markdown, pendingNodeSeekPolls: snapshot.pendingNodeSeekPolls }),
    mode: snapshot.mode,
    revision: current.revision + 1,
    updatedAt: changedBody ? Date.now() : current.updatedAt
  };
  const draft = receipt && savedThisRevision(current, receipt) ? applyTopicEditReceipt(next, receipt) : next;
  return { draft, changedBody };
}
