import { discourseTopicJson } from '@/domain/forum/topicLinkIdentity.cjs';
import {
  diagnosticRef,
  endpointClass,
  normalizeDiagnosticReason,
  safeByteCount,
  safeContentType,
  safeDiagnosticOperation,
  safeExceptionKind,
  safeFields,
  safeMethod,
  safeNetworkType,
  sanitizeErrorStack,
  type DiagnosticArea,
  type DiagnosticEvent,
  type DiagnosticFetcher,
  type DiagnosticFields,
  type DiagnosticOutcome,
  type DiagnosticOperation,
  type DiagnosticPhase,
  type DiagnosticTrace,
  type DiagnosticWriter
} from './diagnosticPolicy';

const appSessionId = `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

type DiagnosticTraceHint = { outcome: 'partial' | 'failure'; fields: DiagnosticFields };
type DiagnosticTraceState = { kind: 'open'; hint: DiagnosticTraceHint | null } | { kind: 'finished' };

const traceStates = new WeakMap<DiagnosticTrace, DiagnosticTraceState>();

const DIAGNOSTIC_REQUEST = Symbol('wz.diagnosticRequest');

type DiagnosticRequestContext = { trace: DiagnosticTrace; requestId: string; active: boolean };
type DiagnosticRequestInit = RequestInit & { [DIAGNOSTIC_REQUEST]?: DiagnosticRequestContext };

let traceSequence = 0;
let requestSequence = 0;

let writer: DiagnosticWriter | null = null;

export function setDiagnosticWriter(nextWriter: DiagnosticWriter | null) {
  writer = nextWriter;
}

export function beginDiagnosticTrace(
  area: DiagnosticArea,
  operation: DiagnosticOperation,
  fields: DiagnosticFields = {},
  now = Date.now()
): DiagnosticTrace {
  const trace = createTrace(area, operation, now);
  emit(trace, 'intent', 'success', fields, now);
  return trace;
}

export function markDiagnosticStage(
  trace: DiagnosticTrace,
  phase: Exclude<DiagnosticPhase, 'finish'>,
  fields: DiagnosticFields = {}
) {
  if (traceStates.get(trace)?.kind !== 'finished') {
    emit(trace, phase, 'success', fields, Date.now());
  }
}

export function finishDiagnosticTrace(
  trace: DiagnosticTrace,
  outcome: DiagnosticOutcome,
  fields: DiagnosticFields = {},
  now = Date.now()
) {
  const state = traceStates.get(trace);
  if (state?.kind === 'finished') {
    return;
  }
  traceStates.set(trace, { kind: 'finished' });
  const hint = outcome === 'success' || outcome === 'noop' || outcome === 'partial' ? state?.hint : null;
  emit(trace, 'finish', hint?.outcome ?? outcome, hint ? { ...fields, ...hint.fields } : fields, now);
}

export function hintDiagnosticOutcome(
  trace: DiagnosticTrace,
  outcome: 'partial' | 'failure',
  fields: DiagnosticFields = {}
) {
  const state = traceStates.get(trace);
  if (state?.kind === 'finished') {
    return;
  }
  const previous = state?.hint;
  traceStates.set(trace, {
    kind: 'open',
    hint:
      previous?.outcome === 'failure' && outcome === 'partial'
        ? { outcome: previous.outcome, fields: { ...fields, ...previous.fields } }
        : { outcome, fields: { ...previous?.fields, ...fields } }
  });
}

export function withDiagnosticFetcher(trace: DiagnosticTrace, fetcher: DiagnosticFetcher): DiagnosticFetcher {
  return async (input, init) => {
    const startedAt = Date.now();
    const parent = diagnosticRequestContext(init);
    const context = { trace, requestId: `request-${++requestSequence}`, active: true };
    const requestInit: DiagnosticRequestInit = { ...init, [DIAGNOSTIC_REQUEST]: context };
    const requestFields: DiagnosticFields = {
      requestId: context.requestId,
      ...(parent ? { parentRequestId: parent.requestId } : {}),
      endpoint: endpointClass(input, requestInit.method),
      method: safeMethod(requestInit.method)
    };
    try {
      const url = new URL(input);
      const topic = discourseTopicJson(url);
      if (topic && !topic.batch && requestFields.method === 'GET') {
        const topicId = topic.id;
        const headers = new Headers(requestInit.headers);
        Object.assign(requestFields, {
          source: 'linuxdo',
          topicRef: diagnosticRef('topic', `linuxdo:${topicId}`),
          isTrackVisit: url.searchParams.get('track_visit') === 'true',
          hasTrackView: headers.get('Discourse-Track-View') === '1',
          isTrackViewTopicIdMatch: headers.get('Discourse-Track-View-Topic-Id') === topicId
        });
      }
    } catch {
      // A diagnostic projection must never prevent the original request.
    }
    emit(trace, 'transport', 'success', { ...requestFields, state: 'start' }, startedAt);
    try {
      const response = await fetcher(input, requestInit);
      const finishedAt = Date.now();
      const contentType = safeContentType(response.headers.get('content-type'));
      const byteCount = safeByteCount(response.headers.get('content-length'));
      emit(
        trace,
        'transport',
        response.ok ? 'success' : 'failure',
        {
          ...requestFields,
          state: 'finish',
          status: response.status,
          ...(contentType ? { contentType } : {}),
          ...(byteCount === undefined ? {} : { byteCount }),
          transportDurationMs: Math.max(0, finishedAt - startedAt)
        },
        finishedAt
      );
      return response;
    } catch (error) {
      const finishedAt = Date.now();
      const reason = normalizeDiagnosticReason(error);
      emit(
        trace,
        'transport',
        reason === 'canceled' ? 'canceled' : 'failure',
        {
          ...requestFields,
          state: 'failure',
          reason,
          transportDurationMs: Math.max(0, finishedAt - startedAt)
        },
        finishedAt
      );
      throw error;
    } finally {
      context.active = false;
    }
  };
}

export function diagnosticRequestContext(init?: RequestInit) {
  const context = (init as DiagnosticRequestInit | undefined)?.[DIAGNOSTIC_REQUEST];
  return context?.active ? context : undefined;
}

export function diagnosticTraceForRequest(init?: RequestInit) {
  return diagnosticRequestContext(init)?.trace;
}

export function diagnosticRequestFields(init?: RequestInit): Pick<DiagnosticFields, 'requestId'> {
  const context = diagnosticRequestContext(init);
  return context ? { requestId: context.requestId } : {};
}

export function withNativeDiagnosticRequest(
  init: RequestInit | undefined,
  admission: { networkType?: string; latencyMs: number; timeoutMs?: number }
): RequestInit | undefined {
  const context = diagnosticRequestContext(init);
  if (!context) return init;
  markDiagnosticStage(context.trace, 'transport', {
    state: 'network-ready',
    requestId: context.requestId,
    networkType: safeNetworkType(admission.networkType),
    latencyMs: admission.latencyMs,
    timeoutMs: admission.timeoutMs
  });
  const headers = new Headers(init?.headers);
  headers.set('X-WZ-Diagnostic-Session', context.trace.appSessionId);
  headers.set('X-WZ-Diagnostic-Trace', context.trace.traceId);
  headers.set('X-WZ-Diagnostic-Request', context.requestId);
  return { ...init, headers };
}

export function recordDiagnosticError(
  area: DiagnosticArea,
  operation: DiagnosticOperation,
  error: unknown,
  context: DiagnosticFields = {}
) {
  const now = Date.now();
  const trace = createTrace(area, operation, now);
  const reason = normalizeDiagnosticReason(error);
  const exception = error instanceof Error ? error : null;
  const stack = exception?.stack;
  const stackFormat: DiagnosticFields['stackFormat'] =
    context.stackFormat || (stack && /\(address at /.test(stack) ? 'hermes' : 'source');
  finishDiagnosticTrace(
    trace,
    'failure',
    {
      ...context,
      reason,
      exceptionKind: safeExceptionKind(error),
      ...(exception ? { errorName: exception.name, message: reason } : {}),
      ...(exception && stack
        ? {
            stack: sanitizeErrorStack(stack, exception.name),
            stackFormat
          }
        : {})
    },
    now
  );
}

function emit(
  trace: DiagnosticTrace,
  phase: DiagnosticPhase,
  outcome: DiagnosticOutcome,
  fields: Readonly<Record<string, unknown>>,
  now: number
) {
  if (!writer) {
    return;
  }
  const event: DiagnosticEvent = {
    schemaVersion: 1,
    time: new Date(now).toISOString(),
    appSessionId: trace.appSessionId,
    traceId: trace.traceId,
    area: trace.area,
    operation: trace.operation,
    phase,
    outcome,
    durationMs: Math.max(0, now - trace.startedAt),
    ...safeFields(fields)
  };
  try {
    void Promise.resolve(writer(event)).catch(() => undefined);
  } catch {
    // Diagnostics must never change app behavior.
  }
}

export function createTrace(
  area: DiagnosticArea,
  operation: DiagnosticOperation,
  startedAt = Date.now()
): DiagnosticTrace {
  const trace: DiagnosticTrace = {
    appSessionId,
    traceId: `trace-${++traceSequence}`,
    area,
    operation: safeDiagnosticOperation(operation),
    startedAt
  };
  traceStates.set(trace, { kind: 'open', hint: null });
  return trace;
}
