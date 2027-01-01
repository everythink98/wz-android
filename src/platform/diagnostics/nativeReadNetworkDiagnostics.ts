import { NativeModules } from 'react-native';
import { sourceValues, type Source } from '@/domain/forum/sourceCatalog';
import { transportErrorStages } from './transportErrors';

type NativeReadNetworkModule = {
  readNetworkDiagnosticEvents?: () => Promise<unknown>;
};

const operationNames = [
  'install',
  'request',
  'rotate-read-runtime',
  'cookie-response',
  'cookie-request',
  'cookie-persist',
  'cookie-barrier'
] as const;
type NativeReadNetworkOperation = (typeof operationNames)[number];
const operations = new Set<string>(operationNames);
const phases = new Set([
  'call-start',
  'request-config',
  'gateway-exchange',
  'image-lease-released',
  'image-call-failed',
  'response-body-end',
  'response-failed',
  'dns-start',
  'dns-end',
  'connect-start',
  'tls-start',
  'tls-end',
  'ech-end',
  'webview-route',
  'verification-failed',
  'connect-end',
  'connect-failed',
  'connection-acquired',
  'connection-released',
  'request-headers-start',
  'request-headers-end',
  'request-failed',
  'connection-write-stalled',
  'response-start',
  'response-headers',
  'call-end',
  'call-failed',
  'call-canceled',
  'intent',
  'publish',
  'cancel',
  'drain',
  'finish'
]);
const outcomes = new Set(['success', 'failure', 'canceled', 'noop', 'rollback', 'retired']);
const echStatuses = ['plain', 'accepted', 'updated', 'fallback', 'unsupported', 'config_timeout'] as const;
export type NetworkEchStatus = (typeof echStatuses)[number];
const eventEnums = Object.entries({
  cancelReason: new Set(['network', 'route', 'caller', 'retired', 'transport', 'interrupted']),
  transportError: new Set(transportErrorStages.keys()),
  resource: new Set([
    'document',
    'script',
    'style',
    'other',
    'credit-page',
    'connect-page',
    'store-api',
    'store-auth',
    'cdk-page',
    'cdk-post',
    'forum-page',
    'forum-post',
    'worker-read',
    'login-prepare',
    'login-submit',
    'logout-csrf',
    'logout'
  ]),
  dnsQuery: new Set(['address', 'https']),
  echStatus: new Set<string>(echStatuses),
  webRoute: new Set([
    'form',
    'fetch',
    'xhr',
    'chunks',
    'cors',
    'browser',
    'blocked',
    'delegated',
    'gateway-h1',
    'gateway-h2',
    'page-open',
    'page-nav',
    'page-start',
    'page-end',
    'page-error',
    'page-return',
    'page-close'
  ]),
  verificationFailure: new Set(['dns', 'tls', 'redirect', 'response', 'body', 'transport', 'http']),
  socketFailure: new Set(['reset', 'aborted', 'closed', 'refused', 'unreachable', 'timeout', 'broken_pipe', 'other']),
  socketErrno: new Set([
    'ECONNRESET',
    'ECONNABORTED',
    'EBADF',
    'ENOTCONN',
    'ECONNREFUSED',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ETIMEDOUT',
    'EPIPE',
    'other'
  ]),
  cookieKind: new Set(['login', 'session', 'clearance', 'bot-management', 'connect', 'other']),
  cfClearanceInfoResult: new Set(['success', 'unsupported', 'failed']),
  cookieAction: new Set(['set', 'delete', 'unknown']),
  cookieLifetime: new Set(['session', 'persistent', 'expired', 'unknown']),
  cookieAccepted: new Set(['accepted', 'rejected', 'not_submitted', 'pending']),
  cookieEndpoint: new Set(['auth', 'connect', 'site-config', 'categories', 'notifications', 'topic', 'feed', 'other']),
  cookieTransport: new Set(['yuetan', 'okhttp', 'webview', 'cronet']),
  cookieBarrierReason: new Set([
    'startup',
    'source-change',
    'surface-open',
    'surface-close',
    'identity-change',
    'explicit-clear'
  ]),
  cookieResult: new Set([
    'settled',
    'persisted',
    'flush_failed',
    'redirect_denied',
    'barrier_blocked',
    'epoch_changed',
    'login_superseded',
    'callback_timeout',
    'pending_write',
    'absent',
    'applied',
    'source_denied',
    'stale',
    'canceled',
    'baseline_changed',
    'write_failed'
  ]),
  imageConsumer: new Set(['fresco', 'glide', 'svg-probe', 'save-image']),
  imageFailure: new Set([
    'executor_rejected',
    'timeout',
    'canceled',
    'http_error',
    'read_error',
    'decode_error',
    'tls_error',
    'dns_error',
    'network_error',
    'unknown'
  ]),
  imageContentType: new Set(['image', 'svg', 'html', 'other', 'unknown']),
  source: new Set<Source>(sourceValues),
  lane: new Set(['forum', 'media']),
  method: new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']),
  addressFamily: new Set(['ipv4', 'ipv6', 'ipv4,ipv6', 'unknown']),
  protocol: new Set(['http/1.0', 'http/1.1', 'h2_prior_knowledge', 'h2', 'spdy/3.1', 'quic', 'unknown']),
  proxyType: new Set(['direct', 'http', 'socks']),
  routeMode: new Set(['system', 'app-proxy', 'app-relay', 'doh']),
  transportPhase: new Set(['queue', 'connect', 'proxy', 'tls', 'send', 'headers']),
  tlsVersion: new Set(['TLSv1.3', 'TLSv1.2', 'TLSv1.1', 'TLSv1', 'SSLv3', 'unknown'])
});
const booleanKeys = [
  'connectionReused',
  'proxyLoopback',
  'mayHaveSent',
  'localGateway502',
  'hasLoginCookie',
  'hasDiscoursePresent',
  'loginCookieChanged',
  'cookieBarrierBlocked',
  'hasCfClearance',
  'hasStoredCfClearance',
  'isCfClearanceCurrent',
  'isLoginCookieCurrent',
  'didCfClearanceChange'
] as const;
const identityKeys = [
  'userAgentHash',
  'callId',
  'clientId',
  'poolId',
  'dispatcherId',
  'connectionId',
  'forumPoolId',
  'mediaPoolId',
  'imageClientId'
] as const;
const countKeys = [
  'systemDnsQueueMs',
  'systemDnsMs',
  'gatewayAdmissionMs',
  'gatewayPrepareMs',
  'gatewayExecuteMs',
  'gatewayBudgetMs',
  'transportQueueMs',
  'tcpConnectMs',
  'proxyHandshakeMs',
  'tlsHandshakeMs',
  'transportSendMs',
  'responseWaitMs',
  'dialRounds',
  'transportConnectionId',
  'connectionRequestIndex',
  'streamsAtSubmit',
  'tcpRttStartUs',
  'tcpRttEndUs',
  'tcpRetransmits',
  'tcpUnacked',
  'addressCount',
  'surfaceGeneration',
  'cookieIndex',
  'cookieEpoch',
  'requestCookieEpoch',
  'cookieWriteSequence',
  'cookieCount',
  'loginCookieCount',
  'storedLoginCookieCount',
  'cfClearanceCount',
  'storedCfClearanceCount',
  'cfClearanceDistinctCount',
  'storedCfClearanceDistinctCount',
  'cfClearancePartitionedCount',
  'cfClearanceUnpartitionedCount',
  'cookieRevision',
  'generation',
  'previousGeneration',
  'attempt',
  'elapsedMs',
  'connectTimeoutMs',
  'readTimeoutMs',
  'writeTimeoutMs',
  'callTimeoutMs',
  'queuedCount',
  'runningCount',
  'leaseCount',
  'transportActiveCount',
  'cronetActiveCount',
  'status',
  'byteCount'
] as const;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function closedString(value: unknown, allowed: Set<string>) {
  return typeof value === 'string' && allowed.has(value) ? value : undefined;
}

