import { sourceForForumHost, sessionSources, sourceValues as registeredSources } from '@/domain/forum/sourceCatalog';

export type DiagnosticArea =
  | 'app'
  | 'navigation'
  | 'feed'
  | 'search'
  | 'topic'
  | 'reply'
  | 'user'
  | 'source'
  | 'network'
  | 'session'
  | 'credential'
  | 'webview'
  | 'proxy'
  | 'reader-data'
  | 'backup'
  | 'update'
  | 'media'
  | 'diagnostic';

export type DiagnosticPhase =
  'intent' | 'guard' | 'credential' | 'transport' | 'parse' | 'apply' | 'persist' | 'rollback' | 'finish';

export type DiagnosticOutcome = 'success' | 'partial' | 'blocked' | 'noop' | 'canceled' | 'stale' | 'failure';

const DIAGNOSTIC_REASONS = [
  'scroll_anchor_reset',
  'scroll_reattach',
  'canceled',
  'timeout',
  'preparation_timeout',
  'login_required',
  'verification_required',
  'permission_denied',
  'network_error',
  'dns_error',
  'tls_error',
  'http_error',
  'invalid_response',
  'image_conversion_failed',
  'upload_rejected',
  'stale',
  'busy',
  'not_ready',
  'missing_credential',
  'storage_error',
  'parse_empty',
  'site_notice',
  'superseded',
  'duplicate',
  'unsupported',
  'share_unavailable',
  'renderer_gone',
  'refresh_failed',
  'source_disabled',
  'identity_changed',
  'identity_pending',
  'identity_unavailable',
  'object_forbidden',
  'topic_ended',
  'missing_target',
  'already_complete',
  'invalid_request',
  'invalid_generation',
  'runtime_rotation',
  'unconfirmed',
  'unknown'
] as const;

export type DiagnosticReason = (typeof DIAGNOSTIC_REASONS)[number];

type DiagnosticScalar = string | number | boolean | null;

export type DiagnosticWriter = (event: DiagnosticEvent) => void | Promise<void>;

export type DiagnosticFetcher = (input: string, init?: RequestInit) => Promise<Response>;

export interface DiagnosticEvent {
  schemaVersion: 1;
  time: string;
  appSessionId: string;
  traceId: string;
  area: DiagnosticArea;
  operation: DiagnosticOperation;
  phase: DiagnosticPhase;
  outcome: DiagnosticOutcome;
  durationMs: number;
  [key: string]: DiagnosticScalar | undefined;
}

export interface DiagnosticTrace {
  readonly appSessionId: string;
  readonly traceId: string;
  readonly area: DiagnosticArea;
  readonly operation: DiagnosticOperation;
  readonly startedAt: number;
}

const specialStringFieldKeys = closedValues(
  'userAgentHash',
  'cfRay',
  'endpoint',
  'method',
  'contentType',
  'reason',
  'errorName',
  'message',
  'stack',
  'topicRef',
  'userRef',
  'cursorRef',
  'mediaRef',
  'requestId',
  'parentRequestId',
  'parentTraceId',
  'egressProbeTraceId',
  'navigationHost',
  'navigationPath',
  'navigationParamKeys'
);

function closedValues<const T extends readonly string[]>(...values: T) {
  return new Set<T[number]>(values) as unknown as ReadonlySet<T[number]> & { has(value: string): value is T[number] };
}

type ClosedValue<T> = T extends { values(): IterableIterator<infer Value> } ? Value : never;

const operationValues = closedValues(
  'egress-probe',
  'reading-recovery',
  'account-reconcile',
  'site-logout',
  'account-restore',
  'account-migration',
  'account-refresh',
  'read-user-agent',
  'interaction-reconcile',
  'export-cleanup',
  'image-load',
  'pick-attachment',
  'image-budget',
  'install',
  'prefetch-post',
  'stardust-status',
  'stardust-payment',
  'load-templates',
  'load-poll-capabilities',
  'use-template',
  'manage-poll',
  'migrate-cookie-snapshots',
  'recovery-decision',
  'notification-list',
  'notification-categories',
  'notification-unread',
  'notification-detail',
  'notification-detail-retry',
  'notification-detail-resume',
  'notification-history',
  'notification-mark-read',
  'notification-policy',
  'notification-reply',
  'notification-upload',
  'notification-mark-all-read',
  'notification-poll-capabilities',
  'notification-templates',
  'notification-template-use',
  'notification-worker',
  'notification-delivery',
  'notification-background-task',
  'notification-permission',
  'notification-registration',
  'notification-runtime',
  'notification-cleanup',
  'notification-response',
  'notification-snapshot',
  'notification-identity',
  'notification-state-load',
  'load-settings',
  'migrate',
  'migration-cleanup',
  'restore',
  'pause',
  'composer-init',
  'composer-snapshot',
  'composer-error',
  'selection-error',
  'deep-link',
  'player-load',
  'player-error',
  'media-budget',
  'start',
  'startup',
  'lifecycle',
  'unhandled-rejection',
  'apply',
  'attendance',
  'auth',
  'bookmark',
  'browser-fetch',
  'categories',
  'check',
  'collection',
  'cookie-store-read',
  'cookie-barrier',
  'clear',
  'clear-login-only',
  'delete',
  'download',
  'edit',
  'export',
  'favorite',
  'getAccountOverview',
  'getAccountLedger',
  'getCategories',
  'getEmojiUrls',
  'getLinuxDoInteractionConfig',
  'getFeed',
  'getLevelProfile',
  'getTopicCreationContext',
  'createTopic',
  'getTopicEditContext',
  'getYaohuoTopicManagement',
  'getReplies',
  'getReply',
  'getTopic',
  'getTopicExtras',
  'getYaohuoOpeningPage',
  'getUserProfile',
  'guard',
  'hardware-back',
  'image-upload',
  'import',
  'interaction',
  'js-error',
  'load',
  'load-more',
  'load-more-replies',
  'load-more-topics',
  'load-stored',
  'load-summary',
  'mutate',
  'open',
  'page-state',
  'parse-topic',
  'recover',
  'refresh',
  'replace',
  'request',
  'resolveUser',
  'restore-webview',
  'rotate-read-runtime',
  'run',
  'save',
  'save-image',
  'save-preview',
  'screen-change',
  'scroll-command',
  'scroll-correction',
  'scroll-window',
  'scroll-position',
  'searchSemanticTopics',
  'searchTagOptions',
  'searchTopics',
  'searchUserOptions',
  'set-enabled',
  'set-mode',
  'state-transition',
  'submit',
  'test',
  'toggle-quote',
  'topic-body-media',
  'topic-back',
  'transport-fallback',
  'uncaught-error',
  'user-back',
  'vote',
  'webview-transport',
  'reading-timings',
  'reading-state',
  'unknown'
);

