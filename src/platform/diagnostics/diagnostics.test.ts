import { captureDiagnosticEvents, eventPayload } from '../../../tests/helpers/diagnosticEvents';
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import {
  beginDiagnosticTrace,
  diagnosticRequestContext,
  diagnosticRequestFields,
  diagnosticTraceForRequest,
  finishDiagnosticTrace,
  hintDiagnosticOutcome,
  markDiagnosticStage,
  recordDiagnosticError,
  setDiagnosticWriter,
  withDiagnosticFetcher,
  withNativeDiagnosticRequest
} from './diagnostics';
import {
  type DiagnosticFields,
  diagnosticRef,
  linkDiagnosticRefs,
  normalizeDiagnosticReason,
  safeDiagnosticOperation,
  safeFields,
  type DiagnosticEvent
} from './diagnosticPolicy';

afterEach(() => {
  setDiagnosticWriter(null);
});

it('preserves bounded verification evidence while rejecting private probe payloads', () => {
  const fields = {
    egressProbeTraceId: 'trace-12',
    egressCheckpoint: 'check',
    egressProbeState: 'completed',
    egressProbeAgeMs: 6000,
    pageObservationAgeMs: 3000,
    pageStatus: 'unknown',
    verificationPage: 'alternate-login',
    verificationAction: 'alternate-auto',
    webViewKey: 4,
    hasChallengeMarker: true,
    hasSessionInitialization: true,
    autoCheckReason: 'armed',
    probeNativeFailure: 'none',
    probeWebViewFailure: 'http-status',
    probeNativeDurationMs: 120,
    probeWebViewDurationMs: 200,
    probeWebViewStatus: 403,
    probeCancelReason: 'navigation'
  } as const satisfies DiagnosticFields;
  expect(safeFields(fields)).toEqual(fields);
  for (const verificationPage of ['challenge', 'alternate', 'alternate-login', 'forum', 'login', 'other']) {
    expect(safeFields({ verificationPage })).toEqual({ verificationPage });
  }
  const events = captureDiagnosticEvents();
  for (const verificationAction of [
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
  ] as const) {
    beginDiagnosticTrace('credential', 'check', { verificationAction });
    expect(events.at(-1)).toMatchObject({ verificationAction });
  }
  for (const verificationAction of ['challenge-open?token=PRIVATE_TOKEN', 'auto-check?token=PRIVATE_TOKEN']) {
    expect(safeFields({ verificationAction })).toEqual({ verificationAction: 'redacted' });
  }
  const autoCheckReasons = [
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
  ] as const;
  for (const autoCheckReason of autoCheckReasons) {
    expect(safeFields({ autoCheckReason })).toEqual({ autoCheckReason });
  }
  expect(safeFields({ hasSessionInitialization: false })).toEqual({ hasSessionInitialization: false });
  expect(
    safeFields({
      autoCheckReason: 'https://linux.do/latest?token=PRIVATE_TOKEN',
      hasSessionInitialization: 'PRIVATE_TOKEN'
    })
  ).toEqual({ autoCheckReason: 'redacted' });
  expectTypeOf<string>().not.toExtend<DiagnosticFields['autoCheckReason']>();
  expect(
    safeFields({
      egressProbeTraceId: 'https://PRIVATE/',
      verificationPage: 'https://PRIVATE/?token=PRIVATE_TOKEN',
      verificationAction: 'PRIVATE_TOKEN',
      webViewKey: 'PRIVATE_TOKEN',
      probeNativeFailure: 'PRIVATE_ERROR',
      probeWebViewFailure: 'PRIVATE_ERROR',
      probeNativeDurationMs: Infinity,
      ip: '192.0.2.1',
      ipHash: 'PRIVATE_HASH',
      body: 'PRIVATE_BODY',
      cookie: 'PRIVATE_COOKIE'
    })
  ).toEqual({
    egressProbeTraceId: 'redacted',
    verificationPage: 'redacted',
    verificationAction: 'redacted',
    probeNativeFailure: 'redacted',
    probeWebViewFailure: 'redacted'
  });
  for (const webViewKey of [NaN, Infinity, -Infinity]) expect(safeFields({ webViewKey })).toEqual({});
});