function safeCount(value: unknown, maximum = 1_000_000_000) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : undefined;
}

function safeIdentity(value: unknown) {
  return typeof value === 'string' && /^[0-9a-f]{1,8}$/.test(value) ? value : undefined;
}

function safeTraceIdentity(value: unknown) {
  return typeof value === 'string' && /^(?:trace-[1-9][0-9]{0,9}|[0-9a-f]{1,16})$/.test(value) ? value : undefined;
}

function safeErrorType(value: unknown) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_$]{0,79}$/.test(value) ? value : undefined;
}

function eventOutcome(operation: NativeReadNetworkOperation, phase: string, value: unknown) {
  const explicit = closedString(value, outcomes);
  if (explicit === 'failure' || explicit === 'rollback') return 'failure';
  if (explicit === 'canceled') return 'canceled';
  if (explicit === 'noop') return 'noop';
  if (phase.endsWith('failed')) return 'failure';
  if (phase.endsWith('canceled')) return 'canceled';
  if (operation === 'rotate-read-runtime' && phase === 'drain') return 'partial';
  return 'success';
}

function diagnosticPhase(operation: NativeReadNetworkOperation, phase: string) {
  if (operation === 'request') {
    if (phase === 'call-start') return 'intent';
    if (phase === 'call-end' || phase === 'call-failed' || phase === 'image-call-failed') return 'finish';
    return 'transport';
  }
  if (phase === 'intent') return 'intent';
  if (phase === 'finish') return 'finish';
  return 'apply';
}

