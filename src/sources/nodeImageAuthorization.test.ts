import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimNodeImageConnectAttempt,
  cancelNodeImageAuthOpening,
  createNodeImageAuthNonce,
  nodeImageAuthBridgeEvidenceMatchesPhase,
  nodeImageAuthFlowCanAcceptMessage,
  processNodeImageAuthMessage,
  runNodeImageAuthOpening,
  runNodeImageAuthSingleFlight,
  terminateNodeImageAuthFlow,
  type NodeImageAuthState,
  type NodeImageAuthFlow,
  type NodeImageAuthOpeningState
} from './nodeImageAuthorization';
import { expectCalledOnce, expectNoCalls } from '../../tests/unit/checks';

function createFlow(state: NodeImageAuthState = { phase: 'nodeimage-session' }): NodeImageAuthFlow {
  return {
    credentialGeneration: 7,
    nonce: '00112233445566778899aabbccddeeff',
    owner: { identityKey: 'nodeseek:42', sessionEpoch: 3 },
    state
  };
}

describe('NodeImage authorization flow', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('creates a 128-bit nonce through Web Crypto when the runtime provides it', async () => {
    const randomBytes = Uint8Array.from([
      0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff
    ]);
    const getRandomValues = vi.fn((target: Uint8Array) => {
      target.set(randomBytes);
      return target;
    });
    const mathRandom = vi.spyOn(Math, 'random');
    vi.stubGlobal('crypto', { getRandomValues });

    const nativeRandomHex = vi.fn();
    await expect(createNodeImageAuthNonce(nativeRandomHex)).resolves.toBe('00112233445566778899aabbccddeeff');
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(getRandomValues.mock.calls[0]?.[0]).toBeInstanceOf(Uint8Array);
    expect(getRandomValues.mock.calls[0]?.[0]).toHaveLength(16);
    expectNoCalls({ nativeRandomHex, mathRandom });
  });

  it('uses the existing native SecureRandom provider when Hermes has no Web Crypto', async () => {
    vi.stubGlobal('crypto', undefined);
    const mathRandom = vi.spyOn(Math, 'random');
    const nativeRandomHex = vi.fn(async () => '00112233445566778899AABBCCDDEEFF');

    await expect(createNodeImageAuthNonce(nativeRandomHex)).resolves.toBe('00112233445566778899aabbccddeeff');
    expect(nativeRandomHex).toHaveBeenCalledWith(16);
    expect(mathRandom).not.toHaveBeenCalled();
  });

  it('fails closed when every secure random provider is unavailable or invalid', async () => {
    vi.stubGlobal('crypto', undefined);
    await expect(createNodeImageAuthNonce(async () => 'short')).rejects.toThrow('secure random');
    await expect(
      createNodeImageAuthNonce(async () => {
        throw new Error('entropy unavailable');
      })
    ).rejects.toThrow('secure random');

    vi.stubGlobal('crypto', {
      getRandomValues: () => {
        throw new Error('entropy unavailable');
      }
    });
    await expect(createNodeImageAuthNonce(async () => '00'.repeat(16))).rejects.toThrow('Web Crypto getRandomValues');
  });

  it('single-flights async initialization and clears after settlement', async () => {
    const slot: { current: NodeImageAuthOpeningState } = { current: { phase: 'idle' } };
    const nonce = Promise.withResolvers<void>();
    const result = Promise.withResolvers<string | null>();
    const initialize = vi.fn(async (isCurrent: () => boolean) => {
      await nonce.promise;
      return isCurrent() ? result.promise : null;
    });

    const first = runNodeImageAuthSingleFlight(slot, initialize);
    const second = runNodeImageAuthSingleFlight(slot, initialize);

    nonce.resolve();
    result.resolve('authorized-key');
    await expect(Promise.all([first, second])).resolves.toEqual(['authorized-key', 'authorized-key']);
    expect(initialize).toHaveBeenCalledOnce();

    const third = runNodeImageAuthSingleFlight(slot, async () => null);
    await expect(third).resolves.toBeNull();
  });

  it('owns the opening before initialization and does not clear a replacement from an old settlement', async () => {
    const slot: { current: NodeImageAuthOpeningState } = { current: { phase: 'idle' } };
    const old = Promise.withResolvers<string | null>();
    const current = Promise.withResolvers<string | null>();
    const oldOpening = runNodeImageAuthSingleFlight(slot, async (isCurrent) => {
      expect(isCurrent()).toBe(true);
      return old.promise;
    });
    cancelNodeImageAuthOpening(slot);
    const replacement = runNodeImageAuthSingleFlight(slot, () => current.promise);
    old.resolve(null);
    await oldOpening;
    const joined = runNodeImageAuthSingleFlight(slot, async () => 'unexpected');
    current.resolve('new-key');
    await expect(Promise.all([replacement, joined])).resolves.toEqual(['new-key', 'new-key']);
  });

  it('closes a pending secure-random continuation before it opens a stale surface', async () => {
    const slot: { current: NodeImageAuthOpeningState } = { current: { phase: 'idle' } };
    const nonce = Promise.withResolvers<string>();
    const open = vi.fn(async () => 'unexpected-key');
    const opening = runNodeImageAuthOpening(slot, {
      createNonce: () => nonce.promise,
      onError: vi.fn(),
      open
    });

    cancelNodeImageAuthOpening(slot);
    nonce.resolve('00112233445566778899aabbccddeeff');

    await expect(opening).resolves.toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(slot.current.phase).toBe('idle');
  });

  it.each([
    ['nodeimage-session', 'https://www.nodeimage.com', 'https://www.nodeimage.com/'],
    ['nodeimage-session', 'https://www.nodeimage.com/account', 'https://www.nodeimage.com/'],
    ['nodeseek-cauth', 'https://www.nodeseek.com', 'https://www.nodeseek.com/connect?target=NodeImage'],
    [
      'nodeseek-cauth',
      'https://www.nodeseek.com/connect?target=NodeImage',
      'https://www.nodeseek.com/connect?target=NodeImage'
    ],
    [
      'nodeseek-cauth',
      'https://www.nodeseek.com:443/connect?target=NodeImage',
      'https://www.nodeseek.com:443/connect?target=NodeImage'
    ],
    ['nodeimage-verify', 'https://www.nodeimage.com', 'https://www.nodeimage.com/']
  ] as const)('accepts phase %s with source %s and document %s', (phase, sourceUrl, documentUrl) => {
    expect(nodeImageAuthBridgeEvidenceMatchesPhase(phase, sourceUrl, documentUrl)).toBe(true);
  });

  it.each([
    ['missing document URL', 'https://www.nodeseek.com', ''],
    ['wrong source origin', 'https://nodeseek.com', 'https://www.nodeseek.com/connect?target=NodeImage'],
    ['wrong document origin', 'https://www.nodeseek.com', 'https://auth.nodeseek.com/connect?target=NodeImage'],
    ['wrong document path', 'https://www.nodeseek.com', 'https://www.nodeseek.com/connect/?target=NodeImage'],
    ['wrong document query', 'https://www.nodeseek.com', 'https://www.nodeseek.com/connect?target=nodeimage'],
    ['source userinfo', 'https://user@www.nodeseek.com', 'https://www.nodeseek.com/connect?target=NodeImage'],
    ['document userinfo', 'https://www.nodeseek.com', 'https://user@www.nodeseek.com/connect?target=NodeImage'],
    ['HTTP source', 'http://www.nodeseek.com', 'https://www.nodeseek.com/connect?target=NodeImage'],
    ['HTTP document', 'https://www.nodeseek.com', 'http://www.nodeseek.com/connect?target=NodeImage'],
    ['non-default source port', 'https://www.nodeseek.com:444', 'https://www.nodeseek.com/connect?target=NodeImage'],
    ['non-default document port', 'https://www.nodeseek.com', 'https://www.nodeseek.com:444/connect?target=NodeImage'],
    ['document fragment', 'https://www.nodeseek.com', 'https://www.nodeseek.com/connect?target=NodeImage#done']
  ])('rejects %s', (_label, sourceUrl, documentUrl) => {
    expect(nodeImageAuthBridgeEvidenceMatchesPhase('nodeseek-cauth', sourceUrl, documentUrl)).toBe(false);
  });

  it('propagates initialization failure to all waiters and allows a new attempt', async () => {
    const slot: { current: NodeImageAuthOpeningState } = { current: { phase: 'idle' } };
    const failed = runNodeImageAuthSingleFlight(slot, async () => {
      throw new Error('initialization failed');
    });
    const joined = runNodeImageAuthSingleFlight(slot, async () => null);
    await Promise.all([failed, joined].map((request) => expect(request).rejects.toThrow('initialization failed')));
    await expect(runNodeImageAuthSingleFlight(slot, async () => 'new')).resolves.toBe('new');
  });

  const runtime = {
    identityKey: 'nodeseek:42',
    sourceEnabled: true,
    identityTrust: 'confirmed' as const,
    sessionEpoch: 3
  };

  function createBridge(state?: NodeImageAuthState) {
    const flow = createFlow(state);
    const connectTarget = { postMessage: vi.fn() };
    const effects = {
      complete: vi.fn(async () => undefined),
      connectTarget,
      fail: vi.fn(),
      mark: vi.fn(),
      mountCurrentPhase: vi.fn()
    };
    const receive = (data: string, sourceUrl = 'https://www.nodeimage.com') =>
      processNodeImageAuthMessage(flow, { data, sourceUrl }, runtime, 7, effects);
    const send = (type: string, data: Record<string, unknown> = {}) =>
      receive(JSON.stringify({ ...data, documentUrl: 'https://www.nodeimage.com/', nonce: flow.nonce, type }));
    const sendConnect = (type: string, data: Record<string, unknown> = {}) =>
      receive(
        JSON.stringify({
          ...data,
          documentUrl: 'https://www.nodeseek.com/connect?target=NodeImage',
          nonce: flow.nonce,
          type
        }),
        'https://www.nodeseek.com'
      );
    return { flow, effects, connectTarget, receive, send, sendConnect };
  }

  it('rejects late messages after owner, epoch, generation, or terminal changes', () => {
    const flow = createFlow();

    expect(nodeImageAuthFlowCanAcceptMessage(flow, runtime, 7)).toBe(true);
    expect(nodeImageAuthFlowCanAcceptMessage(flow, { ...runtime, identityKey: 'nodeseek:99' }, 7)).toBe(false);
    expect(nodeImageAuthFlowCanAcceptMessage(flow, { ...runtime, sessionEpoch: 4 }, 7)).toBe(false);
    expect(nodeImageAuthFlowCanAcceptMessage(flow, { ...runtime, identityTrust: 'unknown' }, 7)).toBe(false);
    expect(nodeImageAuthFlowCanAcceptMessage(flow, { ...runtime, sourceEnabled: false }, 7)).toBe(false);
    expect(nodeImageAuthFlowCanAcceptMessage(flow, runtime, 8)).toBe(false);

    expect(terminateNodeImageAuthFlow(flow)).toBe(true);
    expect(terminateNodeImageAuthFlow(flow)).toBe(false);
    expect(nodeImageAuthFlowCanAcceptMessage(flow, runtime, 7)).toBe(false);
  });

  it('grants one native Connect attempt across repeated document readiness', () => {
    const flow = createFlow({ phase: 'nodeseek-cauth', connect: 'awaiting-ready' });

    expect(claimNodeImageConnectAttempt(flow)).toBe(true);
    expect(claimNodeImageConnectAttempt(flow)).toBe(false);
  });

  it('does not claim Connect from session, verification or terminal states', () => {
    const states: NodeImageAuthState[] = [
      { phase: 'nodeimage-session' },
      { phase: 'nodeimage-verify', payload: { data: 'data', sign: 'sign', wtf: 'wtf' } },
      { phase: 'terminal' }
    ];
    for (const state of states) expect(claimNodeImageConnectAttempt(createFlow(state))).toBe(false);
  });

  it('never starts Connect without both valid bridge proofs', async () => {
    const { flow, connectTarget, effects, receive } = createBridge({
      phase: 'nodeseek-cauth',
      connect: 'awaiting-ready'
    });
    const invalidEvidence = [
      ['https://www.nodeseek.com', ''],
      ['https://nodeseek.com', 'https://www.nodeseek.com/connect?target=NodeImage'],
      ['https://www.nodeseek.com', 'https://www.nodeseek.com/connect?target=nodeimage'],
      ['https://www.nodeseek.com', 'https://www.nodeseek.com/connect?target=NodeImage#done']
    ];

    for (const [sourceUrl, documentUrl] of invalidEvidence) {
      await receive(JSON.stringify({ documentUrl, nonce: flow.nonce, type: 'nodeimage-connect-ready' }), sourceUrl);
    }

    expect(flow.state).toEqual({ phase: 'nodeseek-cauth', connect: 'awaiting-ready' });
    expectNoCalls({ postMessage: connectTarget.postMessage, mark: effects.mark, fail: effects.fail });
  });

  it('completes an existing NodeImage session without Connect and settles once', async () => {
    const { flow, connectTarget, effects, receive, send } = createBridge();
    for (const data of [
      '{',
      'null',
      '[]',
      JSON.stringify({ api_key: 'untrusted-key', type: 'nodeimage-session-key' })
    ]) {
      await receive(data);
    }
    const session = { api_key: 'session-key', nodeSeekUserId: '42' };
    await send('nodeimage-session-key', session);
    await send('nodeimage-session-key', session);

    expect(effects.complete).toHaveBeenCalledTimes(1);
    expect(effects.complete).toHaveBeenCalledWith('session-key');
    expect(effects.mark).toHaveBeenCalledWith('session-reused');
    expect(effects.mountCurrentPhase).not.toHaveBeenCalled();
    expect(connectTarget.postMessage).not.toHaveBeenCalled();
    expect(effects.fail).not.toHaveBeenCalled();
    expect(flow.state.phase).toBe('terminal');
  });

  it.each([undefined, '99'])(
    'requires consent to reconnect an unconfirmed existing session (%s)',
    async (nodeSeekUserId) => {
      const flow = createFlow();
      const consent = Promise.withResolvers<boolean>();
      const effects = {
        complete: vi.fn(),
        connectTarget: null,
        fail: vi.fn(),
        mark: vi.fn(),
        mountCurrentPhase: vi.fn(),
        requestReconnect: vi.fn(() => consent.promise)
      };
      const message = {
        sourceUrl: 'https://www.nodeimage.com',
        data: JSON.stringify({
          type: 'nodeimage-session-key',
          documentUrl: 'https://www.nodeimage.com/',
          nonce: flow.nonce,
          apiKey: 'fixture-session-key',
          nodeSeekUserId
        })
      };
      const first = processNodeImageAuthMessage(flow, message, runtime, 7, effects);
      await processNodeImageAuthMessage(flow, message, runtime, 7, effects);
      expectNoCalls({ complete: effects.complete, mountCurrentPhase: effects.mountCurrentPhase });
      expect(effects.requestReconnect).toHaveBeenCalledTimes(1);
      consent.resolve(nodeSeekUserId === undefined);
      await first;
      expect(effects.mountCurrentPhase).toHaveBeenCalledTimes(nodeSeekUserId === undefined ? 1 : 0);
      expect(effects.complete).not.toHaveBeenCalled();
    }
  );

  it('requires a provider owner before admitting a completed Connect key', async () => {
    const { effects, send } = createBridge({
      phase: 'nodeimage-verify',
      payload: { data: 'sample', sign: 'sample', wtf: 'sample' }
    });
    await send('nodeimage-api-key', { apiKey: 'sample' });
    expect(effects.complete).not.toHaveBeenCalled();
    expect(effects.fail).toHaveBeenCalledTimes(1);
  });

  it.each(['session', 'connect'])('ends a failed %s without mounting another page', async (stage) => {
    const { flow, effects, send, sendConnect } = createBridge(
      stage === 'connect' ? { phase: 'nodeseek-cauth', connect: 'started' } : undefined
    );
    if (stage === 'session') await send('nodeimage-session-error');
    else await sendConnect('nodeimage-auth-error');
    expect(flow.state.phase).toBe('terminal');
    expect(effects.fail).toHaveBeenCalledTimes(1);
    expectNoCalls({ mount: effects.mountCurrentPhase, complete: effects.complete });
  });

  it('drives one Connect through verify, then ignores every late result', async () => {
    const { flow, connectTarget, effects, send, sendConnect } = createBridge();
    await send('nodeimage-api-key', { apiKey: 'premature', nodeSeekUserId: '42' });
    await send('nodeimage-session-expired', { status: 401 });
    await sendConnect('nodeimage-auth-error');
    await sendConnect('nodeimage-connect-ready');
    await sendConnect('nodeimage-connect-ready');
    await sendConnect('nodeimage-session-error');
    await sendConnect('nodeimage-auth-data', {
      data: 'auth-data',
      sign: 'auth-sign',
      wtf: 'auth-wtf'
    });
    expect(flow.state).toEqual({
      phase: 'nodeimage-verify',
      payload: { data: 'auth-data', sign: 'auth-sign', wtf: 'auth-wtf' }
    });
    await send('nodeimage-session-key', { apiKey: 'late-session', nodeSeekUserId: '42' });
    await send('nodeimage-api-key', { apiKey: 'verified-key', nodeSeekUserId: '42' });
    await send('nodeimage-api-key', { apiKey: 'late-key' });

    expect(connectTarget.postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(connectTarget.postMessage.mock.calls[0]?.[0] || '{}')).toEqual({
      nonce: flow.nonce,
      type: 'nodeimage-connect-start'
    });
    expect(effects.mountCurrentPhase).toHaveBeenCalledTimes(2);
    expect(effects.mark.mock.calls.map(([state]) => state)).toEqual([
      'session-expired',
      'connect-started',
      'connect-finished'
    ]);
    expect(effects.complete).toHaveBeenCalledTimes(1);
    expect(effects.complete).toHaveBeenCalledWith('verified-key');
    expect(effects.fail).not.toHaveBeenCalled();
    expect(flow.state.phase).toBe('terminal');
  });

  it('terminates an unknown session result before a late expired message', async () => {
    const { flow, connectTarget, effects, send } = createBridge();

    await send('nodeimage-session-expired', { status: 403 });
    await send('nodeimage-session-expired', { status: 401 });

    expect(effects.fail).toHaveBeenCalledTimes(1);
    expect(effects.mountCurrentPhase).not.toHaveBeenCalled();
    expect(connectTarget.postMessage).not.toHaveBeenCalled();
    expect(effects.complete).not.toHaveBeenCalled();
    expect(flow.state.phase).toBe('terminal');
  });

  it('requires explicit UID on session reuse and verifies case-insensitive username after fresh Connect (#9)', async () => {
    async function submitKey(
      flow: NodeImageAuthFlow,
      type: 'nodeimage-session-key' | 'nodeimage-api-key',
      data: Record<string, unknown>
    ) {
      const effects = {
        complete: vi.fn(async () => undefined),
        connectTarget: null,
        fail: vi.fn(),
        mark: vi.fn(),
        mountCurrentPhase: vi.fn(),
        requestReconnect: vi.fn(async () => false)
      };
      await processNodeImageAuthMessage(
        flow,
        {
          sourceUrl: 'https://www.nodeimage.com',
          data: JSON.stringify({ type, documentUrl: 'https://www.nodeimage.com/', nonce: flow.nonce, ...data })
        },
        runtime,
        7,
        effects
      );
      return effects;
    }

    const owner = { identityKey: 'nodeseek:42', sessionEpoch: 3, username: 'alice' };
    const verification = () => createFlow({ phase: 'nodeimage-verify', payload: { data: 'd', sign: 's', wtf: 'w' } });
    const sessionEffects = await submitKey({ ...createFlow(), owner }, 'nodeimage-session-key', {
      apiKey: 'status-session-key',
      nodeSeekUsername: 'Alice'
    });
    expect(sessionEffects.complete).not.toHaveBeenCalled();
    expectCalledOnce({ requestReconnect: sessionEffects.requestReconnect, fail: sessionEffects.fail });

    const verifyEffects = await submitKey({ ...verification(), owner }, 'nodeimage-api-key', {
      apiKey: 'status-verified-key',
      nodeSeekUsername: 'ALICE'
    });
    expect(verifyEffects.complete).toHaveBeenCalledWith('status-verified-key');
    expect(verifyEffects.fail).not.toHaveBeenCalled();

    for (const badPayload of [
      { apiKey: 'other-user-key', nodeSeekUsername: 'bob' },
      { apiKey: 'conflict-uid-key', nodeSeekUserId: '99', nodeSeekUsername: 'alice' },
      { apiKey: 'conflict-name-key', nodeSeekUserId: '42', nodeSeekUsername: 'bob' }
    ]) {
      const badEffects = await submitKey({ ...verification(), owner }, 'nodeimage-api-key', badPayload);
      expect(badEffects.complete).not.toHaveBeenCalled();
      expect(badEffects.fail).toHaveBeenCalledTimes(1);
    }

    const noOwnerNameEffects = await submitKey(verification(), 'nodeimage-api-key', {
      apiKey: 'missing-owner-username-key',
      nodeSeekUsername: 'alice'
    });
    expect(noOwnerNameEffects.complete).not.toHaveBeenCalled();
    expect(noOwnerNameEffects.fail).toHaveBeenCalledTimes(1);
  });
});