export type DiagnosticOperation = ClosedValue<typeof operationValues>;

const sourceValues = closedValues('all', ...registeredSources, 'unknown');

const screenValues = closedValues('feed', 'library', 'more', 'notifications', 'search', 'topic', 'user', 'unknown');

const sessionStateValues = closedValues(
  'anonymous',
  'expired',
  'logged-in',
  'verification-required',
  'verified',
  'verifying',
  'authorizing'
);

export type DiagnosticScreen = Exclude<ClosedValue<typeof screenValues>, 'unknown'>;
export type DiagnosticSessionStatus = ClosedValue<typeof sessionStateValues> | 'unknown';

export function safeScreen(value: string | undefined) {
  return value && screenValues.has(value) ? value : 'unknown';
}

const networkTypes = closedValues('offline', 'vpn', 'wifi', 'cellular', 'ethernet', 'unknown');

export function safeNetworkType(value: string | undefined) {
  return value && networkTypes.has(value) ? value : 'unknown';
}

export function safeSessionStatus(value: string | undefined): DiagnosticSessionStatus {
  return value && sessionStateValues.has(value) ? value : 'unknown';
}

const stateValues = closedValues(
  'published',
  'synchronized',
  'refresh-unconfirmed',
  'resolve',
  'resuming-read',
  'native-stack-back',
  'proxy-restore',
  'permission-check',
  'state-load',
  'global-disabled',
  'no-enabled-sources',
  'reconcile',
  'probe-access',
  'present',
  'dismiss-previous',
  'dismiss-staged',
  'rollback-delivery',
  'clear-disabled-source',
  'register',
  'unregister',
  'unchanged',
  'recovered',
  'read-blocked',
  'read-resumed',
  'missing',
  'invalid',
  'paused',
  'resuming',
  'full-download-retry',
  'renderer-gone',
  'module-unavailable',
  'runtime-lease',
  'player-replace',
  'player-ready',
  'native-selection',
  'foreground',
  'background',
  'memory-pressure',
  'evidence-accepted',
  'evidence-rejected',
  'evidence-pending',
  'recovery-skipped',
  'recovery-qualified',
  'recovery-committed',
  'recovery-failed',
  'direct-evidence-reset',
  'displayed',
  ...sessionStateValues,
  'active',
  'applied',
  'applying',
  'body-ready',
  'busy',
  'cache-unavailable',
  'cached-detail-reused',
  'cached-quote',
  'canceled',
  'cleared',
  'collapsed',
  'complete',
  'confirmed',
  'content-plan-ready',
  'connect-finished',
  'connect-started',
  'current',
  'disabled',
  'document-picker',
  'empty',
  'empty-preview',
  'error',
  'failed',
  'failure',
  'fallback',
  'feed-return',
  'exit-hint',
  'file-readable',
  'finish',
  'image-auth-panel-closed',
  'image-preview-closed',
  'incomplete-user',
  'initial',
  'installer-opened',
  'linuxdo-panel-closed',
  'load',
  'load-more',
  'loaded',
  'loading',
  'local',
  'login-cleared',
  'login-panel-closed',
  'media-library',
  'media-library-start',
  'merge-started',
  'missing-cursor',
  'missing-group',
  'missing-query',
  'missing-snapshot',
  'missing-topic',
  'missing-update',
  'missing-user',
  'native-back',
  'network-ready',
  'no-next-page',
  'not-loaded',
  'not-required',
  'open',
  'optimistic',
  'package-verification',
  'pending',
  'persisted',
  'queued',
  'quote-expanded',
  'ready',
  'recovery-mode',
  'cleanup-pending',
  'refresh',
  'refresh-blocked',
  'refresh-canceled',
  'refresh-failure',
  'refresh-noop',
  'refresh-partial',
  'refresh-stale',
  'refresh-success',
  'refreshed',
  'reply-composer-closed',
  'reset',
  'restored',
  'retry',
  'return-screen',
  'route-restored',
  'same-screen',
  'same-topic',
  'saved',
  'session-check',
  'session-expired',
  'session-reused',
  'settings-panel-closed',
  'share-completed',
  'snapshot-restored',
  'source-parsed',
  'start',
  'started',
  'status-updated',
  'success',
  'summary',
  'system-back',
  'temporary-file',
  'topic-back',
  'topic-refresh-delegated',
  'topic-reload-scheduled',
  'topic-restore-scheduled',
  'topic-restored',
  'topic-route-activated',
  'topic-route-restored',
  'unconfirmed',
  'key-saved',
  'timeout',
  'unsupported-source',
  'update-available',
  'user-back',
  'waiting-for-save',
  'yaohuo-panel-closed'
);

