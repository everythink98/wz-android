import type { FeedSource, Source, SourceErrorInfo, SourceErrorKind, SourceErrors } from '@/domain/forum/models';
import type { SourceReadAction } from '@/domain/forum/readPlan';
import { isSessionSource } from '@/domain/forum/sourceCatalog';
import { isCanceledRequest } from '@/platform/network/errors';

const KNOWN_ERROR_KINDS = new Set<SourceErrorKind>([
  'login-required',
  'login-expired',
  'verification-required',
  'permission-denied',
  'ordinary'
]);

const errorField = (error: unknown, key: string) =>
  error && typeof error === 'object' ? (error as Record<string, unknown>)[key] : undefined;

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

export function sourceErrorFromUnknown(source: FeedSource, error: unknown): SourceErrorInfo {
  const rawMessage = errorField(error, 'message');
  const message = typeof rawMessage === 'string' ? rawMessage : String(error || '读取失败');
  const reason = errorField(error, 'reason');
  const kind = classifiedKind(error);
  if (source === 'nodeseek' && errorField(error, 'source') === 'nodeseek' && reason === 'cloudflare') {
    return { message, kind, reason: 'cloudflare', verificationRequired: true };
  }
  return {
    message,
    kind,
    ...(typeof reason === 'string' ? { reason } : {}),
    ...(errorField(error, 'loginRequired') ? { loginRequired: true } : {}),
    ...(errorField(error, 'retryable') ? { retryable: true } : {}),
    ...(kind === 'verification-required' ? { verificationRequired: true } : {})
  };
}

// The catalog and the single-site Feed observe the same query. Only the original
// recovery action may retry a challenged directory after its WebView closes.
export function siteReadVerificationRequired(source: FeedSource, error: unknown) {
  return (source === 'nodeseek' || source === 'yaohuo') && classifiedKind(error) === 'verification-required';
}

export function sourceReadRecoveryOutcome(
  source: FeedSource,
  error: unknown
): 'failed' | 'verification-required' | 'stale' {
  if (isCanceledRequest(error)) return 'stale';
  return sourceErrorFromUnknown(source, error).kind === 'verification-required' ? 'verification-required' : 'failed';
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

export function linuxDoVerificationNavigationMessage(
  source: FeedSource,
  errors: SourceErrors,
  fallback = 'linux.do 需要完成 Cloudflare 验证'
) {
  return (source === 'all' || source === 'linuxdo') && errors.linuxdo?.kind === 'verification-required'
    ? errors.linuxdo.message || fallback
    : '';
}