describe('diagnostic traces', () => {
  it('preserves bounded topic scroll evidence without private payloads', () => {
    const events = captureDiagnosticEvents();
    const fields = {
      source: 'linuxdo',
      topicRef: diagnosticRef('topic', 'private-topic-scroll'),
      cursorRef: diagnosticRef('cursor', 'private-cursor-scroll'),
      scrollReason: 'reply-location',
      scrollPhase: 'momentum',
      targetIndex: 12,
      previousOffset: 3200,
      offset: 0,
      contentHeight: 18000,
      viewportHeight: 800,
      correction: 2500,
      itemCount: 90,
      firstFloor: 31,
      lastFloor: 120
    } as const satisfies DiagnosticFields;
    for (const operation of ['scroll-command', 'scroll-window', 'scroll-position'] as const) {
      expect(safeDiagnosticOperation(operation)).toBe(operation);
      const trace = beginDiagnosticTrace('topic', operation);
      finishDiagnosticTrace(trace, 'success', fields);
      expect(events.at(-1)).toMatchObject({ operation, ...fields });
    }
    expectTypeOf<string>().not.toExtend<DiagnosticFields['scrollReason']>();
    expectTypeOf<string>().not.toExtend<DiagnosticFields['scrollPhase']>();
    expect(
      safeFields({
        scrollReason: 'https://private.example/?token=PRIVATE',
        scrollPhase: 'PRIVATE_BODY',
        targetIndex: 'PRIVATE_BODY',
        offset: Infinity,
        previousOffset: NaN,
        contentHeight: 'PRIVATE_BODY',
        viewportHeight: -Infinity,
        correction: 'PRIVATE_COOKIE',
        firstFloor: 'PRIVATE_ACCOUNT',
        lastFloor: 'PRIVATE_ACCOUNT',
        cursorRef: 'PRIVATE_CURSOR',
        url: 'https://private.example/',
        body: 'PRIVATE_BODY',
        cookie: 'PRIVATE_COOKIE',
        account: 'PRIVATE_ACCOUNT'
      })
    ).toEqual({ scrollReason: 'redacted', scrollPhase: 'redacted', cursorRef: 'redacted' });
    expect(JSON.stringify(events)).not.toContain('private-');
  });

  it('preserves Hermes bytecode coordinates while excluding internal frames and private text', () => {
    const events = captureDiagnosticEvents();
    const error = new Error('private message');
    error.stack =
      'Error: private message\n    at privateName (address at index.android.bundle:1:1048576)\n    at internal (address at InternalBytecode.js:1:640)\n    at other (private/path.js:2:15)\n    at apply (native)';
    recordDiagnosticError('app', 'js-error', error, { isFatal: true });
    expect(events[0]).toMatchObject({
      isFatal: true,
      stackFormat: 'hermes',
      stack: 'Error\n    at [frame] (address at [bundle]:1:1048576)\n    at [frame] ([bundle]:2:15)\n    at [frame]'
    });
    expect(JSON.stringify(events)).not.toMatch(/private|InternalBytecode/);
  });

  it('retains only closed exception classifications and reading durations', () => {
    const events = captureDiagnosticEvents();
    const fixtures = [
      ['fetch failed: PRIVATE_URL', undefined, 'fetch-wrapper'],
      ['PRIVATE_URL', 'ERR_FETCH_REQUEST_CANCELED', 'fetch-request-canceled'],
      [
        "Call to function 'NativeRequest.cancel' has been rejected. PRIVATE_URL",
        'ERR_FUNCTION_CALL',
        'fetch-request-cancel'
      ],
      [
        "Call to function 'NativeResponse.cancelStreaming' has been rejected. PRIVATE_URL",
        'ERR_FUNCTION_CALL',
        'fetch-stream-cancel'
      ],
      ['PRIVATE_URL', 'ERR_UNEXPECTED', 'native-unexpected'],
      [
        "Call to function 'a.b.cancelSelection' has been rejected.\n→ Caused by: Unable to find the class a.b view with tag 123",
        'ERR_L',
        'selection-view-missing'
      ],
      ["Call to function 'a.b.cancelSelection' has been rejected. PRIVATE_URL", 'ERR_X', 'selection-cancel'],
      ["Call to function 'PRIVATE_MODULE.cancel' has been rejected.", 'ERR_FUNCTION_CALL', 'native-function'],
      ['canceled PRIVATE_URL', 'PRIVATE_CODE', 'unknown']
    ] as const;
    for (const [message, code] of fixtures) {
      recordDiagnosticError('app', 'unhandled-rejection', Object.assign(new Error(message), { code }));
    }
    expect(events.map((event) => event.exceptionKind)).toEqual(fixtures.map((fixture) => fixture[2]));
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|ERR_|NativeRequest|NativeResponse|fetch failed/);
    expect(JSON.stringify(events)).not.toMatch(/a\.b|view with tag|cancelSelection/);
    expect(safeFields({ topicTimeMs: 1200, postTimeMs: 1000, exceptionKind: 'PRIVATE_KIND' })).toEqual({
      topicTimeMs: 1200,
      postTimeMs: 1000,
      exceptionKind: 'redacted'
    });
  });

  it('correlates concurrent copied request options without mutating the caller', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('topic', 'open');
    const original = Object.freeze({ method: 'GET', headers: Object.freeze({ Accept: 'application/json' }) });
    const contexts: { requestId?: string; headers: Headers }[] = [];
    const copies: RequestInit[] = [];
    const fetcher = withDiagnosticFetcher(trace, async (_input, init) => {
      const copied = { ...init, signal: new AbortController().signal };
      copies.push(copied);
      const native = withNativeDiagnosticRequest(copied, {
        networkType: copies.length === 1 ? 'wifi' : 'private.invalid',
        latencyMs: 250,
        timeoutMs: 30000
      });
      contexts.push({ ...diagnosticRequestFields(copied), headers: new Headers(native?.headers) });
      expect(diagnosticTraceForRequest(copied)).toBe(trace);
      await Promise.resolve();
      return new Response('ok');
    });
    await Promise.all([fetcher('https://linux.do/t/1.json', original), fetcher('https://linux.do/t/2.json', original)]);
    expect(contexts[0].requestId).not.toBe(contexts[1].requestId);
    for (const context of contexts) {
      expect(context.headers.get('X-WZ-Diagnostic-Request')).toBe(context.requestId);
      expect(context.headers.get('X-WZ-Diagnostic-Trace')).toBe(trace.traceId);
      expect(context.headers.get('X-WZ-Diagnostic-Session')).toBe(trace.appSessionId);
      const stages = events.filter((event) => event.requestId === context.requestId);
      expect(stages.map((event) => event.state)).toEqual(['start', 'network-ready', 'finish']);
      expect(stages[1]).toMatchObject({
        networkType: context === contexts[0] ? 'wifi' : 'unknown',
        latencyMs: 250,
        timeoutMs: 30000
      });
    }
    expect(copies.every((copy) => diagnosticRequestContext(copy) === undefined)).toBe(true);
    expect(original).toEqual({ method: 'GET', headers: { Accept: 'application/json' } });
  });

  it('correlates a trace from intent to one timed terminal event', () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('feed', 'load', { source: 'v2ex' }, 1_000);

    finishDiagnosticTrace(trace, 'failure', { reason: 'network_error' }, 1_250);
    finishDiagnosticTrace(trace, 'success', {}, 1_500);

    expect(events).toEqual([
      expect.objectContaining({
        appSessionId: trace.appSessionId,
        traceId: trace.traceId,
        area: 'feed',
        operation: 'load',
        phase: 'intent',
        outcome: 'success',
        durationMs: 0,
        source: 'v2ex'
      }),
      expect.objectContaining({
        appSessionId: trace.appSessionId,
        traceId: trace.traceId,
        phase: 'finish',
        outcome: 'failure',
        durationMs: 250,
        reason: 'network_error'
      })
    ]);
  });

  it('closes a trace before a writer can reenter its terminal transition', () => {
    expectTypeOf<'finish'>().not.toExtend<Parameters<typeof markDiagnosticStage>[1]>();
    const trace = beginDiagnosticTrace('topic', 'open');
    const recordedEvents: DiagnosticEvent[] = [];
    setDiagnosticWriter((event) => {
      recordedEvents.push(event);
      if (recordedEvents.length !== 1) return;
      hintDiagnosticOutcome(trace, 'failure', { reason: 'parse_empty' });
      markDiagnosticStage(trace, 'apply');
      finishDiagnosticTrace(trace, 'failure');
    });

    finishDiagnosticTrace(trace, 'success');

    expect(recordedEvents).toHaveLength(1);
    expect(recordedEvents[0]).toEqual(expect.objectContaining({ phase: 'finish', outcome: 'success' }));
  });

  it('records only classified request metadata around a fetch', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('network', 'request');
    const fetcher = withDiagnosticFetcher(
      trace,
      async () =>
        new Response('ok', {
          status: 200,
          headers: {
            'content-length': '2',
            'content-type': 'text/plain; charset=utf-8'
          }
        })
    );

    await fetcher('https://www.nodeseek.com/private/topic?token=FAKE_SECRET', {
      method: 'POST',
      headers: { authorization: 'Bearer FAKE_SECRET' }
    });

    const output = events.filter((event) => event.phase === 'transport');
    expect(output).toEqual([
      expect.objectContaining({ endpoint: 'action', method: 'POST', state: 'start' }),
      expect.objectContaining({
        endpoint: 'action',
        method: 'POST',
        state: 'finish',
        status: 200,
        contentType: 'text/plain',
        byteCount: 2,
        outcome: 'success'
      })
    ]);
    expect(JSON.stringify(output)).not.toMatch(/private|topic|token|FAKE_SECRET|authorization|Bearer/);
  });

  it('exposes the parent trace to nested transport fallbacks only while the request is active', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('topic', 'open');
    const init = Object.freeze({ method: 'GET' }) satisfies RequestInit;
    let nestedTrace: unknown;
    let receivedInit: RequestInit | undefined;
    const fetcher = withDiagnosticFetcher(trace, async (_input, nestedInit) => {
      receivedInit = nestedInit;
      nestedTrace = diagnosticTraceForRequest(nestedInit);
      return new Response('ok');
    });

    await fetcher('https://linux.do/t/42.json', init);

    expect(nestedTrace).toBe(trace);
    expect(diagnosticTraceForRequest(receivedInit)).toBeUndefined();
    expect(diagnosticTraceForRequest(init)).toBeUndefined();
    expect(events.filter((event) => event.phase === 'intent')).toHaveLength(1);
  });

  it('keeps privacy-safe media timing, cache and rendition summaries', () => {
    const events = captureDiagnosticEvents();
    const privateUrl = 'https://secret.example/private.png?token=ULTRA_FAKE_SECRET_9';
    const mediaRef = diagnosticRef('media', privateUrl);
    const request = { candidateKind: 'srcset', mediaRef, mediaRole: 'body' } as const;
    const timing = {
      cacheType: 'memory',
      displayMs: 41,
      firstProgressMs: 7,
      loadedBytes: 8192,
      loadMs: 35,
      sourceHeight: 720,
      sourceWidth: 1280,
      totalBytes: 8192
    } as const;
    const trace = beginDiagnosticTrace('media', 'load', { ...request });
    finishDiagnosticTrace(trace, 'success', { ...timing });
    expect(events[0]).toEqual(expect.objectContaining(request));
    expect(events.at(-1)).toEqual(expect.objectContaining(timing));
    expect(mediaRef).toMatch(/^media-\d+$/);
    expect(JSON.stringify(events)).not.toMatch(/secret\.example|ULTRA_FAKE_SECRET_9/);
  });

  it('records a normalized transport failure and rethrows the original error', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('network', 'request');
    const failure = new TypeError('Network request failed');
    const init: RequestInit = { method: 'GET' };
    let receivedInit: RequestInit | undefined;
    const fetcher = withDiagnosticFetcher(trace, async (_input, requestInit) => {
      receivedInit = requestInit;
      expect(diagnosticTraceForRequest(receivedInit)).toBe(trace);
      throw failure;
    });

    await expect(fetcher('https://example.com/private?token=ULTRA_FAKE_SECRET_9', init)).rejects.toBe(failure);
    expect(receivedInit).toBeDefined();
    expect(diagnosticTraceForRequest(receivedInit)).toBeUndefined();

    expect(events.filter((event) => event.phase === 'transport').at(-1)).toEqual(
      expect.objectContaining({
        endpoint: 'external',
        state: 'failure',
        outcome: 'failure',
        reason: 'network_error'
      })
    );
    expect(JSON.stringify(events)).not.toMatch(/example\.com|private|token|ULTRA_FAKE_SECRET_9/);
  });

  it('keeps safe stage summaries on the same trace and ignores stages after finish', () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('topic', 'parse-topic');

    markDiagnosticStage(trace, 'parse', {
      candidateCount: 4,
      validCount: 3,
      droppedCount: 1,
      parserVariant: 'html-topic'
    });
    finishDiagnosticTrace(trace, 'partial');
    markDiagnosticStage(trace, 'apply', { itemCount: 3 });

    expect(events.map((event) => event.phase)).toEqual(['intent', 'parse', 'finish']);
    expect(events[1]).toEqual(
      expect.objectContaining({
        traceId: trace.traceId,
        candidateCount: 4,
        validCount: 3,
        droppedCount: 1,
        parserVariant: 'html-topic'
      })
    );
  });

  it('upgrades a successful terminal event to the most severe hinted outcome', () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('topic', 'open');

    hintDiagnosticOutcome(trace, 'partial', { partialErrorCount: 1 });
    hintDiagnosticOutcome(trace, 'failure', { reason: 'parse_empty', candidateCount: 0 });
    hintDiagnosticOutcome(trace, 'partial', { droppedCount: 2, reason: 'unknown' });
    finishDiagnosticTrace(trace, 'success', { source: 'v2ex', state: 'applied' });

    expect(events.at(-1)).toEqual(
      expect.objectContaining({
        phase: 'finish',
        outcome: 'failure',
        source: 'v2ex',
        state: 'applied',
        reason: 'parse_empty',
        candidateCount: 0,
        droppedCount: 2,
        partialErrorCount: 1
      })
    );
  });

  it.each([
    ['blocked', 'login_required'],
    ['canceled', 'canceled'],
    ['stale', 'stale'],
    ['failure', 'network_error']
  ] as const)('keeps an explicit %s terminal event ahead of adapter hints', (outcome, reason) => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('topic', 'open');

    hintDiagnosticOutcome(trace, 'failure', { reason: 'parse_empty', candidateCount: 0 });
    finishDiagnosticTrace(trace, outcome, { reason });
    hintDiagnosticOutcome(trace, 'partial', { partialErrorCount: 1 });
    finishDiagnosticTrace(trace, 'success');

    expect(events.filter((event) => event.phase === 'finish')).toEqual([expect.objectContaining({ outcome, reason })]);
    expect(events.at(-1)).not.toHaveProperty('candidateCount');
  });

  it('keeps only allowlisted scalar facts and removes paths and credentials', () => {
    const events = captureDiagnosticEvents();
    const unsafeFields = {
      endpoint: 'https://linux.do/users/private?token=ULTRA_FAKE_SECRET_9',
      channel: 'webview',
      state: 'session-expired',
      itemCount: 3,
      replyOrder: 'newest',
      positionKind: 'target',
      resolvedPage: 5,
      hasCookie: true,
      mutationReason: 'password=ULTRA_FAKE_SECRET_9',
      unknown: 'ULTRA_FAKE_SECRET_9',
      payload: { token: 'ULTRA_FAKE_SECRET_9' }
    } as unknown as DiagnosticFields;

    beginDiagnosticTrace(
      'source',
      safeDiagnosticOperation('/users/private?token=ULTRA_FAKE_SECRET_9'),
      unsafeFields,
      1_000
    );

    expect(events[0]).toEqual(
      expect.objectContaining({
        operation: 'unknown',
        endpoint: 'user',
        channel: 'webview',
        state: 'session-expired',
        itemCount: 3,
        replyOrder: 'newest',
        positionKind: 'target',
        resolvedPage: 5,
        hasCookie: true,
        mutationReason: 'redacted'
      })
    );
    expect(events[0]).not.toHaveProperty('unknown');
    expect(events[0]).not.toHaveProperty('payload');
    expect(JSON.stringify(events)).not.toMatch(/users|private|token|ULTRA_FAKE_SECRET_9|password/);
  });

  it('rejects identifier-shaped private text hidden in allowlisted string fields', () => {
    const events = captureDiagnosticEvents();
    const fallbackByField = {
      source: 'redacted',
      site: 'redacted',
      endpoint: 'unknown',
      method: 'OTHER',
      contentType: 'unknown',
      reason: 'unknown',
      variant: 'redacted',
      channel: 'redacted',
      state: 'redacted',
      previousState: 'redacted',
      nextState: 'redacted',
      owner: 'redacted',
      priority: 'redacted',
      store: 'redacted',
      provider: 'redacted',
      route: 'redacted',
      routeKind: 'redacted',
      emptyReason: 'redacted',
      mutationReason: 'redacted',
      action: 'redacted',
      mode: 'redacted',
      flow: 'redacted',
      requestType: 'redacted',
      credentialSource: 'redacted',
      parserVariant: 'redacted',
      transport: 'redacted',
      kind: 'redacted',
      screen: 'redacted',
      section: 'redacted',
      protocol: 'redacted',
      eventType: 'redacted',
      result: 'redacted',
      level: 'redacted',
      queueState: 'redacted',
      csrfSource: 'redacted',
      userAgentSource: 'redacted',
      verificationPage: 'redacted',
      verificationAction: 'redacted',
      autoCheckReason: 'redacted',
      errorName: 'Error',
      message: 'unknown',
      stack: 'redacted',
      topicRef: 'redacted',
      userRef: 'redacted',
      cursorRef: 'redacted'
    } as const;

    beginDiagnosticTrace('search', safeDiagnosticOperation('PRIVATE_OPERATION_91827'));
    for (const key of Object.keys(fallbackByField)) {
      beginDiagnosticTrace('search', 'request', {
        [key]: key === 'route' ? 'codex' : `PRIVATE_${key}_91827`
      } as unknown as DiagnosticFields);
    }

    expect(events[0]).toEqual(expect.objectContaining({ operation: 'unknown' }));
    Object.entries(fallbackByField).forEach(([key, fallback], index) => {
      expect(events[index + 1]?.[key]).toBe(fallback);
    });
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|codex|PrivateError/);
  });

  it('classifies same-site requests by fixed endpoint type without retaining paths', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('network', 'request');
    const fetcher = withDiagnosticFetcher(
      trace,
      async () =>
        new Response('{}', {
          headers: { 'content-type': 'application/problem+json' }
        })
    );

    await fetcher('https://www.nodeseek.com/api/account/getInfo/91827?token=SECRET');
    await fetcher('https://www.nodeseek.com/api/content/list-comments?uid=91827');

    const starts = events.filter((event) => event.phase === 'transport' && event.state === 'start');
    expect(starts).toEqual([
      expect.objectContaining({ endpoint: 'user' }),
      expect.objectContaining({ endpoint: 'replies' })
    ]);
    expect(events.filter((event) => event.state === 'finish').map((event) => event.contentType)).toEqual([
      'application/json',
      'application/json'
    ]);
    expect(JSON.stringify(events.map(eventPayload))).not.toMatch(/getInfo|list-comments|91827|SECRET/);
  });

  it('uses stable, non-reversible references within the app session', () => {
    const firstTopic = diagnosticRef('topic', 'real-topic-id-91827');

    expect(diagnosticRef('topic', 'real-topic-id-91827')).toBe(firstTopic);
    expect(diagnosticRef('topic', 'another-real-topic-id')).not.toBe(firstTopic);
    expect(diagnosticRef('user', 'real-topic-id-91827')).toMatch(/^user-\d+$/);
    expect(firstTopic).toMatch(/^topic-\d+$/);
    expect(firstTopic).not.toContain('91827');
  });

  it('bounds raw and issued diagnostic references without reusing IDs', () => {
    const events = captureDiagnosticEvents();
    const rawAnchor = 'diagnostic-raw-cap-anchor';
    const firstRawRef = diagnosticRef('cursor', rawAnchor);
    for (let index = 0; index < 4_097; index += 1) {
      diagnosticRef('cursor', `diagnostic-raw-cap-${index}`);
    }
    const secondRawRef = diagnosticRef('cursor', rawAnchor);
    expect(secondRawRef).not.toBe(firstRawRef);
    expect(Number(secondRawRef.split('-').at(-1))).toBeGreaterThan(Number(firstRawRef.split('-').at(-1)));
    beginDiagnosticTrace('topic', 'load', { cursorRef: firstRawRef });
    expect(events.at(-1)).toEqual(expect.objectContaining({ cursorRef: firstRawRef }));

    const issuedAnchor = diagnosticRef('user', 'diagnostic-issued-cap-anchor');
    for (let index = 0; index < 8_193; index += 1) {
      diagnosticRef('user', `diagnostic-issued-cap-${index}`);
    }
    beginDiagnosticTrace('user', 'load', { userRef: issuedAnchor });
    expect(events.at(-1)).toEqual(expect.objectContaining({ userRef: 'redacted' }));
  });

  it('links optimized and original media aliases to one process-local reference', () => {
    const displayUrl = 'https://img.example.com/diagnostic-display-640.webp';
    const originalUrl = 'https://img.example.com/diagnostic-original.png';
    const bodyRef = diagnosticRef('media', displayUrl);

    linkDiagnosticRefs('media', [displayUrl, originalUrl]);

    expect(diagnosticRef('media', originalUrl)).toBe(bodyRef);
  });

  it('normalizes failures without reading arbitrary object properties', () => {
    expect(normalizeDiagnosticReason(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe('canceled');
    expect(normalizeDiagnosticReason(new Error('request timeout'))).toBe('timeout');
    expect(normalizeDiagnosticReason(new Error('HTTP 403 forbidden'))).toBe('permission_denied');
    expect(normalizeDiagnosticReason(new Error('HTTP status 500'))).toBe('http_error');
    expect(normalizeDiagnosticReason(new SyntaxError('Unexpected token in JSON'))).toBe('invalid_response');
    expect(normalizeDiagnosticReason(new TypeError('Network request failed'))).toBe('network_error');
    expect(
      normalizeDiagnosticReason({
        message: 'token=ULTRA_FAKE_SECRET_9',
        toString: () => {
          throw new Error('must not stringify');
        }
      })
    ).toBe('unknown');
  });

  it('redacts and bounds uncaught error details', () => {
    const events = captureDiagnosticEvents();
    const error = new Error(
      'PRIVATE_TITLE_91827 PRIVATE_BODY_91827 Failed https://linux.do/users/private?token=ULTRA_FAKE_SECRET_9 password=ULTRA_FAKE_SECRET_9 C:\\Users\\alice\\private.txt'
    );
    error.stack = `${error.message}\n    at privateFn (C:\\Users\\alice\\project\\private.ts:1:2)\n${'x'.repeat(5_000)}`;

    recordDiagnosticError('app', 'uncaught-error', error);

    const event = events[0];
    expect(event).toEqual(expect.objectContaining({ phase: 'finish', outcome: 'failure', errorName: 'Error' }));
    expect(event.message).toBe('unknown');
    expect(event.stack).toBe('Error\n    at [frame] ([bundle]:1:2)');
    expect(JSON.stringify(event)).not.toMatch(
      /PRIVATE_TITLE_91827|PRIVATE_BODY_91827|ULTRA_FAKE_SECRET_9|linux\.do|users|private\.txt|private\.ts|C:\\\\Users/
    );
  });

  it('never lets synchronous or asynchronous writer failures escape', async () => {
    setDiagnosticWriter(() => {
      throw new Error('disk failed');
    });
    expect(() => beginDiagnosticTrace('diagnostic', 'request')).not.toThrow();

    setDiagnosticWriter(async () => {
      throw new Error('async disk failed');
    });
    expect(() => beginDiagnosticTrace('diagnostic', 'request')).not.toThrow();
    await Promise.resolve();
  });
});