const requestTypeValues = closedValues(
  'toggle-reaction',
  'set-like',
  'create-boost',
  'delete-boost',
  'attendance',
  'bookmark',
  'collection',
  'delete',
  'edit',
  'favorite',
  'image-upload',
  'interaction',
  'reply',
  'unknown',
  'vote'
);

const mutationReasonValues = closedValues(
  'backup-imported',
  'favorite-toggled',
  'follow-removed',
  'follow-toggled',
  'history-cleared',
  'history-recorded',
  'library-topic-removed',
  'settings-updated',
  'unknown'
);

const parserVariantValues = closedValues(
  'nodeseek-notifications',
  'discourse-notifications',
  'discourse-private-messages',
  'yaohuo-notifications',
  'access-restricted-topic',
  'aggregate-categories',
  'aggregate-feed',
  'aggregate-search',
  'api-categories',
  'api-latest-feed',
  'api-topic',
  'api-topic-fallback',
  'api-user',
  'api-user-basic',
  'atom-user-topics',
  'discourse-categories',
  'discourse-feed',
  'discourse-replies',
  'discourse-near-replies',
  'discourse-search',
  'discourse-search-page',
  'discourse-ai-search',
  'discourse-topic',
  'discourse-user',
  'embedded-categories',
  'embedded-list',
  'embedded-replies',
  'embedded-reply',
  'embedded-topic',
  'fetched-reply',
  'html-all-feed',
  'html-hot-feed',
  'html-latest-feed',
  'html-list',
  'html-replies',
  'html-search',
  'html-topic',
  'html-topic-partial',
  'api-topic-partial',
  'html-topic-fallback',
  'html-topic-with-replies',
  'html-user',
  'html-user-replies',
  'html-user-topics',
  'html-window-feed',
  'multi-page-replies',
  'rendered-categories',
  'rendered-list',
  'rendered-replies',
  'rendered-search',
  'rendered-topic',
  'search-empty-query',
  'sov2ex-search',
  'static-categories',
  'unsupported-replies'
);

const mediaFailureValues = closedValues(
  'executor_rejected',
  'timeout',
  'canceled',
  'http_error',
  'decode_error',
  'tls_error',
  'dns_error',
  'network_error',
  'unknown'
);

const egressCheckpoints = closedValues(
  'check',
  'close',
  'navigation',
  'refresh',
  'background',
  'webview-error',
  'unmount'
);
const probeFailures = closedValues(
  'none',
  'document-mismatch',
  'bridge-unavailable',
  'redirect',
  'oversize',
  'trace-format',
  'transport',
  'body-read',
  'http-status',
  'deadline',
  'canceled'
);
const probeResults = closedValues('success', 'http-error', 'network-error', 'invalid-response', 'timeout', 'canceled');
const probeProtocols = closedValues('http/1.0', 'http/1.1', 'h2', 'h3', 'unknown');
const probeAddressFamilies = closedValues('ipv4', 'ipv6', 'unknown');
const transitionStates = closedValues(...screenValues, ...sessionStateValues);
const requestPriorities = closedValues('background', 'foreground', 'write');
const navigationHosts = closedValues('www.google.com', 'consent.google.com', 'accounts.google.com');

export const nativeSelectionErrorCodes = closedValues(
  'blank-identity',
  'duplicate-native-id',
  'duplicate-row-key',
  'invalid-selection-token',
  'revision-reused',
  'copy-mapping-mismatch',
  'copy-denied',
  'system-actions-load',
  'system-action-run'
);

