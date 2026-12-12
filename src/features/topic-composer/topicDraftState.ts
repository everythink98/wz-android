import type { TopicDraft, TopicSubmissionAttempt } from '@/domain/forum/topicComposer';

// Verified files keep their object identity. WebView snapshots may contain new copies of the same polls.
export function sameDraftItems<T>(left: readonly T[], right: readonly T[]) {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((item, index) => item === right[index]) || JSON.stringify(left) === JSON.stringify(right);
}

export function isUnresolvedSubmission(attempt: TopicSubmissionAttempt | null) {
  return attempt?.status === 'sending' || attempt?.status === 'unknown';
}

export function isAcceptedCreation(status: TopicSubmissionAttempt['status']) {
  return status === 'posted' || status === 'enqueued';
}

export function savedThisRevision(draft: TopicDraft | null, attempt: TopicSubmissionAttempt | null) {
  return attempt?.status === 'saved' && attempt.draftId === draft?.id && attempt.revision === draft.revision;
}

// An unresolved submission still blocks a replacement draft for the same account and target.
export function restoredSubmission(draft: TopicDraft, attempt: TopicSubmissionAttempt | null) {
  if (!attempt || isUnresolvedSubmission(attempt)) return attempt;
  if (attempt.draftId !== draft.id || (attempt.status === 'saved' && attempt.revision !== draft.revision)) return null;
  return attempt;
}
