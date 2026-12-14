import type { TopicDraft, TopicSubmissionAttempt } from '@/domain/forum/topicComposer';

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