const categoricalFieldValues = {
  egressProbeState: closedValues('not-started', 'pending', 'completed'),
  egressCheckpoint: egressCheckpoints,
  probeCancelReason: egressCheckpoints,
  pageStatus: closedValues('logged-in', 'logged-out', 'unknown'),
  initializationStage: closedValues(
    'challenge',
    'page',
    'initialization',
    'cookies',
    'guest',
    'initialized',
    'recheck'
  ),
  verificationPage: closedValues('challenge', 'alternate', 'alternate-login', 'forum', 'login', 'other'),
  verificationAction: closedValues(
    'challenge-open',
    'auto-check',
    'alternate-auto',
    'alternate-manual',
    'load-start',
    'load-end',
    'http-error',
    'load-error',
    'return-to-forum',
    'message-ignored',
    'renderer-gone',
    'load-timeout'
  ),
  autoCheckReason: closedValues(
    'armed',
    'continued-after-challenge',
    'waiting-probe',
    'triggered',
    'revoked-navigation',
    'revoked-document-change',
    'revoked-close',
    'revoked-refresh',
    'revoked-background',
    'revoked-error',
    'revoked-manual',
    'revoked-scope',
    'skipped-unfocused',
    'skipped-probe-stopped',
    'skipped-stale-callback'
  ),
  probeNativeFailure: probeFailures,
  probeWebViewFailure: probeFailures,
  probeNativeResult: probeResults,
  probeWebViewResult: probeResults,
  probeNativeProtocol: probeProtocols,
  probeWebViewProtocol: probeProtocols,
  probeNativeAddressFamily: probeAddressFamilies,
  probeWebViewAddressFamily: probeAddressFamilies,
  exceptionKind: closedValues(
    'fetch-wrapper',
    'fetch-request-canceled',
    'fetch-request-cancel',
    'fetch-stream-cancel',
    'native-unexpected',
    'native-function',
    'selection-cancel',
    'selection-view-missing',
    'unknown'
  ),
  imageConsumer: closedValues('fresco', 'glide', 'svg-probe', 'save-image'),
  imageFailure: mediaFailureValues,
  mediaFailure: mediaFailureValues,
  source: sourceValues,
  site: closedValues(...sessionSources),
  variant: parserVariantValues,
  channel: closedValues('data', 'direct', 'managed', 'native', 'remote', 'unsupported', 'webview'),
  networkType: networkTypes,
  state: stateValues,
  previousState: transitionStates,
  nextState: transitionStates,
  owner: closedValues('account', 'account-overview', 'feed', 'search', 'topic', 'user', 'write'),
  priority: requestPriorities,
  store: closedValues(
    'android-webview',
    'cookie-manager',
    'multi-store',
    'secure-store',
    'account-session',
    'account-session-migration',
    'reader-settings'
  ),
  provider: closedValues('document-picker', 'file-system', 'media-library', 'sharing'),
  route: screenValues,
  routeKind: closedValues('stack', 'tab'),
  emptyReason: closedValues(
    'route-owned',
    'load-failed',
    'loading',
    'no-items',
    'no-replies',
    'no-results',
    'no-topic',
    'no-user',
    'none',
    'not-loaded',
    'not-started',
    'source-error'
  ),
  mutationReason: mutationReasonValues,
  action: closedValues(
    'bookmark',
    'boost',
    'collection',
    'dislike',
    'like',
    'nodeseek-verification',
    'upvote',
    'yaohuo-login'
  ),
  mode: closedValues('add', 'after-submit', 'manual', 'open', 'refresh', 'remove', 'silent', 'rich', 'source'),
  flow: requestPriorities,
  requestType: requestTypeValues,
  credentialSource: closedValues('nodeimage', 'none', 'secure-store', 'managed-cookie-jar'),
  cookieBarrierReason: closedValues(
    'startup',
    'source-change',
    'surface-open',
    'surface-close',
    'identity-change',
    'explicit-clear'
  ),
  parserVariant: parserVariantValues,
  receiptStatus: closedValues('posted', 'enqueued', 'rejected', 'unknown'),
  replyCode: closedValues('OK', 'CSRFERR', 'NEED_LOGIN', 'other'),
  transport: closedValues('direct', 'managed', 'native', 'webview'),
  accountCheckTrigger: closedValues('read-failure', 'surface-close', 'explicit-refresh'),
  accountEvidence: closedValues(
    'discourse-logout',
    'nodeseek-response',
    'yaohuo-login-form',
    'current-user',
    'session-404',
    'null-user',
    'server-logged-out',
    'challenge',
    'http-error',
    'invalid-response'
  ),
  kind: closedValues(
    'action-required',
    'failed',
    'login-expired',
    'login-required',
    'ordinary',
    'permission-denied',
    'success',
    'verification-required'
  ),
  screen: screenValues,
  section: closedValues('favorites', 'history', 'replies', 'topics', 'users'),
  surface: closedValues('body', 'preview'),
  mediaRole: closedValues('body', 'preview-active', 'preview-adjacent'),
  candidateKind: closedValues('src', 'srcset', 'data-src', 'data-original', 'lightbox'),
  cacheType: closedValues('none', 'disk', 'memory'),
  replyOrder: closedValues('oldest', 'newest'),
  scrollReason: closedValues('reply-order', 'reading-resume', 'opening', 'reply-location', 'accepted-answer'),
  scrollPhase: closedValues('idle', 'drag', 'momentum'),
  positionKind: closedValues('start', 'cursor', 'target'),
  navigationClass: closedValues('access-trouble', 'captcha', 'consent', 'login', 'unknown-google'),
  mediaClass: closedValues('same-source', 'cross-source', 'unmanaged', 'data'),
  fallback: closedValues('none', 'svg'),
  terminalReason: closedValues('loaded', 'fallback-loaded', 'native-error', 'fallback-error', 'stale', 'timeout'),
  protocol: closedValues('http', 'socks5'),
  eventType: closedValues(
    'check-failed',
    'cleared',
    'cookie-loaded',
    'login-expired',
    'recovery-failed',
    'verification-required',
    'verification-started'
  ),
  result: closedValues('blocked', 'canceled', 'failure', 'noop', 'partial', 'stale', 'success'),
  level: closedValues('debug', 'error', 'info', 'warning'),
  queueState: closedValues('active', 'idle', 'queued'),
  csrfSource: closedValues('local-generated', 'none', 'session-endpoint'),
  userAgentSource: closedValues('default', 'stored', 'webview', 'provided', 'unknown'),
  readingRecoveryState: closedValues(
    'paused',
    'resuming',
    'blocked',
    'completed',
    'failed',
    'canceled',
    'expired',
    'stale',
    'opened',
    'reused'
  ),
  mediaKind: closedValues('audio', 'video'),
  editorError: closedValues(
    'markdown-invalid',
    'markdown-parse-failed',
    'image-upload-pending',
    'template-usage-failed'
  ),
  selectionError: closedValues(...nativeSelectionErrorCodes, 'cancel-command', 'module-unavailable'),
  origin: closedValues('cold', 'warm'),
  recoveryDecision: closedValues(
    'accepted',
    'evidence-commit',
    'rejected',
    'pending',
    'ineligible',
    'superseded',
    'threshold',
    'unavailable',
    'commit',
    'failed',
    'direct-reset',
    'aggregate-pending',
    'aggregate-failed',
    'source-failed'
  ),
  evidenceKind: closedValues('direct', 'fallback'),
  stackFormat: closedValues('rn-parsed', 'hermes', 'source'),
  closeReason: closedValues(
    'authoritative-recovery',
    'cancel',
    'close-button',
    'hardware-back',
    'initialization-incomplete',
    'navigation-away',
    'source-disabled',
    'success',
    'switch-surface'
  )
} satisfies Readonly<Record<string, ReadonlySet<string>>>;

