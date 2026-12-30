import type {
  FeedSource,
  Reply,
  Source,
  SourceErrorInfo,
  SourceErrorKind,
  SourceErrors,
  TopicDetail
} from '@/domain/forum/models';
import type { SourceReadAction } from '@/domain/forum/readPlan';
import { isSessionSource } from '@/domain/forum/sourceCatalog';
import { isCanceledRequest, isNetworkRequestFailure } from '@/platform/network/errors';
import { RequestTimeoutError } from '@/platform/network/request';

// A topic endpoint can revoke access even during a reply read. Keep its
// original status and account signals for the gateway; a bare 403 is insufficient.
export class RestrictedTopicError extends Error {
  constructor(
    readonly topic: TopicDetail,
    cause: Error
  ) {
    super(cause.message);
    Object.assign(this, cause);
  }
}

const KNOWN_ERROR_KINDS = new Set<SourceErrorKind>([
  'login-required',
  'login-expired',
  'verification-required',
  'permission-denied',
  'ordinary'
]);

const errorField = (error: unknown, key: string) =>
  error && typeof error === 'object' ? (error as Record<string, unknown>)[key] : undefined;

// Preserve the original error type for verification, cancellation and network diagnostics.
export function withReplyDeletions(error: Error, replyDeletions: ReadonlyMap<number, Reply | null>) {
  return Object.assign(error, { replyDeletions, retryable: true });
}

export function replyDeletionsFromError(error: unknown): ReadonlyMap<number, Reply | null> | undefined {
  const changes = errorField(error, 'replyDeletions');
  if (changes instanceof Map) return changes;
}

export function applyReplyDeletions(rows: Reply[], changes?: ReadonlyMap<number, Reply | null>) {
  if (!changes?.size || !rows.some((row) => row.commentId && changes.has(row.commentId))) return rows;
  return rows.flatMap((row) =>
    row.commentId && changes.has(row.commentId) ? (changes.get(row.commentId) ?? []) : row
  );
}

export function errorRequiresAccountRecheck(error: unknown) {
  return errorField(error, 'reason') === 'account-recheck-required';
}

function classifiedKind(error: unknown): SourceErrorKind {
  const kind = errorField(error, 'kind');
  if (typeof kind === 'string' && KNOWN_ERROR_KINDS.has(kind as SourceErrorKind)) return kind as SourceErrorKind;
  const reason = errorField(error, 'reason');
  if (errorField(error, 'verificationRequired') || reason === 'cloudflare' || reason === 'verification')
    return 'verification-required';
  if (errorField(error, 'loginRequired')) return reason === 'expired' ? 'login-expired' : 'login-required';
  const rawStatus = errorField(error, 'status') ?? errorField(error, 'statusCode');
  const status = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus) || 0;
  if (status === 401) return 'login-expired';
  if (status === 403) return 'permission-denied';
  return 'ordinary';
}

function classifySourceError(source: FeedSource, error: unknown): Omit<SourceErrorInfo, 'message'> {
  const reason =
    errorField(error, 'reason') ??
    (isNetworkRequestFailure(error) ? 'network_error' : error instanceof RequestTimeoutError ? 'timeout' : undefined);
  if (source === 'nodeseek' && errorField(error, 'source') === 'nodeseek' && reason === 'cloudflare') {
    return { kind: 'verification-required', reason, verificationRequired: true };
  }
  const kind = classifiedKind(error);
  return {
    kind,
    ...(typeof reason === 'string' ? { reason } : {}),
    ...(errorField(error, 'loginRequired') ? { loginRequired: true } : {}),
    ...(errorField(error, 'retryable') ? { retryable: true } : {}),
    ...(kind === 'verification-required' ? { verificationRequired: true } : {})
  };
}

export function sourceErrorFromUnknown(source: FeedSource, error: unknown): SourceErrorInfo {
  const rawMessage = errorField(error, 'message');
  const message = typeof rawMessage === 'string' ? rawMessage : String(error || '读取失败');
  return { message, ...classifySourceError(source, error) };
}

// The catalog and the single-site Feed observe the same query. Only the original
// recovery action may retry a challenged directory after its WebView closes.
export function siteReadVerificationRequired(source: FeedSource, error: unknown) {
  return (
    (source === 'nodeseek' || source === 'yaohuo') &&
    classifySourceError(source, error).kind === 'verification-required'
  );
}

export function sourceReadRecoveryOutcome(
  source: FeedSource,
  error: unknown
): 'failed' | 'verification-required' | 'stale' {
  if (isCanceledRequest(error)) return 'stale';
  return classifySourceError(source, error).kind === 'verification-required' ? 'verification-required' : 'failed';
}

export function yaohuoErrorRequiresLoginPanel(error?: SourceErrorInfo) {
  return error?.kind === 'login-required' || error?.kind === 'login-expired';
}

export function sourceReadAction(source: Source, error: SourceErrorInfo): SourceReadAction | null {
  if (error.kind === 'verification-required' && isSessionSource(source))
    return { type: 'verify', source, message: error.message };
  if (source === 'yaohuo' && yaohuoErrorRequiresLoginPanel(error))
    return { type: 'login', source, message: error.message };
  return null;
}

export function formatSourceErrorMessages(errors: SourceErrors, sourceLabel: (source: FeedSource) => string) {
  return Object.entries(errors)
    .map(([sourceName, error]) => `${sourceLabel(sourceName as FeedSource)}：${error?.message || ''}`)
    .join('；');
}
