import type { ForumReadPlan } from '@/domain/forum/readPlan';
import type { LinuxDoReadingRecovery, ReadResumeOutcome } from '@/domain/session/sessionContracts';

export type ReadRecovery = {
  queryKey: readonly unknown[];
  // Without the original read plans a recovery always requires a confirmed session.
  plans?: readonly ForumReadPlan[];
  // A new user request may retry an error whose automatic prompt was dismissed.
  explicit?: true;
  // An aggregate read and its per-source view can report the same block.
  dismissalGroup?: object;
  // Only the owner can identify the original visit, even when the query key is reused.
  isCurrent: () => boolean;
  // The local owner is responsible for canceling its read when provided.
  cancel?: () => void;
  resume: (signal?: AbortSignal) => Promise<ReadResumeOutcome>;
};

export type LinuxDoVerificationRecovery = ReadRecovery | LinuxDoReadingRecovery;

type LinuxDoWebsiteVerification = { kind: 'website'; isCurrent: () => boolean };
export type AccountVerificationRequest = ReadRecovery | LinuxDoWebsiteVerification;
export type LinuxDoVerificationRequest = AccountVerificationRequest | LinuxDoReadingRecovery;