function nativeTraceId(operation: NativeReadNetworkOperation, input: Record<string, unknown>, index: number) {
  if (operation.startsWith('cookie-'))
    return `native-cookie-${safeIdentity(input.callId) || `${safeCount(input.cookieEpoch) ?? 0}-${index}`}`;
  if (operation === 'request') {
    return `native-${safeIdentity(input.callId) || `request-${safeCount(input.generation) || 0}-${index}`}`;
  }
  if (operation === 'rotate-read-runtime') {
    const identity = safeTraceIdentity(input.traceIdentity);
    if (identity?.startsWith('trace-')) return identity;
    return `native-${identity || `rotation-${safeCount(input.generation) ?? safeCount(input.previousGeneration) ?? 0}`}`;
  }
  return `native-install-${safeCount(input.generation) || 0}`;
}

export function normalizeNativeReadNetworkDiagnosticEvents(value: unknown) {
  if (!Array.isArray(value)) return [];
  const events: Record<string, string | number | boolean>[] = [];
  for (let index = 0; index < value.length; index++) {
    const input = record(value[index]);
    if (!input) continue;
    const operation = closedString(input.operation, operations) as NativeReadNetworkOperation | undefined;
    const nativePhase = closedString(input.phase, phases);
    const timeMs = safeCount(input.timeMs, 8_640_000_000_000_000);
    if (!operation || !nativePhase || timeMs === undefined) continue;

    const output: Record<string, string | number | boolean> = {
      type: 'native-read-network',
      schemaVersion: 1,
      time: new Date(timeMs).toISOString(),
      appSessionId: 'native-read-runtime',
      traceId:
        safeTraceIdentity(input.traceId) ||
        safeTraceIdentity(input.imageTraceId) ||
        nativeTraceId(operation, input, index),
      area: 'network',
      operation,
      phase: diagnosticPhase(operation, nativePhase),
      nativePhase,
      outcome: eventOutcome(operation, nativePhase, input.outcome),
      durationMs: safeCount(input.elapsedMs) || 0
    };
    const errorType = safeErrorType(input.errorType);
    if (typeof input.appSessionId === 'string' && /^session-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/.test(input.appSessionId))
      output.appSessionId = input.appSessionId;
    if (typeof input.requestId === 'string' && /^request-[1-9][0-9]{0,9}$/.test(input.requestId))
      output.requestId = input.requestId;
    if (typeof input.processSessionId === 'string' && /^process-[0-9a-f]{32}$/.test(input.processSessionId))
      output.processSessionId = input.processSessionId;
    if (
      typeof input.buildId === 'string' &&
      /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(input.buildId)
    )
      output.buildId = input.buildId;
    const versionCode = safeCount(input.versionCode);
    if (versionCode !== undefined) output.versionCode = versionCode;
    if (
      typeof input.imageSessionId === 'string' &&
      /^session-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/.test(input.imageSessionId)
    )
      output.appSessionId = input.imageSessionId;
    if (typeof input.mediaRef === 'string' && /^media-[1-9][0-9]{0,9}$/.test(input.mediaRef))
      output.mediaRef = input.mediaRef;
    for (const [key, allowed] of eventEnums) {
      const field = closedString(input[key], allowed);
      if (field) output[key === 'protocol' ? 'networkProtocol' : key] = field;
    }
    if (errorType) output.errorType = errorType;
    const socketLocalPort = safeCount(input.socketLocalPort);
    if (socketLocalPort !== undefined && socketLocalPort >= 1 && socketLocalPort <= 65535)
      output.socketLocalPort = socketLocalPort;
    for (const key of booleanKeys) {
      if (typeof input[key] === 'boolean') output[key] = input[key];
    }
    for (const key of identityKeys) {
      const identity = safeIdentity(input[key]);
      if (identity) output[key] = identity;
    }
    for (const key of countKeys) {
      const count = safeCount(input[key]);
      if (count !== undefined) output[key] = count;
    }
    events.push(output);
  }
  return events;
}

export async function readNativeReadNetworkDiagnosticEvents(
  module: NativeReadNetworkModule | undefined = NativeModules.NetworkProxyModule as NativeReadNetworkModule | undefined
) {
  if (!module?.readNetworkDiagnosticEvents) return undefined;
  const raw = await module.readNetworkDiagnosticEvents();
  if (!Array.isArray(raw)) throw new Error('Native diagnostic collection unavailable');
  return normalizeNativeReadNetworkDiagnosticEvents(raw);
}