const reasonValues = new Set<string>(DIAGNOSTIC_REASONS);

const errorNameValues = closedValues(
  'AbortError',
  'AggregateError',
  'DOMException',
  'Error',
  'EvalError',
  'Invariant Violation',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError'
);

const endpointValues = closedValues(
  'action',
  'auth',
  'categories',
  'external',
  'feed',
  'github',
  'other',
  'relative',
  'replies',
  'search',
  'topic',
  'unknown',
  'update',
  'upload',
  'user'
);

const contentTypeValues = closedValues(
  'application/json',
  'application/xml',
  'binary',
  'image',
  'other',
  'text/html',
  'text/plain',
  'unknown'
);

const numberFieldKeys = closedValues(
  'pageObservationAgeMs',
  'egressProbeAgeMs',
  'probeNativeDurationMs',
  'probeWebViewDurationMs',
  'probeNativeStatus',
  'probeWebViewStatus',
  'batchId',
  'batchAgeMs',
  'retryAfterMs',
  'topicTimeMs',
  'postTimeMs',
  'surfaceGeneration',
  'webViewKey',
  'elapsedMs',
  'filteredCount',
  'failedSources',
  'delivered',
  'revision',
  'versionCode',
  'downloadedBytes',
  'evidenceEpoch',
  'ordinal',
  'threshold',
  'qualifiedCount',
  'previousGeneration',
  'status',
  'byteCount',
  'count',
  'before',
  'after',
  'itemCount',
  'candidateCount',
  'validCount',
  'droppedCount',
  'partialErrorCount',
  'beforeCount',
  'afterCount',
  'missingFloorCount',
  'missingTitleCount',
  'selectedCount',
  'selectedOptionCount',
  'contentLength',
  'documentStatus',
  'webViewErrorStatus',
  'page',
  'resolvedPage',
  'generation',
  'iteration',
  'queueLength',
  'queuedCount',
  'runningCount',
  'replyCount',
  'topicCount',
  'floor',
  'firstFloor',
  'lastFloor',
  'targetIndex',
  'previousOffset',
  'offset',
  'contentHeight',
  'viewportHeight',
  'correction',
  'scrollCycleId',
  'scrollRequestId',
  'attempt',
  'latencyMs',
  'timeoutMs',
  'transportDurationMs',
  'screenWidth',
  'screenHeight',
  'fontScale',
  'firstProgressMs',
  'loadMs',
  'displayMs',
  'loadedBytes',
  'totalBytes',
  'sourceWidth',
  'sourceHeight',
  'catalogReadyElapsedMs',
  'firstMediaElapsedMs',
  'firstRowElapsedMs',
  'plannedRowCount',
  'networkMediaCount',
  'warmHighWater',
  'runningHighWater',
  'displayedImageHighWater',
  'offscreenImageHighWater',
  'outsideWindowImageHighWater',
  'timerHighWater',
  'timeoutCount',
  'cancelCount',
  'errorCount',
  'displayCount',
  'retryCount'
);

type UpperAscii =
  | 'A'
  | 'B'
  | 'C'
  | 'D'
  | 'E'
  | 'F'
  | 'G'
  | 'H'
  | 'I'
  | 'J'
  | 'K'
  | 'L'
  | 'M'
  | 'N'
  | 'O'
  | 'P'
  | 'Q'
  | 'R'
  | 'S'
  | 'T'
  | 'U'
  | 'V'
  | 'W'
  | 'X'
  | 'Y'
  | 'Z';
