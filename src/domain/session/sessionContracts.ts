import type { SourceErrorInfo } from '@/domain/forum/models';
import type { SessionSource } from '@/domain/forum/sourceCatalog';
import type { SiteSessionState } from './siteSessionState';
import type { AuthSurfaceCloseReason, AuthSurfaceHandoff } from './authSurfaceCoordinator';

export type LinuxDoPacketAuthorization = {
  ready: Promise<void>;
  isActive: () => boolean;
  onRevoked: (listener: () => void) => () => void;
  observeMount: (mounted: boolean) => void;
  close: (reason: AuthSurfaceCloseReason, handoff?: AuthSurfaceHandoff) => Promise<boolean>;
};

export type CredentialSite = SessionSource;

export type NotificationSessionAccess = 'foreground-read' | 'settled-session' | 'background-registration';

export type RequestAccountRecheck = (
  source: SessionSource,
  requestSessionEpoch: number,
  parentTraceId?: string
) => void | Promise<boolean>;

export type AccountReconcileResult =
  | { status: 'anonymous' | 'changed' | 'same'; session: SiteSessionState; partial?: boolean }
  | { status: 'stale' }
  | { status: 'unknown'; error: string; errorInfo: SourceErrorInfo };

export type ReadResumeOutcome = 'completed' | 'failed' | 'verification-required' | 'stale';

export type LinuxDoReadingRecovery = {
  kind: 'reading';
  batchId: number;
  isCurrent: () => boolean;
  isExpired?: () => boolean;
  failureMessage?: string;
  resume: () => Promise<ReadResumeOutcome>;
  cancel: () => void;
};