const booleanFieldPrefixes = [
  'has',
  'is',
  'can',
  'did',
  'was',
  'should',
  'server',
  'local',
  'refresh',
  'save',
  'message',
  'fresh',
  'native',
  'apiKey',
  'markup'
] as const;
type BooleanFieldKey = `${(typeof booleanFieldPrefixes)[number]}${UpperAscii}${string}`;

function isBooleanField(key: string) {
  return booleanFieldPrefixes.some((prefix) => key.startsWith(prefix) && /[A-Z]/.test(key.charAt(prefix.length)));
}

export type DiagnosticFields = Readonly<
  Partial<
    { [Key in keyof typeof categoricalFieldValues]: ClosedValue<(typeof categoricalFieldValues)[Key]> } & {
      [Key in ClosedValue<typeof specialStringFieldKeys>]: Key extends 'reason' | 'message' ? DiagnosticReason : string;
    } & { [Key in ClosedValue<typeof numberFieldKeys>]: number } & { [Key in BooleanFieldKey]: boolean }
  >
>;

const reservedFieldKeys = new Set([
  'schemaVersion',
  'time',
  'appSessionId',
  'traceId',
  'area',
  'operation',
  'phase',
  'outcome',
  'durationMs'
]);

export function safeExceptionKind(error: unknown): DiagnosticFields['exceptionKind'] {
  if (!(error instanceof Error)) return 'unknown';
  if (error.message.startsWith('fetch failed: ')) return 'fetch-wrapper';
  // Expo's view name and derived error code can be changed by R8; the exported method name is stable.
  if (/^Call to function '[^']+\.cancelSelection' has been rejected\./.test(error.message)) {
    return /Unable to find the [^\r\n]+ view with tag \d+/.test(error.message)
      ? 'selection-view-missing'
      : 'selection-cancel';
  }
  const code = (error as Error & { code?: unknown }).code;
  if (code === 'ERR_FETCH_REQUEST_CANCELED') return 'fetch-request-canceled';
  if (code === 'ERR_UNEXPECTED') return 'native-unexpected';
  if (code === 'ERR_FUNCTION_CALL') {
    if (error.message.startsWith("Call to function 'NativeRequest.cancel' has been rejected."))
      return 'fetch-request-cancel';
    if (error.message.startsWith("Call to function 'NativeResponse.cancelStreaming' has been rejected."))
      return 'fetch-stream-cancel';
    return 'native-function';
  }
  return 'unknown';
}

export function normalizeDiagnosticReason(error: unknown): DiagnosticReason {
  const typedReason =
    error && typeof error === 'object' && typeof (error as { reason?: unknown }).reason === 'string'
      ? (error as { reason: string }).reason
      : typeof error === 'string'
        ? error
        : '';
  const normalizedReason = typedReason.replace(/-/g, '_');
  if (reasonValues.has(normalizedReason)) return normalizedReason as DiagnosticReason;
  if (normalizedReason === 'pending') return 'busy';
  if (normalizedReason === 'expired') return 'login_required';
  if (normalizedReason === 'http_401') return 'login_required';
  if (normalizedReason === 'account_recheck_required') return 'login_required';
  const text =
    error instanceof Error
      ? `${error.name} ${error.message}`.toLowerCase()
      : typeof error === 'string'
        ? error.toLowerCase()
        : '';
  if (/abort|cancel|取消/.test(text)) return 'canceled';
  if (/timeout|timed out|超时/.test(text)) return 'timeout';
  if (/captcha|challenge|verification|cloudflare|人机|验证/.test(text)) return 'verification_required';
  if (/unauthori[sz]ed|unauthenticated|login required|not logged|\b401\b|登录/.test(text)) return 'login_required';
  if (/forbidden|permission|\b403\b|权限|无权/.test(text)) return 'permission_denied';
  if (/renderer.*gone|render process gone|渲染进程/.test(text)) return 'renderer_gone';
  if (/share.*(?:not available|unavailable)|无法分享|不支持分享/.test(text)) return 'share_unavailable';
  if (/refresh failed|刷新失败/.test(text)) return 'refresh_failed';
  if (/too large|file size|文件过大|大小无法确认|文件不存在/.test(text))
    return /too large|文件过大/.test(text) ? 'invalid_response' : 'storage_error';
  if (/incompatible|unsupported version|格式不兼容|版本不兼容/.test(text)) return 'invalid_response';
  if (/storage|filesystem|file system|disk|asyncstorage|存储|磁盘/.test(text)) return 'storage_error';
  if (/missing.*(?:credential|cookie|auth)|(?:credential|cookie).*missing|缺少.*(?:凭据|登录态)/.test(text))
    return 'missing_credential';
  if (/parsed?.*(?:empty|no items)|empty.*parse|解析为空|未解析到/.test(text)) return 'parse_empty';
  if (/\bbusy\b|already in progress|正在处理/.test(text)) return 'busy';
  if (/not ready|尚未.*完成|未就绪/.test(text)) return 'not_ready';
  if (/duplicate|重复请求|重复操作/.test(text)) return 'duplicate';
  if (/not supported|unsupported|不支持/.test(text)) return 'unsupported';
  if (/stale|outdated|旧请求/.test(text)) return 'stale';
  if (/superseded|replaced by newer|已被替代/.test(text)) return 'superseded';
  if (
    /syntaxerror|invalid response|unexpected token|malformed|\bjson\b|\bparse\b|解析|响应格式|返回内容(?:格式不正确|不完整)|未返回互动配置|默认反应配置不正确/.test(
      text
    )
  )
    return 'invalid_response';
  if (/network request failed|failed to fetch|\bnetwork\b|\bdns\b|\bsocket\b|网络|连接失败/.test(text))
    return 'network_error';
  if (/\bhttp\b.*\b[45]\d\d\b|\bstatus\b.*\b[45]\d\d\b/.test(text)) return 'http_error';
  return 'unknown';
}

export function sanitizeErrorStack(stack: string, errorName: string) {
  const frames: string[] = [safeErrorName(errorName)];
  for (const line of stack.split(/\r?\n/)) {
    if (!/^\s*at\s+/.test(line) || /\(address at InternalBytecode\.js:\d+:\d+\)/.test(line)) continue;
    const location = line.match(/:(\d{1,9}):(\d{1,9})\)?\s*$/);
    const address = line.includes('(address at ') ? 'address at ' : '';
    frames.push(location ? `    at [frame] (${address}[bundle]:${location[1]}:${location[2]})` : '    at [frame]');
    if (frames.length === 25) break;
  }
  return frames.join('\n');
}

export function safeFields(fields: Readonly<Record<string, unknown>>) {
  const safe: Record<string, DiagnosticScalar> = {};
  let count = 0;
  for (const [key, value] of Object.entries(fields)) {
    if (count >= 24) break;
    if (reservedFieldKeys.has(key)) continue;
    if (typeof value === 'string') {
      const filtered = safeStringField(key, value);
      if (filtered === undefined) continue;
      safe[key] = filtered;
    } else if (typeof value === 'number' && Number.isFinite(value) && numberFieldKeys.has(key)) {
      safe[key] = value;
    } else if (typeof value === 'boolean' && isBooleanField(key)) {
      safe[key] = value;
    } else {
      continue;
    }
    count++;
  }
  return safe;
}

const RAW_REFERENCE_LIMIT = 4_096;

const ISSUED_REFERENCE_LIMIT = 8_192;

function referenceTrimmer<Key>(entries: Map<Key, string> | Set<Key>, limit: number) {
  let oldest: Iterator<Key> | undefined;
  return () => {
    // Advance across consecutive evictions instead of rescanning deleted slots.
    // Release the iterator on a refresh so it cannot retain obsolete map storage.
    if (entries.size <= limit) oldest = undefined;
    else {
      oldest ??= entries.keys();
      entries.delete(oldest.next().value!);
    }
  };
}

function createReferenceCache() {
  const raw = new Map<DiagnosticScalar, string>();
  const issued = new Set<string>();
  const trimRaw = referenceTrimmer(raw, RAW_REFERENCE_LIMIT);
  const trimIssued = referenceTrimmer(issued, ISSUED_REFERENCE_LIMIT);
  return {
    raw,
    issued,
    sequence: 0,
    remember(value: DiagnosticScalar, reference: string) {
      raw.delete(value);
      raw.set(value, reference);
      trimRaw();
    },
    issue(reference: string) {
      issued.delete(reference);
      issued.add(reference);
      trimIssued();
      return reference;
    }
  };
}

const referenceCaches = new Map<string, ReturnType<typeof createReferenceCache>>();

function referenceCache(kind: string) {
  let cache = referenceCaches.get(kind);
  if (!cache) {
    cache = createReferenceCache();
    referenceCaches.set(kind, cache);
  }
  return cache;
}

function referenceKind(kind: string) {
  return kind === 'topic' || kind === 'user' || kind === 'cursor' || kind === 'media' ? kind : 'ref';
}

function isReferenceValue(value: unknown): value is DiagnosticScalar {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

export function diagnosticRef(kind: string, raw: unknown) {
  const safeKind = referenceKind(kind);
  if (!isReferenceValue(raw)) return `${safeKind}-0`;
  const cache = referenceCache(safeKind);
  const reference = cache.raw.get(raw) ?? `${safeKind}-${++cache.sequence}`;
  cache.remember(raw, reference);
  return cache.issue(reference);
}

export function linkDiagnosticRefs(kind: string, rawValues: readonly unknown[]) {
  if (rawValues.length === 1) return diagnosticRef(kind, rawValues[0]);
  const safeKind = referenceKind(kind);
  const cache = referenceCache(safeKind);
  const values = new Set<DiagnosticScalar>();
  let reference: string | undefined;
  for (const value of rawValues) {
    if (!isReferenceValue(value)) continue;
    values.add(value);
    reference ??= cache.raw.get(value);
  }
  if (!values.size) return `${safeKind}-0`;
  reference ??= `${safeKind}-${++cache.sequence}`;
  for (const value of values) cache.remember(value, reference);
  return cache.issue(reference);
}

function safeStringField(key: string, value: string) {
  if (!specialStringFieldKeys.has(key)) {
    if (!Object.hasOwn(categoricalFieldValues, key)) return undefined;
    const allowed = categoricalFieldValues[key as keyof typeof categoricalFieldValues];
    if (allowed.has(value)) return value;
    return key === 'imageFailure' || key === 'mediaFailure' ? 'unknown' : 'redacted';
  }
  if (key === 'cfRay') return /^[a-f0-9]{16,32}-[A-Z]{3}$/i.test(value) ? value : 'redacted';
  if (key === 'userAgentHash') return /^[a-f0-9]{8}$/.test(value) ? value : 'redacted';
  if (key === 'endpoint') return endpointClass(value);
  if (key === 'method') return safeMethod(value);
  if (key === 'contentType') return safeContentType(value) || 'unknown';
  if (key === 'reason' || key === 'message') return reasonValues.has(value) ? value : 'unknown';
  if (key === 'errorName') return safeErrorName(value);
  if (key === 'stack') return safeStack(value);
  if (key === 'topicRef') return safeReference(value, 'topic');
  if (key === 'userRef') return safeReference(value, 'user');
  if (key === 'cursorRef') return safeReference(value, 'cursor');
  if (key === 'mediaRef') return safeReference(value, 'media');
  if (key === 'requestId' || key === 'parentRequestId')
    return /^request-[1-9][0-9]{0,9}$/.test(value) ? value : 'redacted';
  if (key === 'parentTraceId' || key === 'egressProbeTraceId')
    return /^trace-[1-9][0-9]{0,9}$/.test(value) ? value : 'redacted';
  if (key === 'navigationHost') {
    return navigationHosts.has(value) ? value : 'redacted';
  }
  if (key === 'navigationPath') {
    return /^\/[a-z0-9._~/-]{0,127}$/i.test(value) && !value.includes('//') ? value : 'redacted';
  }
  if (key === 'navigationParamKeys') {
    const keys = value === 'none' ? [] : value.split(',');
    return value === 'none' || (keys.length <= 16 && keys.every((item) => /^[a-z][a-z0-9_]{0,31}$/i.test(item)))
      ? value
      : 'redacted';
  }
  return 'redacted';
}

function safeErrorName(value: string) {
  return errorNameValues.has(value) ? value : 'Error';
}

function safeStack(value: string) {
  if (value.length > 2_048) return 'redacted';
  const lines = value.split('\n', 26);
  if (
    !errorNameValues.has(lines[0] || '') ||
    lines.length > 25 ||
    lines.some(
      (line, index) => index > 0 && !/^    at \[frame\](?: \((?:address at )?\[bundle\]:\d{1,9}:\d{1,9}\))?$/.test(line)
    )
  ) {
    return 'redacted';
  }
  return value;
}

function safeReference(value: string, kind: 'topic' | 'user' | 'cursor' | 'media') {
  return referenceCaches.get(kind)?.issued.has(value) ? value : 'redacted';
}

function endpointTypeFromPath(pathname: string, method?: string) {
  const path = pathname.toLowerCase();
  const requestMethod = safeMethod(method);
  if (/upload|nodeimage|image/.test(path)) return 'upload';
  if (/login|signin|session|csrf|challenge|captcha|auth|user-api-key/.test(path)) return 'auth';
  if (requestMethod !== 'GET' && requestMethod !== 'HEAD' && requestMethod !== 'OPTIONS') return 'action';
  if (/search|sov2ex|google/.test(path)) return 'search';
  if (/categor|\/nodes?(?:\/|$)|\/site\.json$|board/.test(path)) return 'categories';
  if (/userinfo|\/users?(?:\/|$)|\/u(?:\/|$)|\/members?(?:\/|$)|profile|current-user|account\/getinfo/.test(path))
    return 'user';
  if (/repl|comment|\/posts?(?:\/|$)|book_re/.test(path)) return 'replies';
  if (/topic|\/t(?:\/|$)|book_view|discussion/.test(path)) return 'topic';
  if (path === '/' || /latest|newest|recent|\/hot(?:\/|$)|\/feed(?:\/|$)|\/list(?:\/|$)/.test(path)) return 'feed';
  return 'other';
}

export function endpointClass(value: string, method?: string) {
  if (endpointValues.has(value)) return value;
  if (value.startsWith('/')) return endpointTypeFromPath(value.split(/[?#]/, 1)[0], method);
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (host.includes('nodeimage')) return 'upload';
    if (host === 'github.com' || host.endsWith('.github.com') || host.endsWith('.githubusercontent.com'))
      return 'update';
    if (sourceForForumHost(host)) {
      return endpointTypeFromPath(url.pathname, method);
    }
    return 'external';
  } catch {
    const classified = value.trim().toLowerCase();
    return endpointValues.has(classified) ? classified : 'unknown';
  }
}

export function safeMethod(value?: string) {
  const method = String(value || 'GET')
    .trim()
    .toUpperCase();
  return /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method) ? method : 'OTHER';
}

export function safeContentType(value: string | null) {
  const contentType = String(value || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  if (contentTypeValues.has(contentType)) return contentType;
  if (/^(?:application|text)\/(?:[a-z0-9.+-]+\+)?json$/.test(contentType)) return 'application/json';
  if (/^(?:application|text)\/(?:[a-z0-9.+-]+\+)?xml$/.test(contentType)) return 'application/xml';
  if (contentType === 'application/octet-stream') return 'binary';
  if (contentType.startsWith('image/')) return 'image';
  if (contentType.startsWith('text/')) return 'text/plain';
  if (/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(contentType)) return 'other';
  return undefined;
}

export function safeByteCount(value: string | null) {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : undefined;
}

export function safeDiagnosticOperation(operation: string) {
  return operationValues.has(operation) ? operation : 'unknown';
}
