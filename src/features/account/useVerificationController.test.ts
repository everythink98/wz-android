import type { WebView } from 'react-native-webview';
import { casePairs } from '../../../tests/helpers/casePairs';
import { linuxDoWebViewMessage } from '../../../tests/helpers/linuxDoWebViewMessage';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { afterEach, describe, expect, it, vi } from 'vitest';

const effectCleanups = vi.hoisted(() => [] as (() => void)[]);

vi.mock('react', () => ({
  useCallback: <T>(callback: T) => callback,
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) effectCleanups.push(cleanup);
  },
  useLayoutEffect: (effect: () => void) => effect(),
  useState: <T>(value: T) => [value, vi.fn()],
  useRef: <T>(value: T) => ({ current: value })
}));

vi.mock('react-native', () => ({
  InteractionManager: {
    runAfterInteractions: vi.fn((callback: () => void) => {
      callback();
      return { cancel: vi.fn() };
    })
  }
}));

const serverStateMocks = vi.hoisted(() => ({
  recoveryActive: vi.fn(() => true),
  query: null as { isActive: () => boolean; state: { errorUpdateCount: number; dataUpdateCount?: number } } | null
}));

const egressMocks = vi.hoisted(() => {
  const createProbe = () => ({
    settled: Promise.resolve(),
    receive: vi.fn(() => true),
    cancel: vi.fn(),
    snapshot: vi.fn(() => ({
      traceId: 'trace-997',
      startedAt: Date.now(),
      completedAt: undefined as number | undefined,
      fields: {} as DiagnosticFields
    }))
  });
  return { createProbe, start: vi.fn((_options: unknown) => createProbe()) };
});

vi.mock('@/platform/network/cloudflareEgressDiagnostics', () => ({
  startCloudflareEgressProbe: egressMocks.start
}));

vi.mock('@/platform/network/linuxDoLoginInitialization', () => ({
  waitForLinuxDoLoginInitialization: vi.fn(async () => true)
}));

vi.mock('@/platform/query/serverState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/platform/query/serverState')>();
  return {
    ...actual,
    appQueryClient: {
      cancelQueries: vi.fn(async () => undefined),
      defaultQueryOptions: actual.appQueryClient.defaultQueryOptions.bind(actual.appQueryClient),
      getQueryCache: () => ({
        get: () =>
          serverStateMocks.query ?? {
            isActive: serverStateMocks.recoveryActive,
            state: { errorUpdateCount: 0, dataUpdateCount: 0 }
          }
      })
    }
  };
});

import type { SiteSessionEvent, SiteSessionState } from '@/domain/session/siteSessionState';
import type {
  AccountReconcileResult,
  LinuxDoReadingRecovery,
  ReadResumeOutcome
} from '@/domain/session/sessionContracts';
import type { Fetcher } from '@/platform/network/request';
import { waitForLinuxDoLoginInitialization } from '@/platform/network/linuxDoLoginInitialization';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import { useVerificationController, type LinuxDoRecoveryScope } from './useVerificationController';
import { aggregateForumReadPlan, resolveForumReadPlan, type ForumReadPlan } from '@/domain/forum/readPlan';
import { expectCalledOnce, expectNoCalls } from '../../../tests/unit/checks';
import { testForumUser } from '../../../tests/helpers/topicFixtures';
import { createTestSiteSession } from '../../../tests/helpers/accountSessions';

const ref = <T>(current: T) => ({ current });
const recoveryQueryKeyFor = (id: string) => ['forum', 'linuxdo', 'test-recovery', { id }] as const;
const loggedInSession: SiteSessionState = {
  site: 'linuxdo',
  status: 'logged-in',
  cookieSummary: ['_forum_session'],
  isVerifying: false,
  currentUser: { ...testForumUser('linuxdo', '42', 'alice'), displayName: 'Alice' },
  lastVerifiedAt: '2026-07-24T00:00:00.000Z'
};
const anonymousSession: SiteSessionState = createTestSiteSession('linuxdo');
const anonymousReconcile = async (): Promise<AccountReconcileResult> => ({
  status: 'anonymous',
  session: anonymousSession
});
const unknownIdentity = (message: string): AccountReconcileResult => ({
  status: 'unknown',
  error: message,
  errorInfo: { kind: 'ordinary', message }
});
const flushEffectCleanups = () => effectCleanups.splice(0).forEach((cleanup) => cleanup());

function createReadingRecovery(
  batchId = 1,
  overrides: Partial<Omit<LinuxDoReadingRecovery, 'kind' | 'batchId'>> & {
    outcome?: ReadResumeOutcome;
  } = {}
) {
  const { outcome = 'completed', ...rest } = overrides;
  return {
    kind: 'reading' as const,
    batchId,
    isCurrent: () => true,
    cancel: vi.fn(),
    resume: vi.fn(async () => outcome),
    ...rest
  };
}

function pageRecovery(
  id: string,
  overrides: {
    outcome?: ReadResumeOutcome;
    cancel?: ReturnType<typeof vi.fn<() => void>>;
    isCurrent?: () => boolean;
    dismissalGroup?: object;
    explicit?: true;
  } = {}
) {
  const { outcome = 'completed', ...rest } = overrides;
  return {
    queryKey: recoveryQueryKeyFor(id),
    isCurrent: serverStateMocks.recoveryActive,
    resume: vi.fn<() => Promise<ReadResumeOutcome>>(async () => outcome),
    ...rest
  };
}

function createPendingProbe(enqueue = true) {
  const probe = egressMocks.createProbe();
  const settled = Promise.withResolvers<void>();
  probe.settled = settled.promise;
  if (enqueue) egressMocks.start.mockReturnValueOnce(probe);
  return { probe, settle: () => settled.resolve() };
}

function sendWebViewPage(
  controller: ReturnType<typeof createController>['controller'],
  key: number | undefined,
  payload: Record<string, unknown>,
  url = 'https://linux.do'
) {
  return controller.handleLinuxDoMessage(linuxDoWebViewMessage(url, { userAgent: 'agent', ...payload }), key);
}

const autoCheckReasons = (events: ReturnType<typeof captureDiagnosticEvents>) =>
  events.filter((e) => e.operation === 'check' && e.autoCheckReason).map((e) => e.autoCheckReason);

const recoveryScope = (
  identityKey: string,
  identityTrust: LinuxDoRecoveryScope['identityTrust'] = 'confirmed',
  sessionEpoch = 0,
  sourceEnabled = true
): LinuxDoRecoveryScope => ({ identityKey, identityTrust, sessionEpoch, sourceEnabled });
const publicPlan = (operation: 'topic' | 'feed' | 'replies') =>
  resolveForumReadPlan('linuxdo', operation, true, {
    source: 'linuxdo',
    authenticated: false,
    sourceEnabled: true,
    sessionTransitionPending: false,
    identityKey: 'linuxdo:anonymous',
    identityTrust: 'none',
    sessionEpoch: 0
  });

const publicTopicKey = (topicId: string) => forumQueryKeys.topic(publicPlan('topic'), topicId);

type ControllerOptions = Partial<
  Pick<
    Parameters<typeof useVerificationController>[0],
    | 'fetcher'
    | 'getLinuxDoSurfaceGeneration'
    | 'onBeforeLinuxDoSurfaceOpened'
    | 'prepareLinuxDoCookieResponseBarrier'
    | 'reconcileAccountStatus'
    | 'awaitLinuxDoCookieHandoff'
    | 'handoffLinuxDoCookies'
    | 'awaitLinuxDoWebViewUnmount'
    | 'canOpenLinuxDoPanel'
    | 'getRecoveryScope'
    | 'isRecoveryRouteFocused'
  >
>;

function createController(options: ControllerOptions = {}) {
  const panel = {
    visible: ref(false),
    session: ref(0),
    userAgent: ref(''),
    view: ref({ stopLoading: vi.fn(), injectJavaScript: vi.fn() }),
    setMounted: vi.fn(),
    setError: vi.fn(),
    setUserAgent: vi.fn(),
    commitUserAgent: vi.fn((userAgent: string) => {
      panel.userAgent.current = userAgent;
      panel.setUserAgent(userAgent);
    }),
    opened: vi.fn(() => {
      panel.visible.current = true;
    }),
    closed: vi.fn(() => {
      panel.visible.current = false;
    })
  };
  const nativeViewRef: { current: Pick<WebView, 'stopLoading' | 'injectJavaScript'> } = panel.view;
  const callbacks = {
    onLoginWebViewFailure: vi.fn(),
    notify: vi.fn(),
    reconcileAccountStatus: vi.fn(
      options.reconcileAccountStatus || (async () => ({ status: 'same', session: loggedInSession }) as const)
    ),
    onRecoveryStateChanged: vi.fn(),
    updateLinuxDoSession: vi.fn<(event: SiteSessionEvent) => void>()
  };
  const controller = useVerificationController({
    getLinuxDoSurfaceGeneration: () => undefined,
    canOpenLinuxDoPanel: () => true,
    canRecheckPreviousAccount: () => false,
    awaitLinuxDoWebViewUnmount: async () => undefined,
    isRecoveryRouteFocused: () => true,
    onBeforeLinuxDoSurfaceOpened: () => undefined,
    onQueuedLinuxDoLoginCanceled: () => undefined,
    prepareLinuxDoCookieResponseBarrier: async () => undefined,
    awaitLinuxDoCookieHandoff: async () => undefined,
    fetcher: vi.fn<Fetcher>(),
    handoffLinuxDoCookies: options.awaitLinuxDoCookieHandoff ?? (async () => undefined),
    ...options,
    ...callbacks,
    getRecoveryScope: options.getRecoveryScope ?? (() => recoveryScope('linuxdo:test')),
    changeNodeSeekLoginPanel: vi.fn(),
    closeYaohuoLoginPanel: vi.fn(),
    linuxDoWebViewMountTimerRef: ref<ReturnType<typeof setTimeout> | null>(null),
    linuxDoWebViewRef: nativeViewRef as { current: WebView },
    linuxDoWebViewSessionRef: panel.session,
    isLinuxDoSurfaceVisible: () => panel.visible.current,
    onLinuxDoSurfaceClosed: panel.closed,
    onLinuxDoSurfaceOpened: panel.opened,
    setLinuxDoWebViewError: panel.setError,
    setMountLinuxDoWebView: panel.setMounted,
    commitLinuxDoWebViewUserAgent: panel.commitUserAgent,
    setLinuxDoWebViewKey: vi.fn(),
    setLoadingLinuxDoPage: vi.fn(),
    updateNodeSeekSession: vi.fn()
  });
  return { ...callbacks, controller, panel };
}

function pendingInitialization() {
  const initialization = Promise.withResolvers<boolean>();
  vi.mocked(waitForLinuxDoLoginInitialization).mockReturnValueOnce(initialization.promise);
  return initialization;
}

afterEach(() => {
  flushEffectCleanups();
  setDiagnosticWriter(null);
  vi.clearAllMocks();
  egressMocks.start.mockReset();
  vi.mocked(waitForLinuxDoLoginInitialization).mockReset().mockResolvedValue(true);
  serverStateMocks.recoveryActive.mockReset().mockReturnValue(true);
  serverStateMocks.query = null;
  vi.useRealTimers();
});

describe('linux.do visible verification coordinator', () => {
  it('checks the original site from standalone website verification without waiting for a login document', async () => {
    vi.mocked(waitForLinuxDoLoginInitialization).mockRejectedValue(new Error('no shared login document'));
    const { controller, panel, reconcileAccountStatus, notify } = createController({
      reconcileAccountStatus: anonymousReconcile
    });
    await expect(
      controller.showLinuxDoVerification('需要验证', { kind: 'website', isCurrent: () => true })
    ).resolves.toBe(true);
    await controller.checkLinuxDoCookie();
    expect(reconcileAccountStatus).toHaveBeenCalledOnce();
    expect(waitForLinuxDoLoginInitialization).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('linux.do 主站可访问，当前未登录。');
    expect(panel.visible.current).toBe(false);
  });

  it('checks the origin again before opening a queued website verification', async () => {
    vi.useFakeTimers();
    let current = true;
    const { controller, panel } = createController();
    controller.changeLinuxDoPanel(true);
    controller.closeLinuxDoPanel();
    const pending = controller.showLinuxDoVerification('需要验证', {
      kind: 'website',
      isCurrent: () => current
    });
    current = false;
    await vi.advanceTimersByTimeAsync(400);
    await expect(pending).resolves.toBe(false);
    expect(panel.visible.current).toBe(false);
    expect(panel.opened).toHaveBeenCalledTimes(1);
  });

  it.each(casePairs(['challenge-return', 'navigation'], ['check', 'close']))(
    'protects the standalone main document on %s before its first page observation during %s',
    async (entry, action) => {
      const { controller, panel, reconcileAccountStatus } = createController();
      controller.changeLinuxDoPanel(true, true);
      controller.observeLinuxDoForumDocument(panel.session.current, entry);
      if (action === 'close') {
        controller.closeLinuxDoPanel();
        expect(panel.closed).toHaveBeenCalledWith({ reason: 'initialization-incomplete' });
      } else {
        vi.mocked(waitForLinuxDoLoginInitialization).mockRejectedValueOnce(new Error('initialization pending'));
        await controller.checkLinuxDoCookie();
        expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledOnce();
        expect(panel.closed).not.toHaveBeenCalled();
      }
      expect(reconcileAccountStatus).not.toHaveBeenCalled();
    }
  );

  it('does not confirm a replacement login document from an obsolete initialization', async () => {
    const initialization = pendingInitialization();
    const { controller, panel } = createController();
    controller.changeLinuxDoPanel(true);
    const previous = controller.checkLinuxDoCookie();
    controller.resetLinuxDoWebView();
    initialization.resolve(true);
    await previous;
    controller.closeLinuxDoPanel();
    expect(panel.closed).toHaveBeenCalledWith({ reason: 'initialization-incomplete' });
  });

  it('preserves one explicit login open while the previous panel is closing', async () => {
    const events = captureDiagnosticEvents();
    vi.useFakeTimers();
    const { controller, panel, updateLinuxDoSession } = createController();
    expect(controller.changeLinuxDoPanel(true)).toBe(true);
    controller.closeLinuxDoPanel();
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.changeLinuxDoPanel(true)).toBe(true);
    expect(controller.changeLinuxDoPanel(true)).toBe(true);
    expect(panel.visible.current).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(panel.visible.current).toBe(true);
    expect(panel.opened).toHaveBeenCalledTimes(2);
    expect(updateLinuxDoSession).not.toHaveBeenCalled();
    const queued = events.filter(
      (event) => event.area === 'webview' && event.state === 'queued' && event.phase === 'intent'
    );
    expect(queued).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        traceId: queued[0].traceId,
        phase: 'finish',
        outcome: 'success',
        state: 'open',
        isRecovery: false
      })
    );
  });

  function expectNativeCloseFailure({
    controller,
    panel
  }: Pick<ReturnType<typeof createController>, 'controller' | 'panel'>) {
    const nativeFailure = new Error('native stop failed');
    panel.view.current.stopLoading.mockImplementationOnce(() => {
      throw nativeFailure;
    });
    let thrown: unknown;
    try {
      controller.closeLinuxDoPanel();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(nativeFailure);
  }

  it.each(['visible', 'result'] as const)(
    'finishes a %s close and permits another login when the native stop command throws',
    async (surface) => {
      vi.useFakeTimers();
      const { controller, panel } = createController();
      if (surface === 'result') {
        await controller.showLinuxDoVerification(
          '读取验证',
          pageRecovery('native-stop-result', { outcome: 'verification-required' })
        );
        await controller.checkLinuxDoCookie();
        expect(panel.visible.current).toBe(false);
      } else {
        await controller.showLinuxDoVerification();
        await vi.advanceTimersByTimeAsync(100);
      }
      const previousCloses = panel.closed.mock.calls.length;
      const previousOpens = panel.opened.mock.calls.length;
      expectNativeCloseFailure({ controller, panel });
      expect(panel.visible.current).toBe(false);
      expect(panel.setMounted).toHaveBeenLastCalledWith(false);
      expect(panel.closed).toHaveBeenCalledTimes(previousCloses + Number(surface === 'visible'));
      expect(controller.changeLinuxDoPanel(true)).toBe(true);
      if (surface === 'visible') {
        await vi.advanceTimersByTimeAsync(349);
        expect(panel.opened).toHaveBeenCalledTimes(previousOpens);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(panel.opened).toHaveBeenCalledTimes(previousOpens + 1);
      expect(panel.visible.current).toBe(true);
    }
  );

  it('finishes repeated close cleanup and cancels queued reading when the native stop command throws', async () => {
    vi.useFakeTimers();
    const { controller, panel } = createController();
    await controller.showLinuxDoVerification();
    await vi.advanceTimersByTimeAsync(100);
    controller.closeLinuxDoPanel();
    const reading = createReadingRecovery(8123905);
    const queued = controller.showLinuxDoVerification('queued reading', reading);
    panel.setMounted.mockClear();
    panel.setError.mockClear();
    expectNativeCloseFailure({ controller, panel });
    await expect(queued).resolves.toBe(false);
    expect(reading.cancel).toHaveBeenCalledTimes(1);
    expect(reading.resume).not.toHaveBeenCalled();
    expect(panel.closed).toHaveBeenCalledTimes(1);
    expect(panel.setMounted).toHaveBeenCalledWith(false);
    expect(panel.setError).toHaveBeenCalledWith('');
    await vi.advanceTimersByTimeAsync(350);
    expect(panel.opened).toHaveBeenCalledTimes(1);
    expect(controller.changeLinuxDoPanel(true)).toBe(true);
    expect(panel.opened).toHaveBeenCalledTimes(2);
  });

  it.each(['close', 'navigation', 'disabled', 'background', 'unmount'] as const)(
    'discards an explicit login open queued during closing on %s',
    async (exit) => {
      const events = captureDiagnosticEvents();
      vi.useFakeTimers();
      let enabled = true;
      const { controller, panel } = createController({
        canOpenLinuxDoPanel: () => enabled
      });
      controller.changeLinuxDoPanel(true);
      controller.closeLinuxDoPanel();
      expect(controller.changeLinuxDoPanel(true)).toBe(true);
      if (exit === 'close') controller.closeLinuxDoPanel();
      if (exit === 'navigation') controller.closeLinuxDoPanel(true, 'navigation-away');
      if (exit === 'disabled') enabled = false;
      if (exit === 'background') controller.cancelLinuxDoCheckForInactiveApp();
      if (exit === 'unmount') flushEffectCleanups();
      await vi.advanceTimersByTimeAsync(400);
      expect(panel.visible.current).toBe(false);
      expect(panel.opened).toHaveBeenCalledTimes(1);
      const queued = events.find(
        (event) => event.area === 'webview' && event.state === 'queued' && event.phase === 'intent'
      );
      expect(queued).toBeDefined();
      expect(events.filter((event) => event.traceId === queued?.traceId && event.phase === 'finish')).toEqual([
        expect.objectContaining({
          outcome: exit === 'disabled' ? 'blocked' : 'canceled',
          reason: exit === 'disabled' ? 'source_disabled' : 'canceled'
        })
      ]);
    }
  );

  it('cancels queued reading recovery when an explicit login open replaces it', async () => {
    const events = captureDiagnosticEvents();
    vi.useFakeTimers();
    const { controller, panel, updateLinuxDoSession } = createController();
    controller.changeLinuxDoPanel(true);
    controller.closeLinuxDoPanel();
    const reading = createReadingRecovery(1);
    const recovery = controller.showLinuxDoVerification('阅读验证', reading);
    controller.changeLinuxDoPanel(true);
    await expect(recovery).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(450);
    expect(panel.visible.current).toBe(true);
    expect(reading.cancel).toHaveBeenCalledTimes(1);
    expectNoCalls({ resume: reading.resume, updateLinuxDoSession });
    const queued = events.find((event) => event.area === 'webview' && event.state === 'queued' && event.isRecovery);
    expect(queued).toBeDefined();
    expect(events).toContainEqual(
      expect.objectContaining({ traceId: queued?.traceId, phase: 'finish', outcome: 'canceled', reason: 'superseded' })
    );
  });

  it.each(['return-first', 'document-first'] as const)(
    'checks once after an authorized challenge return and settled main document in %s order',
    async (order) => {
      vi.useFakeTimers();
      let reenterScopeRead: (() => void) | undefined;
      const { settle: settleProbe } = createPendingProbe();
      const handoff = Promise.withResolvers<void>();
      const resume = vi.fn(async () => 'verification-required' as const);
      const { controller, panel, reconcileAccountStatus } = createController({
        fetcher: vi.fn<Fetcher>(),
        awaitLinuxDoCookieHandoff: () => handoff.promise,
        getRecoveryScope: () => {
          const reenter = reenterScopeRead;
          reenterScopeRead = undefined;
          reenter?.();
          return recoveryScope('current');
        }
      });
      await controller.showLinuxDoVerification('验证', {
        queryKey: recoveryQueryKeyFor('return'),
        isCurrent: serverStateMocks.recoveryActive,
        resume
      });
      const key = panel.session.current;
      const ready = () =>
        sendWebViewPage(controller, key, {
          documentKey: 'https://linux.do/latest:1',
          status: 'logged-out',
          hasChallengeMarker: false
        });
      if (order === 'return-first') {
        controller.observeLinuxDoForumDocument(key, 'challenge-return');
        controller.beginLinuxDoDocumentNavigation(key);
        controller.setLoadingLinuxDoPageForSession(true, key);
        ready();
      } else {
        ready();
        await vi.advanceTimersByTimeAsync(0);
        expect(resume).not.toHaveBeenCalled();
        controller.observeLinuxDoForumDocument(key, 'challenge-return');
      }
      controller.observeLinuxDoForumDocument(key, 'challenge-return');
      ready();
      await vi.advanceTimersByTimeAsync(0);
      expect(resume).not.toHaveBeenCalled();
      reenterScopeRead = ready;
      settleProbe();
      await vi.advanceTimersByTimeAsync(0);
      expect(resume).not.toHaveBeenCalled();
      expect(reenterScopeRead).toBeUndefined();
      handoff.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(resume).toHaveBeenCalledOnce();
      expect(reconcileAccountStatus).not.toHaveBeenCalled();
      controller.observeLinuxDoForumDocument(key, 'challenge-return');
      ready();
      await vi.advanceTimersByTimeAsync(5000);
      expect(resume).toHaveBeenCalledOnce();
    }
  );

  async function returnFromChallenge() {
    const { controller, panel, reconcileAccountStatus } = createController({
      fetcher: vi.fn<Fetcher>()
    });
    await controller.showLinuxDoVerification();
    const key = panel.session.current;
    controller.observeLinuxDoForumDocument(key, 'challenge-return');
    return { controller, key, reconcileAccountStatus };
  }

  it.each(['unknown', 'logged-in'] as const)(
    'preserves the returned document across Android history loading callbacks while initially %s',
    async (initialStatus) => {
      vi.useFakeTimers();
      const { probe, settle: settleProbe } = createPendingProbe();
      const { controller, key, reconcileAccountStatus } = await returnFromChallenge();
      const ready = (status: string) =>
        sendWebViewPage(controller, key, {
          documentKey: 'https://linux.do/latest:1',
          status,
          hasChallengeMarker: false
        });
      ready(initialStatus);
      controller.beginLinuxDoDocumentNavigation(key - 1);
      controller.setLoadingLinuxDoPageForSession(true, key);
      controller.setLoadingLinuxDoPageForSession(false, key);
      expect(probe.cancel).not.toHaveBeenCalled();
      ready('logged-in');
      await vi.advanceTimersByTimeAsync(0);
      expect(reconcileAccountStatus).not.toHaveBeenCalled();
      settleProbe();
      await vi.advanceTimersByTimeAsync(0);
      expect(reconcileAccountStatus).toHaveBeenCalledOnce();
    }
  );

  it.each(['unknown', 'challenge', 'missing-marker'] as const)(
    'does not automatically check an authorized document with %s evidence',
    async (evidence) => {
      vi.useFakeTimers();
      const { controller, key, reconcileAccountStatus } = await returnFromChallenge();
      const ready = (trusted: boolean) =>
        sendWebViewPage(controller, key, {
          documentKey: 'https://linux.do/latest:1',
          status: !trusted && evidence === 'unknown' ? 'unknown' : 'logged-in',
          hasChallengeMarker:
            !trusted && evidence === 'missing-marker' ? undefined : !trusted && evidence === 'challenge'
        });
      ready(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(reconcileAccountStatus).not.toHaveBeenCalled();
      ready(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(reconcileAccountStatus).toHaveBeenCalledOnce();
    }
  );

  it.each([
    'close',
    'refresh',
    'background',
    'error',
    'navigation',
    'unknown-navigation',
    'document',
    'unknown-document',
    'manual',
    'identity',
    'expired'
  ] as const)('revokes pending automatic detection on %s without a late or duplicate resume', async (exit) => {
    vi.useFakeTimers();
    const { settle: settleProbe } = createPendingProbe();
    let scope = recoveryScope('current');
    let expired = false;
    const reading = createReadingRecovery(1, { outcome: 'verification-required', isExpired: () => expired });
    const { controller, panel } = createController({
      fetcher: vi.fn<Fetcher>(),
      getRecoveryScope: () => scope
    });
    await controller.showLinuxDoVerification('验证', reading);
    const key = panel.session.current;
    controller.observeLinuxDoForumDocument(key, 'challenge-return');
    const ready = (documentKey: string, status: string) =>
      sendWebViewPage(controller, key, { documentKey, status, hasChallengeMarker: false });
    ready('https://linux.do/latest:1', exit.startsWith('unknown-') ? 'unknown' : 'logged-in');
    if (exit === 'close') controller.closeLinuxDoPanel();
    if (exit === 'refresh') controller.resetLinuxDoWebView();
    if (exit === 'background') controller.cancelLinuxDoCheckForInactiveApp();
    if (exit === 'error') controller.setLinuxDoWebViewErrorForSession('页面错误', key);
    if (exit === 'navigation' || exit === 'unknown-navigation') controller.beginLinuxDoDocumentNavigation(key);
    if (exit === 'document' || exit === 'unknown-document') ready('https://linux.do/latest:2', 'logged-in');
    if (exit === 'manual') await controller.checkLinuxDoCookie();
    if (exit === 'identity') scope = recoveryScope('changed');
    if (exit === 'expired') expired = true;
    settleProbe();
    await vi.advanceTimersByTimeAsync(0);
    controller.observeLinuxDoForumDocument(key, 'challenge-return');
    await vi.advanceTimersByTimeAsync(0);
    expect(reading.resume).toHaveBeenCalledTimes(exit === 'manual' ? 1 : 0);
  });

  it('does not refresh page evidence or user agent from a stopped document after navigation begins', async () => {
    const events = captureDiagnosticEvents();
    const { controller, panel } = createController({
      fetcher: vi.fn<Fetcher>()
    });
    await controller.showLinuxDoVerification();
    const send = (status: string, userAgent: string, documentKey = 'https://linux.do/latest:1') =>
      sendWebViewPage(
        controller,
        panel.session.current,
        { documentKey, status, userAgent, hasChallengeMarker: true },
        'https://linux.do/latest'
      );
    send('logged-out', 'current-agent');
    expect(panel.commitUserAgent).toHaveBeenCalledTimes(1);
    const probe = egressMocks.start.mock.results[0].value;
    probe.cancel.mockImplementationOnce(() => send('logged-in', 'reentrant-agent', 'https://linux.do/latest:2'));
    controller.beginLinuxDoDocumentNavigation(panel.session.current);
    expect(egressMocks.start).toHaveBeenCalledTimes(2);
    expect(probe.cancel).toHaveBeenCalledTimes(2);
    const replacement = egressMocks.start.mock.results[1].value;
    expect(replacement.cancel).not.toHaveBeenCalled();
    const parseCount = events.filter((event) => event.phase === 'parse').length;
    send('logged-in', 'late-agent');
    expect(events.filter((event) => event.phase === 'parse')).toHaveLength(parseCount);
    expect(panel.commitUserAgent).toHaveBeenCalledTimes(2);
    await controller.checkLinuxDoCookie();
    const checkpoint = events.find((event) => event.egressCheckpoint === 'check');
    expect(checkpoint?.pageStatus).toBeUndefined();
    expect(checkpoint?.hasChallengeMarker).toBeUndefined();
    expect(checkpoint?.pageObservationAgeMs).toBeUndefined();
    expect(replacement.snapshot).not.toHaveBeenCalled();
  });

  it.each(['completed', 'verification-required', 'failed', 'stale'] as const)(
    'links a reading batch to its verification attempt and %s result without an identity probe',
    async (outcome) => {
      const events = captureDiagnosticEvents();
      const { controller, panel, reconcileAccountStatus } = createController({
        getLinuxDoSurfaceGeneration: () => 23
      });
      const recovery = createReadingRecovery(31, { outcome });
      await controller.showLinuxDoVerification('阅读需要验证', recovery);
      await controller.showLinuxDoVerification('重复通知', recovery);
      await controller.checkLinuxDoCookie();
      expect(recovery.resume).toHaveBeenCalledOnce();
      expect(reconcileAccountStatus).not.toHaveBeenCalled();
      const records = events.filter((event) => event.batchId === 31);
      expect(records.map((event) => event.readingRecoveryState)).toEqual([
        'paused',
        'resuming',
        outcome === 'verification-required' ? 'blocked' : outcome
      ]);
      expect(new Set(records.map((event) => event.traceId)).size).toBe(1);
      expect(panel.closed).toHaveBeenCalledWith({
        reason: 'authoritative-recovery',
        parentTraceId: records[0].traceId
      });
      expect(events.find((event) => event.egressCheckpoint === 'check')).toMatchObject({
        traceId: records[0].traceId,
        surfaceGeneration: 23,
        egressProbeState: 'not-started'
      });
    }
  );

  it.each(['not-started', 'pending', 'completed'] as const)(
    'records the %s egress evidence available when checking without waiting for a new sample',
    async (state) => {
      vi.useFakeTimers();
      vi.setSystemTime(5000);
      const events = captureDiagnosticEvents();
      const { controller, panel, reconcileAccountStatus } = createController({
        fetcher: vi.fn<Fetcher>()
      });
      await controller.showLinuxDoVerification();
      if (state !== 'not-started') {
        controller.handleLinuxDoMessage(
          linuxDoWebViewMessage('https://linux.do/latest', {
            userAgent: 'agent',
            documentKey: 'https://linux.do/latest:1',
            status: 'logged-out',
            hasChallengeMarker: true,
            body: 'PRIVATE_PAGE_TEXT',
            ip: '192.0.2.70'
          }),
          panel.session.current
        );
        egressMocks.start.mock.results[0].value.snapshot.mockReturnValue({
          traceId: 'trace-997',
          startedAt: 1000,
          completedAt: state === 'completed' ? 2000 : undefined,
          fields:
            state === 'completed'
              ? { nativeProbeResult: 'success', webViewProbeResult: 'success', isSameEgress: false }
              : {}
        });
      }
      await controller.checkLinuxDoCookie();
      expect(reconcileAccountStatus).toHaveBeenCalledOnce();
      const checkpoint = events.find((event) => event.egressCheckpoint === 'check');
      expect(checkpoint).toMatchObject({ egressProbeState: state });
      if (state === 'not-started') expect(checkpoint?.egressProbeTraceId).toBeUndefined();
      else
        expect(checkpoint).toMatchObject({
          egressProbeTraceId: 'trace-997',
          egressProbeAgeMs: 4000,
          pageStatus: 'logged-out',
          hasChallengeMarker: true,
          pageObservationAgeMs: 0
        });
      expect(checkpoint?.isSameEgress).toBe(state === 'completed' ? false : undefined);
      expect(JSON.stringify(events)).not.toMatch(/PRIVATE_PAGE_TEXT|192\.0\.2\.70|https:\/\/linux\.do/);
    }
  );

  it.each(['https://linux.do', 'https://linux.do/', 'https://linux.do/latest'])(
    'starts one egress comparison per trusted document using the Android bridge URL %s',
    async (nativeUrl) => {
      const fetcher = vi.fn<Fetcher>();
      const { controller, panel, reconcileAccountStatus } = createController({
        fetcher
      });
      await controller.showLinuxDoVerification();
      const send = (documentKey: string, url = nativeUrl) =>
        sendWebViewPage(controller, panel.session.current, { documentKey }, url);
      send('https://linux.do/latest:1', 'https://sub.linux.do/latest');
      send('https://other.invalid/latest:1');
      expect(egressMocks.start).not.toHaveBeenCalled();
      send('https://linux.do/latest:1');
      send('https://linux.do/latest:1');
      expect(egressMocks.start).toHaveBeenCalledOnce();
      const options = egressMocks.start.mock.calls[0][0] as {
        fetcher: Fetcher;
        documentKey: string;
        injectJavaScript: (script: string) => void;
        parentTraceId: string;
      };
      expect(options).toMatchObject({
        fetcher,
        userAgent: 'agent',
        documentKey: 'https://linux.do/latest:1',
        parentTraceId: expect.any(String)
      });
      options.injectJavaScript('probe-script');
      expect(panel.view.current.injectJavaScript).toHaveBeenCalledWith('probe-script');
      expect(reconcileAccountStatus).not.toHaveBeenCalled();
      controller.beginLinuxDoDocumentNavigation(panel.session.current);
      expect(egressMocks.start.mock.results[0].value.cancel).toHaveBeenCalledOnce();
      send('https://linux.do/latest:1');
      expect(egressMocks.start).toHaveBeenCalledOnce();
      send('https://linux.do/latest:2');
      expect(egressMocks.start).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    ['document userinfo', 'https://linux.do', 'https://user@linux.do/latest:1'],
    ['explicit document port', 'https://linux.do', 'https://linux.do:443/latest:1'],
    ['foreign document host', 'https://linux.do', 'https://linux.do.evil.invalid/latest:1'],
    ['non-numeric document clock', 'https://linux.do', 'https://linux.do/latest:NaN'],
    ['overflowing document clock', 'https://linux.do', `https://linux.do/latest:${'9'.repeat(309)}`],
    ['mismatched document path', 'https://linux.do/latest', 'https://linux.do/challenge:1'],
    ['navigation userinfo', 'https://user@linux.do/latest', 'https://linux.do/latest:1'],
    ['explicit navigation port', 'https://linux.do:443/latest', 'https://linux.do/latest:1']
  ])('rejects verification evidence with %s', async (_reason, url, documentKey) => {
    const { controller, panel } = createController({ fetcher: vi.fn<Fetcher>() });
    await controller.showLinuxDoVerification();
    sendWebViewPage(controller, panel.session.current, { documentKey }, url);
    expect(egressMocks.start).not.toHaveBeenCalled();
  });

  it.each(['check', 'close', 'refresh', 'background', 'renderer-error', 'unmount'] as const)(
    'cancels egress diagnostics on %s without waiting for the probe or accepting late results',
    async (exit) => {
      const events = captureDiagnosticEvents();
      let active = true;
      const { controller, panel, reconcileAccountStatus } = createController({
        fetcher: vi.fn<Fetcher>(),
        canOpenLinuxDoPanel: () => active
      });
      await controller.showLinuxDoVerification();
      const key = panel.session.current;
      const send = (type: string) =>
        controller.handleLinuxDoMessage(
          linuxDoWebViewMessage('https://linux.do/latest', {
            type,
            userAgent: 'agent',
            documentKey: 'https://linux.do/latest:1'
          }),
          key
        );
      send('linuxdo-webview');
      expect(egressMocks.start).toHaveBeenCalledOnce();
      const probe = egressMocks.start.mock.results[0].value;
      send('linuxdo-egress-probe');
      expect(probe.receive).toHaveBeenCalledOnce();
      if (exit === 'check') await controller.checkLinuxDoCookie();
      if (exit === 'close') controller.closeLinuxDoPanel();
      if (exit === 'refresh') controller.resetLinuxDoWebView();
      if (exit === 'renderer-error') controller.setLinuxDoWebViewErrorForSession('页面已停止', key);
      if (exit === 'background') {
        active = false;
        controller.cancelLinuxDoCheckForInactiveApp();
      }
      if (exit === 'unmount') flushEffectCleanups();
      expect(probe.cancel).toHaveBeenCalledOnce();
      const reason = exit === 'renderer-error' ? 'webview-error' : exit;
      expect(probe.cancel).toHaveBeenCalledWith(reason);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            egressCheckpoint: reason,
            egressProbeState: 'pending',
            egressProbeTraceId: 'trace-997'
          })
        ])
      );
      send('linuxdo-egress-probe');
      expect(probe.receive).toHaveBeenCalledOnce();
      expect(reconcileAccountStatus).toHaveBeenCalledTimes(exit === 'check' ? 1 : 0);
      if (exit === 'background') {
        send('linuxdo-webview');
        expect(egressMocks.start).toHaveBeenCalledOnce();
        active = true;
        send('linuxdo-webview');
        send('linuxdo-webview');
        expect(egressMocks.start).toHaveBeenCalledTimes(2);
      }
    }
  );

  it('settles a cancelled local read without resuming it or changing account identity', async () => {
    const { controller, onRecoveryStateChanged, reconcileAccountStatus } = createController();
    const cancel = vi.fn();
    const resume = vi.fn(async () => 'completed' as const);
    await controller.showLinuxDoVerification('读取标签需要验证', {
      queryKey: ['create-topic', 'tags'],
      isCurrent: () => true,
      cancel,
      resume
    });
    expect(onRecoveryStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ dedicated: true, phase: 'web' }));
    controller.closeLinuxDoPanel();
    expect(cancel).toHaveBeenCalledTimes(1);
    expectNoCalls({ resume, reconcileAccountStatus });
  });

  it.each(['close', 'replace', 'background', 'unmount'] as const)(
    'aborts the active page recovery on %s before a late response can commit',
    async (exit) => {
      const { controller } = createController();
      const entered = Promise.withResolvers<AbortSignal | undefined>();
      const pending = Promise.withResolvers<void>();
      const commit = vi.fn();
      await controller.showLinuxDoVerification('页面验证', {
        queryKey: recoveryQueryKeyFor('pending'),
        isCurrent: serverStateMocks.recoveryActive,
        resume: async (signal) => {
          entered.resolve(signal);
          await pending.promise;
          if (signal?.aborted) return 'stale';
          commit();
          return 'completed';
        }
      });
      const check = controller.checkLinuxDoCookie();
      const signal = await entered.promise;
      if (exit === 'close') controller.closeLinuxDoPanel();
      if (exit === 'replace') controller.showNodeSeekVerification();
      if (exit === 'background') controller.cancelLinuxDoCheckForInactiveApp();
      if (exit === 'unmount') flushEffectCleanups();
      pending.resolve();
      await check;
      expect(signal?.aborted).toBe(true);
      expect(commit).not.toHaveBeenCalled();
    }
  );

  it('keeps a dismissed error from reopening automatically and allows a new explicit recovery', async () => {
    vi.useFakeTimers();
    serverStateMocks.query = { isActive: () => true, state: { errorUpdateCount: 1 } };
    const { controller } = createController();
    const recovery = pageRecovery('explicit-retry', { cancel: vi.fn() });
    expect(await controller.showLinuxDoVerification('页面验证', { ...recovery, explicit: true })).toBe(true);
    controller.closeLinuxDoPanel();
    expect(recovery.cancel).toHaveBeenCalledOnce();
    expect(appQueryClient.cancelQueries).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(350);
    expect(await controller.showLinuxDoVerification('页面验证', recovery)).toBe(false);
    expect(await controller.showLinuxDoVerification('再次验证', { ...recovery, explicit: true })).toBe(true);
    await controller.checkLinuxDoCookie();
    expect(recovery.resume).toHaveBeenCalledOnce();
  });

  it('switches inline reading routes without dismissing the old group or announcing the new one twice', async () => {
    const { controller, notify } = createController();
    const recovery = (origin: string, dismissalGroup: object) =>
      pageRecovery(origin, { dismissalGroup, isCurrent: () => true });
    const group = {};
    await controller.showLinuxDoVerification('Feed 验证', recovery('feed', group), 'feed');
    await controller.showLinuxDoVerification('Search 验证', recovery('search', {}), 'search');
    expect(notify.mock.calls.filter(([message]) => message === 'Search 验证')).toHaveLength(1);
    expect(await controller.showLinuxDoVerification('Feed 验证', recovery('feed', group), 'feed')).toBe(true);
  });

  it('acquires one account barrier when manual login takes over a dedicated read document', async () => {
    const { controller, panel } = createController();
    await controller.showLinuxDoVerification(
      '读取验证',
      pageRecovery('login-takeover', { isCurrent: () => true }),
      'feed'
    );
    controller.changeLinuxDoPanel(true);
    controller.changeLinuxDoPanel(true);
    expect(panel.opened.mock.calls).toEqual([[{ accountBarrier: false }], [{ accountBarrier: true }]]);
  });

  it('attaches reading to an existing verification without resetting its WebView', async () => {
    const { controller, panel, reconcileAccountStatus } = createController();
    const resumePage = vi.fn(async () => 'completed' as const);
    await controller.showLinuxDoVerification('页面验证', {
      queryKey: ['page'],
      isCurrent: serverStateMocks.recoveryActive,
      resume: resumePage
    });
    const generation = panel.session.current;
    const recovery = createReadingRecovery(1);
    await controller.showLinuxDoVerification('阅读验证', recovery);
    await controller.showLinuxDoVerification('阅读验证', recovery);
    expect(panel.session.current).toBe(generation);
    await controller.checkLinuxDoCookie();
    expectCalledOnce({ resumePage, resume: recovery.resume });
    expect(reconcileAccountStatus).not.toHaveBeenCalled();
  });

  it('uses reading ownership without an active query and cancels it when dismissed', async () => {
    serverStateMocks.recoveryActive.mockReturnValue(false);
    const { controller } = createController();
    const recovery = createReadingRecovery(1);
    expect(await controller.showLinuxDoVerification('阅读验证', recovery)).toBe(true);
    controller.closeLinuxDoPanel();
    expect(recovery.cancel).toHaveBeenCalledTimes(1);
    await controller.checkLinuxDoCookie();
    expect(recovery.resume).not.toHaveBeenCalled();
  });

  it('waits for native cookie writes to settle before mounting the login page', async () => {
    vi.useFakeTimers();
    const barrier = Promise.withResolvers<void>();
    const { controller, panel } = createController({
      prepareLinuxDoCookieResponseBarrier: () => barrier.promise
    });
    await controller.showLinuxDoVerification();
    await vi.advanceTimersByTimeAsync(100);
    expect(panel.setMounted).not.toHaveBeenCalledWith(true);
    barrier.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(panel.setMounted).toHaveBeenCalledWith(true);
  });

  it('keeps a failed cookie handoff unmounted and allows refresh to retry', async () => {
    vi.useFakeTimers();
    const prepare = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(undefined);
    const { controller, panel } = createController({
      prepareLinuxDoCookieResponseBarrier: prepare
    });
    await controller.showLinuxDoVerification();
    await vi.advanceTimersByTimeAsync(100);
    expect(panel.setMounted).not.toHaveBeenCalledWith(true);
    expect(panel.setError).toHaveBeenCalledWith(expect.stringContaining('重试'));
    controller.resetLinuxDoWebView();
    await vi.advanceTimersByTimeAsync(100);
    expect(panel.setMounted).toHaveBeenCalledWith(true);
  });
  it('opens the surface without probing identity or accepting page cookies', async () => {
    const { controller, panel, reconcileAccountStatus } = createController();

    await expect(controller.showLinuxDoVerification()).resolves.toBe(true);
    controller.handleLinuxDoMessage(
      linuxDoWebViewMessage('https://linux.do/latest', {
        cookie: 'PAGE_COOKIE_MUST_BE_IGNORED',
        userAgent: '  trusted-agent  '
      })
    );

    expect(panel.visible.current).toBe(true);
    expect(panel.opened).toHaveBeenCalledTimes(1);
    expect(panel.opened).toHaveBeenCalledWith({ accountBarrier: true });
    expect(panel.commitUserAgent).toHaveBeenCalledWith('trusted-agent');
    expect(reconcileAccountStatus).not.toHaveBeenCalled();
  });

  it('ignores WebView messages from third-party frames', async () => {
    const { controller, panel } = createController();
    await controller.showLinuxDoVerification();

    controller.handleLinuxDoMessage(linuxDoWebViewMessage('https://evil.example/frame', { userAgent: 'forged-agent' }));

    expect(panel.userAgent.current).toBe('');
    expect(panel.setUserAgent).not.toHaveBeenCalled();
  });

  it('uses the canonical Account verifier as the only manual identity proof and authoritatively closes', async () => {
    const { controller, panel, notify, reconcileAccountStatus, updateLinuxDoSession } = createController();
    await controller.showLinuxDoVerification();

    await controller.checkLinuxDoCookie();

    expect(reconcileAccountStatus).toHaveBeenCalledOnce();
    expect(reconcileAccountStatus).toHaveBeenCalledWith('linuxdo');
    expect(updateLinuxDoSession).toHaveBeenCalledTimes(1);
    expect(updateLinuxDoSession).toHaveBeenCalledWith(expect.objectContaining({ type: 'verification-started' }));
    expect(notify).toHaveBeenCalledWith('linux.do 登录身份已确认。');
    expect(panel.visible.current).toBe(false);
  });

  it('keeps the open document and its manual check when another action requests verification', async () => {
    const initialization = pendingInitialization();
    const { controller, panel, reconcileAccountStatus, updateLinuxDoSession } = createController();
    await controller.showLinuxDoVerification();
    const originalDocument = panel.session.current;
    await controller.showLinuxDoVerification('另一项操作也需要验证');
    const repeatedDocument = panel.session.current;
    const check = controller.checkLinuxDoCookie();
    await controller.showLinuxDoVerification('检测期间收到迟到的验证提示');
    initialization.resolve(true);
    await check;

    expect(repeatedDocument).toBe(originalDocument);
    expectCalledOnce({ updateLinuxDoSession, reconcileAccountStatus });
    expect(panel.visible.current).toBe(false);
  });

  it.each(['manual', 'recovery', 'challenge-return'] as const)(
    'keeps the %s login document alive until initialization, removal, and cookie handoff finish in order',
    async (entry) => {
      vi.useFakeTimers();
      const initialization = Promise.withResolvers<boolean>();
      const unmount = Promise.withResolvers<void>();
      const handoff = Promise.withResolvers<void>();
      vi.mocked(waitForLinuxDoLoginInitialization).mockReturnValueOnce(initialization.promise);
      const awaitUnmount = vi.fn(() => unmount.promise);
      const awaitHandoff = vi.fn(() => handoff.promise);
      const reading = createReadingRecovery(91);
      const { controller, panel, reconcileAccountStatus, onRecoveryStateChanged } = createController({
        awaitLinuxDoWebViewUnmount: awaitUnmount,
        awaitLinuxDoCookieHandoff: awaitHandoff
      });
      await controller.showLinuxDoVerification('验证', entry === 'manual' ? undefined : reading);
      await vi.advanceTimersByTimeAsync(100);
      const documentSession = panel.session.current;
      panel.view.current.stopLoading.mockClear();
      panel.setMounted.mockClear();

      let check: Promise<void> | undefined;
      if (entry === 'challenge-return') {
        controller.observeLinuxDoForumDocument(documentSession, 'challenge-return');
        sendWebViewPage(
          controller,
          documentSession,
          { documentKey: 'https://linux.do/latest:91', status: 'logged-in', hasChallengeMarker: false },
          'https://linux.do/latest'
        );
      } else check = controller.checkLinuxDoCookie();
      await vi.advanceTimersByTimeAsync(0);

      expect(panel.view.current.stopLoading).not.toHaveBeenCalled();
      expect(panel.setMounted).not.toHaveBeenCalledWith(false);
      expect(panel.session.current).toBe(documentSession);
      expectNoCalls({ reconcileAccountStatus, resume: reading.resume, awaitUnmount, awaitHandoff });
      if (entry !== 'manual')
        expect(onRecoveryStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'web' }));
      expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledOnce();
      await controller.checkLinuxDoCookie();
      expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledOnce();

      initialization.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(panel.view.current.stopLoading).toHaveBeenCalledOnce();
      expect(panel.setMounted).toHaveBeenCalledWith(false);
      expect(awaitUnmount).toHaveBeenCalledOnce();
      expect(awaitHandoff).not.toHaveBeenCalled();
      unmount.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(awaitHandoff).toHaveBeenCalledOnce();
      expectNoCalls({ reconcileAccountStatus, resume: reading.resume });
      handoff.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await check;
      expect(reconcileAccountStatus).toHaveBeenCalledTimes(entry === 'manual' ? 1 : 0);
      expect(reading.resume).toHaveBeenCalledTimes(entry === 'manual' ? 0 : 1);
      expect(reading.cancel).not.toHaveBeenCalled();
    }
  );

  it.each(['manual', 'recovery'] as const)(
    'keeps the %s document and pending recovery available after initialization fails, then retries',
    async (entry) => {
      vi.useFakeTimers();
      vi.mocked(waitForLinuxDoLoginInitialization).mockRejectedValueOnce(new Error('initialization pending'));
      const reading = createReadingRecovery(92);
      const handoff = vi.fn(async () => undefined);
      const { controller, panel, reconcileAccountStatus, onRecoveryStateChanged } = createController({
        awaitLinuxDoCookieHandoff: handoff
      });
      await controller.showLinuxDoVerification('验证', entry === 'manual' ? undefined : reading);
      await vi.advanceTimersByTimeAsync(100);
      panel.view.current.stopLoading.mockClear();
      panel.setMounted.mockClear();

      await controller.checkLinuxDoCookie();

      expect(panel.view.current.stopLoading).not.toHaveBeenCalled();
      expect(panel.setMounted).not.toHaveBeenCalledWith(false);
      expectNoCalls({ reconcileAccountStatus, handoff, resume: reading.resume, cancel: reading.cancel });
      expect(panel.visible.current).toBe(true);
      expect(panel.setError).toHaveBeenCalledWith(expect.stringContaining('initialization pending'));
      if (entry === 'recovery')
        expect(onRecoveryStateChanged).toHaveBeenLastCalledWith(
          expect.objectContaining({ phase: 'web', results: [{ kind: 'reading', outcome: 'pending' }] })
        );

      await controller.checkLinuxDoCookie();
      expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledTimes(2);
      expect(reconcileAccountStatus).toHaveBeenCalledTimes(entry === 'manual' ? 1 : 0);
      expect(reading.resume).toHaveBeenCalledTimes(entry === 'manual' ? 0 : 1);
      expect(reading.cancel).not.toHaveBeenCalled();
    }
  );

  describe.each(['manual', 'recovery'] as const)('%s initialization cancellation', (entry) => {
    it.each(['close', 'refresh', 'background', 'disabled', 'unmount', 'navigation'] as const)(
      'does not hand off a late initialization result after %s',
      async (exit) => {
        vi.useFakeTimers();
        const initialization = pendingInitialization();
        let enabled = true;
        const reading = createReadingRecovery(93);
        const handoff = vi.fn(async () => undefined);
        const { controller, panel, reconcileAccountStatus } = createController({
          awaitLinuxDoCookieHandoff: handoff,
          canOpenLinuxDoPanel: () => enabled
        });
        await controller.showLinuxDoVerification('验证', entry === 'manual' ? undefined : reading);
        await vi.advanceTimersByTimeAsync(100);
        const check = controller.checkLinuxDoCookie();
        expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledOnce();

        if (exit === 'close') controller.closeLinuxDoPanel();
        if (exit === 'refresh') controller.resetLinuxDoWebView();
        if (exit === 'background') controller.cancelLinuxDoCheckForInactiveApp();
        if (exit === 'disabled') enabled = false;
        if (exit === 'unmount') flushEffectCleanups();
        if (exit === 'navigation') controller.beginLinuxDoDocumentNavigation(panel.session.current);
        const stopCount = panel.view.current.stopLoading.mock.calls.length;
        initialization.resolve(true);
        await check;

        expect(panel.view.current.stopLoading).toHaveBeenCalledTimes(stopCount);
        expectNoCalls({ handoff, reconcileAccountStatus, resume: reading.resume });
      }
    );
  });

  it('waits for page removal and cookie handoff before starting the manual identity request', async () => {
    const unmount = Promise.withResolvers<void>();
    const handoff = Promise.withResolvers<void>();
    const awaitUnmount = vi.fn(() => unmount.promise);
    const { controller, panel, reconcileAccountStatus } = createController({
      awaitLinuxDoWebViewUnmount: awaitUnmount,
      awaitLinuxDoCookieHandoff: () => handoff.promise
    });
    await controller.showLinuxDoVerification();
    const check = controller.checkLinuxDoCookie();
    await vi.waitFor(() => expect(awaitUnmount).toHaveBeenCalledOnce());
    expect(panel.setMounted).toHaveBeenLastCalledWith(false);
    expect(reconcileAccountStatus).not.toHaveBeenCalled();
    unmount.resolve();
    await Promise.resolve();
    expect(reconcileAccountStatus).not.toHaveBeenCalled();
    handoff.resolve();
    await check;
    expect(reconcileAccountStatus).toHaveBeenCalledOnce();
  });

  it.each(['close', 'refresh', 'background', 'disabled', 'unmount'] as const)(
    'does not start an obsolete manual handoff after %s interrupts page removal',
    async (exit) => {
      const unmount = Promise.withResolvers<void>();
      let enabled = true;
      const awaitUnmount = vi.fn(() => unmount.promise);
      const handoff = vi.fn(async () => undefined);
      const { controller, reconcileAccountStatus } = createController({
        awaitLinuxDoWebViewUnmount: awaitUnmount,
        awaitLinuxDoCookieHandoff: handoff,
        canOpenLinuxDoPanel: () => enabled
      });
      await controller.showLinuxDoVerification();
      const check = controller.checkLinuxDoCookie();
      await vi.waitFor(() => expect(awaitUnmount).toHaveBeenCalledOnce());
      if (exit === 'close') controller.closeLinuxDoPanel();
      if (exit === 'refresh') controller.resetLinuxDoWebView();
      if (exit === 'background') controller.cancelLinuxDoCheckForInactiveApp();
      if (exit === 'disabled') enabled = false;
      if (exit === 'unmount') flushEffectCleanups();
      unmount.resolve();
      await check;
      expectNoCalls({ handoff, reconcileAccountStatus });
    }
  );

  it('keeps the panel available to retry a failed handoff without probing identity', async () => {
    const handoff = vi.fn().mockRejectedValueOnce(new Error('disk unavailable')).mockResolvedValue(undefined);
    const { controller, panel, reconcileAccountStatus } = createController({
      awaitLinuxDoCookieHandoff: handoff
    });
    await controller.showLinuxDoVerification();
    await controller.checkLinuxDoCookie();
    expect(reconcileAccountStatus).not.toHaveBeenCalled();
    expect(panel.visible.current).toBe(true);
    expect(panel.setError).toHaveBeenCalledWith(expect.stringContaining('disk unavailable'));
    await controller.checkLinuxDoCookie();
    expect(reconcileAccountStatus).toHaveBeenCalledOnce();
    expect(panel.visible.current).toBe(false);
  });

  it.each([
    [
      'reports confirmed anonymous without clearing cookies or synthesizing login expiry',
      anonymousReconcile,
      'linux.do 当前为未登录状态，请刷新页面登录后再检测。'
    ],
    [
      'keeps unknown identity read-only and leaves the panel open for retry',
      async () => unknownIdentity('network unavailable'),
      'linux.do 登录状态暂时无法确认：network unavailable'
    ]
  ] as const)('%s', async (_, reconcileAccountStatus, message) => {
    const { controller, panel, updateLinuxDoSession } = createController({
      reconcileAccountStatus
    });
    await controller.showLinuxDoVerification();
    await controller.checkLinuxDoCookie();
    expect(panel.setError).toHaveBeenCalledWith(message);
    expect(updateLinuxDoSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: expect.stringMatching(/^(?:cleared|login-expired)$/) })
    );
    expect(panel.visible.current).toBe(true);
  });

  it('keeps an exact CF read recovery outside the account identity lifecycle', async () => {
    const recovery = pageRecovery('level');
    const { controller, panel, reconcileAccountStatus, updateLinuxDoSession } = createController();
    await controller.showLinuxDoVerification('需要验证', recovery);

    expect(panel.opened).toHaveBeenCalledWith({ accountBarrier: false });
    await controller.checkLinuxDoCookie();

    expect(reconcileAccountStatus).not.toHaveBeenCalled();
    expect(recovery.resume).toHaveBeenCalledTimes(1);
    expect(panel.closed.mock.invocationCallOrder[0]).toBeLessThan(recovery.resume.mock.invocationCallOrder[0]);
    expect(updateLinuxDoSession).not.toHaveBeenCalled();
    expect(panel.closed).toHaveBeenCalledWith({
      reason: 'authoritative-recovery',
      parentTraceId: expect.stringMatching(/^trace-\d+$/)
    });
    expect(panel.visible.current).toBe(false);
  });

  it('never resumes a recovery merely because a WebView document posted a message', async () => {
    const recovery = pageRecovery('topic');
    const { controller, reconcileAccountStatus } = createController();
    await controller.showLinuxDoVerification('需要验证', recovery);

    controller.handleLinuxDoMessage(
      linuxDoWebViewMessage('https://linux.do/latest', { status: 'logged-in', cookie: 'PAGE_COOKIE_MUST_BE_IGNORED' })
    );
    await Promise.resolve();

    expectNoCalls({ reconcileAccountStatus, resume: recovery.resume });
  });

  it('keeps a recovery open for another explicit check when verification is still required', async () => {
    vi.useFakeTimers();
    const recovery = pageRecovery('feed', { outcome: 'verification-required' });
    const { controller, panel, updateLinuxDoSession, onRecoveryStateChanged } = createController();
    await controller.showLinuxDoVerification('需要验证', recovery);

    await controller.checkLinuxDoCookie();
    expect(panel.visible.current).toBe(false);
    await vi.advanceTimersByTimeAsync(350);
    expect(panel.visible.current).toBe(false);
    expect(onRecoveryStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'result' }));
    await controller.checkLinuxDoCookie();
    expect(recovery.resume).toHaveBeenCalledTimes(1);
    controller.retryLinuxDoRecovery();
    expect(panel.visible.current).toBe(true);
    await controller.checkLinuxDoCookie();
    expect(panel.visible.current).toBe(false);
    await vi.advanceTimersByTimeAsync(350);

    expect(recovery.resume).toHaveBeenCalledTimes(2);
    expect(updateLinuxDoSession).not.toHaveBeenCalled();
    expect(panel.visible.current).toBe(false);
  });

  it('reports a CF recovery exception without mutating account state', async () => {
    const resume = vi.fn(async () => {
      throw new Error('resume exploded');
    });
    const { controller, panel, onRecoveryStateChanged, updateLinuxDoSession } = createController();
    await controller.showLinuxDoVerification('需要验证', {
      queryKey: recoveryQueryKeyFor('throwing'),
      isCurrent: serverStateMocks.recoveryActive,
      resume
    });

    await controller.checkLinuxDoCookie();

    expect(panel.closed).toHaveBeenCalledWith({
      reason: 'authoritative-recovery',
      parentTraceId: expect.stringMatching(/^trace-\d+$/)
    });
    expect(onRecoveryStateChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'result',
        results: [{ kind: 'page', outcome: 'failed', error: 'resume exploded' }]
      })
    );
    expect(updateLinuxDoSession).not.toHaveBeenCalled();
  });

  it('does not resume an inactive recovery query', async () => {
    serverStateMocks.recoveryActive.mockReturnValue(false);
    const recovery = pageRecovery('stale');
    const { controller, panel } = createController();

    await expect(controller.showLinuxDoVerification('迟到的恢复', recovery)).resolves.toBe(false);

    expect(recovery.resume).not.toHaveBeenCalled();
    expect(panel.visible.current).toBe(false);
  });

  it('allows a pending login page mount to finish while the App is inactive', async () => {
    vi.useFakeTimers();
    const { controller, panel } = createController();
    await controller.showLinuxDoVerification();

    controller.cancelLinuxDoCheckForInactiveApp();
    await vi.advanceTimersByTimeAsync(100);

    expect(panel.visible.current).toBe(true);
    expect(panel.closed).not.toHaveBeenCalled();
    expect(panel.setMounted).toHaveBeenLastCalledWith(true);
  });

  it('keeps a fresh login check active when its backgrounded predecessor settles', async () => {
    const first = Promise.withResolvers<AccountReconcileResult>();
    const second = Promise.withResolvers<AccountReconcileResult>();
    const reconcile = vi
      .fn<() => Promise<AccountReconcileResult>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { controller, panel, reconcileAccountStatus } = createController({
      reconcileAccountStatus: reconcile
    });
    await controller.showLinuxDoVerification();
    const oldCheck = controller.checkLinuxDoCookie();
    await vi.waitFor(() => expect(reconcileAccountStatus).toHaveBeenCalledOnce());
    controller.cancelLinuxDoCheckForInactiveApp();
    const currentCheck = controller.checkLinuxDoCookie();
    await vi.waitFor(() => expect(reconcileAccountStatus).toHaveBeenCalledTimes(2));
    first.resolve({ status: 'same', session: loggedInSession });
    await oldCheck;
    expect(panel.closed).not.toHaveBeenCalled();
    await controller.checkLinuxDoCookie();
    expect(reconcileAccountStatus).toHaveBeenCalledTimes(2);
    second.resolve({ status: 'same', session: loggedInSession });
    await currentCheck;
    expect(panel.closed).toHaveBeenCalledTimes(1);
  });

  it.each([
    { initialized: false, pageInitialized: false, hasChallengeMarker: false },
    { initialized: true, pageInitialized: false, hasChallengeMarker: false },
    { initialized: false, pageInitialized: true, hasChallengeMarker: false },
    { initialized: false, pageInitialized: true, hasChallengeMarker: true }
  ])(
    'closes a visible surface once and makes hidden repeated closes no-op after initialization %s',
    async ({ initialized, pageInitialized, hasChallengeMarker }) => {
      const events = captureDiagnosticEvents();
      const { controller, panel } = createController({
        reconcileAccountStatus: anonymousReconcile
      });
      await controller.showLinuxDoVerification();
      if (pageInitialized)
        sendWebViewPage(controller, panel.session.current, {
          documentKey: 'https://linux.do/latest:1234',
          userAgent: 'WebView fixture agent',
          status: 'logged-in',
          hasChallengeMarker,
          hasSessionInitialization: true
        });
      if (initialized) await controller.checkLinuxDoCookie();
      const ready = initialized || (pageInitialized && !hasChallengeMarker);

      controller.closeLinuxDoPanel();
      controller.closeLinuxDoPanel();

      expect(panel.visible.current).toBe(false);
      expect(panel.closed).toHaveBeenCalledTimes(1);
      expect(panel.closed).toHaveBeenCalledWith({
        reason: ready ? 'close-button' : 'initialization-incomplete'
      });
      if (!ready)
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              operation: 'check',
              phase: 'finish',
              outcome: 'canceled',
              closeReason: 'initialization-incomplete'
            })
          ])
        );
    }
  );

  it.each(['refresh', 'navigation', 'reopen'] as const)(
    'requires fresh initialization after %s instead of reusing the previous document confirmation',
    async (action) => {
      vi.useFakeTimers();
      const { controller, panel } = createController({
        reconcileAccountStatus: anonymousReconcile
      });
      await controller.showLinuxDoVerification();
      await controller.checkLinuxDoCookie();
      if (action === 'refresh') controller.resetLinuxDoWebView();
      if (action === 'navigation') controller.beginLinuxDoDocumentNavigation(panel.session.current);
      if (action === 'reopen') {
        controller.closeLinuxDoPanel();
        await vi.advanceTimersByTimeAsync(350);
        await controller.showLinuxDoVerification();
      }
      controller.closeLinuxDoPanel();
      expect(panel.closed).toHaveBeenLastCalledWith({
        reason: 'initialization-incomplete'
      });
    }
  );

  it.each(['close', 'replace', 'unmount'] as const)('cancels queued reading ownership on %s', async (action) => {
    vi.useFakeTimers();
    const { controller, panel } = createController();
    await controller.showLinuxDoVerification();
    controller.closeLinuxDoPanel();
    const reading = createReadingRecovery(1);
    const queued = controller.showLinuxDoVerification('阅读验证', reading);
    const replacement = pageRecovery('replacement');
    let next: Promise<boolean> | undefined;
    if (action === 'close') controller.closeLinuxDoPanel(true, 'navigation-away');
    else if (action === 'replace') next = controller.showLinuxDoVerification('页面验证', replacement);
    else flushEffectCleanups();

    await expect(queued).resolves.toBe(false);
    expect(reading.cancel).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(reading.resume).not.toHaveBeenCalled();
    if (next) {
      await expect(next).resolves.toBe(true);
      await controller.checkLinuxDoCookie();
      expect(replacement.resume).toHaveBeenCalledTimes(1);
    } else if (action === 'close') {
      expect(panel.visible.current).toBe(false);
    }
  });

  it('coalesces a repeated read during close and hands it to one live panel', async () => {
    vi.useFakeTimers();
    const { controller, panel } = createController();
    await controller.showLinuxDoVerification();
    controller.closeLinuxDoPanel();
    const pending = pageRecovery('duplicate', { isCurrent: () => true, cancel: vi.fn() });
    const first = controller.showLinuxDoVerification('first', pending);
    const duplicate = controller.showLinuxDoVerification('latest', pending);
    expect(panel.visible.current).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    await expect(Promise.all([first, duplicate])).resolves.toEqual([true, true]);
    expect(panel.visible.current).toBe(true);
    await controller.checkLinuxDoCookie();
    expect(pending.resume).toHaveBeenCalledTimes(1);
    expect(pending.cancel).not.toHaveBeenCalled();
  });

  it('keeps only the latest foreground recovery queued while the panel is closing', async () => {
    vi.useFakeTimers();
    const [first, queued, latest] = ['first', 'queued', 'latest'].map((id) => pageRecovery(id));
    const { controller, panel } = createController();
    await controller.showLinuxDoVerification('first', first);
    controller.closeLinuxDoPanel();

    const queuedResult = controller.showLinuxDoVerification('queued', queued);
    const latestResult = controller.showLinuxDoVerification('latest', latest);
    await vi.advanceTimersByTimeAsync(400);

    await expect(queuedResult).resolves.toBe(false);
    await expect(latestResult).resolves.toBe(true);
    expect(panel.visible.current).toBe(true);
    expect(queued.resume).not.toHaveBeenCalled();
  });

  it('invalidates a late Account result when the visible WebView session is reset', async () => {
    const deferred = Promise.withResolvers<AccountReconcileResult>();
    const { controller, notify, updateLinuxDoSession, reconcileAccountStatus } = createController({
      reconcileAccountStatus: () => deferred.promise
    });
    await controller.showLinuxDoVerification();

    const check = controller.checkLinuxDoCookie();
    await vi.waitFor(() => expect(reconcileAccountStatus).toHaveBeenCalledOnce());
    controller.resetLinuxDoWebView();
    deferred.resolve({ status: 'same', session: loggedInSession });
    await check;

    expect(notify).not.toHaveBeenCalledWith('linux.do 登录身份已确认。');
    expect(updateLinuxDoSession).toHaveBeenCalledTimes(1);
    expect(updateLinuxDoSession).toHaveBeenCalledWith(expect.objectContaining({ type: 'verification-started' }));
  });

  it('closes as superseded when another site verification replaces it', async () => {
    const { controller, panel } = createController({
      reconcileAccountStatus: anonymousReconcile
    });
    await controller.showLinuxDoVerification();
    await controller.checkLinuxDoCookie();

    controller.showNodeSeekVerification();

    expect(panel.visible.current).toBe(false);
    expect(panel.view.current.stopLoading).toHaveBeenCalled();
    expect(panel.closed).toHaveBeenCalledWith({ reason: 'switch-surface' });
  });

  it('closes other surfaces before linux.do becomes logically visible', () => {
    const events: string[] = [];
    const { controller, panel } = createController({
      onBeforeLinuxDoSurfaceOpened: () => {
        events.push('close-other-surfaces');
      }
    });
    panel.opened.mockImplementation(() => {
      events.push('open-linuxdo');
    });

    expect(controller.changeLinuxDoPanel(true)).toBe(true);

    expect(events).toEqual(['close-other-surfaces', 'open-linuxdo']);
  });

  it('reports renderer loss once for the current WebView session', async () => {
    const { controller, panel, onLoginWebViewFailure } = createController();
    await controller.showLinuxDoVerification();

    controller.setLinuxDoWebViewErrorForSession('linux.do 验证页面已停止，请刷新页面重试。', panel.session.current, 9);
    controller.setLinuxDoWebViewErrorForSession('linux.do 页面加载失败，请刷新页面重试。', panel.session.current, 9);

    expect(onLoginWebViewFailure).toHaveBeenCalledTimes(1);
    expect(onLoginWebViewFailure).toHaveBeenCalledWith('linuxdo', 9, 'renderer_gone');
  });
});

describe('reading recovery ownership', () => {
  it.each(['refresh', 'background'] as const)(
    'keeps the manual account ticket unconfirmed when attached recovery stops on %s',
    async (exit) => {
      let current = true;
      const unmounted = Promise.withResolvers<void>();
      const { controller, panel } = createController({
        awaitLinuxDoWebViewUnmount: () => unmounted.promise
      });
      await controller.showLinuxDoVerification();
      const reading = createReadingRecovery(8004, { isCurrent: () => current });
      await controller.showLinuxDoVerification('reading', reading);
      let check: Promise<void> | undefined;
      if (exit === 'refresh') {
        current = false;
        controller.resetLinuxDoWebView();
      } else {
        check = controller.checkLinuxDoCookie();
        await vi.waitFor(() => expect(panel.setMounted).toHaveBeenLastCalledWith(false));
        controller.cancelLinuxDoCheckForInactiveApp();
      }
      unmounted.resolve();
      await check;
      expect(panel.closed).toHaveBeenCalledWith({ reason: 'initialization-incomplete' });
      expect(reading.resume).not.toHaveBeenCalled();
    }
  );

  it('resumes reading attached to a manually opened verification panel', async () => {
    const { controller, panel, reconcileAccountStatus } = createController();
    await controller.showLinuxDoVerification();
    const reading = createReadingRecovery(8001);
    await controller.showLinuxDoVerification('reading', reading);
    await controller.checkLinuxDoCookie();
    expect(panel.visible.current).toBe(false);
    expect(reconcileAccountStatus).toHaveBeenCalledWith('linuxdo', { publishAnonymous: true });
    expect(reading.resume).toHaveBeenCalledTimes(1);
  });
  it('retires the old reading target when login reconciliation confirms an account switch', async () => {
    const { controller } = createController({
      reconcileAccountStatus: async () => ({ status: 'changed', session: loggedInSession })
    });
    await controller.showLinuxDoVerification();
    const reading = createReadingRecovery(8003);
    await controller.showLinuxDoVerification('reading', reading);
    await controller.checkLinuxDoCookie();
    expect(reading.resume).not.toHaveBeenCalled();
    expect(reading.cancel).toHaveBeenCalledOnce();
  });
  it.each(['before-check', 'during-resume'] as const)(
    'resumes valid reading when its attached page query becomes inactive %s',
    async (phase) => {
      const { controller } = createController();
      await controller.showLinuxDoVerification('page', {
        queryKey: ['page'],
        isCurrent: serverStateMocks.recoveryActive,
        resume: vi.fn(async () => 'stale' as const)
      });
      const reading = createReadingRecovery(8002);
      await controller.showLinuxDoVerification('reading', reading);
      if (phase === 'before-check') serverStateMocks.recoveryActive.mockReturnValue(false);
      await controller.checkLinuxDoCookie();
      expect(reading.resume).toHaveBeenCalledTimes(1);
    }
  );
});

function challengeSender(controller: ReturnType<typeof createController>['controller'], key: number) {
  return (
    documentKey: string,
    status: string,
    hasChallengeMarker: boolean | undefined,
    hasSessionInitialization: boolean
  ) => sendWebViewPage(controller, key, { documentKey, status, hasChallengeMarker, hasSessionInitialization });
}

async function startChallengeRecovery(id: string, options: ControllerOptions = {}, route?: string) {
  const recovery = pageRecovery(id);
  const { controller, panel } = createController({ fetcher: vi.fn<Fetcher>(), ...options });
  await controller.showLinuxDoVerification('验证', recovery, route);
  const key = panel.session.current;
  controller.observeLinuxDoForumDocument(key, 'challenge-return');
  return { controller, key, resume: recovery.resume, send: challengeSender(controller, key) };
}

describe('bounded recovery sessions', () => {
  it('replaces an expired local read with the current attempt without reopening the verification document', async () => {
    let current = true;
    const oldCancel = vi.fn();
    const oldResume = vi.fn(async () => 'completed' as const);
    const nextResume = vi.fn(async () => 'completed' as const);
    const { controller, panel } = createController();
    await controller.showLinuxDoVerification('标签读取', {
      queryKey: ['create-topic', 'tags'],
      isCurrent: () => current,
      cancel: oldCancel,
      resume: oldResume
    });
    current = false;
    await controller.showLinuxDoVerification('返回页面后的标签读取', {
      queryKey: ['create-topic', 'tags'],
      isCurrent: () => true,
      resume: nextResume
    });
    await controller.checkLinuxDoCookie();
    expect(oldCancel).toHaveBeenCalledTimes(1);
    expect(oldResume).not.toHaveBeenCalled();
    expectCalledOnce({ nextResume, opened: panel.opened });
    expect(panel.visible.current).toBe(false);
  });
  it.each([
    ['completed', 'verification-required'],
    ['verification-required', 'completed'],
    ['completed', 'failed'],
    ['failed', 'completed']
  ] as const)('settles page %s and reading %s independently', async (pageOutcome, readingOutcome) => {
    const page = {
      queryKey: ['partial'],
      isCurrent: serverStateMocks.recoveryActive,
      resume: vi.fn(async () => pageOutcome)
    };
    const reading = createReadingRecovery(8, { outcome: readingOutcome });
    const { controller, panel, onRecoveryStateChanged } = createController();
    await controller.showLinuxDoVerification('page', page);
    await controller.showLinuxDoVerification('reading', reading);
    await controller.checkLinuxDoCookie();
    expect(onRecoveryStateChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'result',
        results: [
          { kind: 'page', outcome: pageOutcome, error: undefined },
          { kind: 'reading', outcome: readingOutcome, error: undefined }
        ]
      })
    );
    await controller.showLinuxDoVerification('duplicate page', { ...page });
    await controller.showLinuxDoVerification('duplicate reading', { ...reading });
    await controller.checkLinuxDoCookie();
    expect(panel.opened).toHaveBeenCalledTimes(1);
    expect(page.resume).toHaveBeenCalledTimes(1);
    expect(reading.resume).toHaveBeenCalledTimes(1);
    controller.retryLinuxDoRecovery();
    await controller.checkLinuxDoCookie();
    expect(page.resume).toHaveBeenCalledTimes(pageOutcome === 'verification-required' ? 2 : 1);
    expect(reading.resume).toHaveBeenCalledTimes(readingOutcome === 'verification-required' ? 2 : 1);
    controller.closeLinuxDoPanel();
  });

  it.each(['unmount', 'handoff', 'request'] as const)(
    'cancels at %s and ignores its late completion',
    async (stage) => {
      vi.useFakeTimers();
      const pending = Promise.withResolvers<void>();
      const reading = createReadingRecovery(9, {
        resume: vi.fn(async () => {
          if (stage === 'request') await pending.promise;
          return 'verification-required' as const;
        })
      });
      const { controller, panel, onRecoveryStateChanged } = createController({
        awaitLinuxDoWebViewUnmount: () => (stage === 'unmount' ? pending.promise : Promise.resolve()),
        awaitLinuxDoCookieHandoff: () => (stage === 'handoff' ? pending.promise : Promise.resolve())
      });
      await controller.showLinuxDoVerification('reading', reading);
      const checking = controller.checkLinuxDoCookie();
      await vi.advanceTimersByTimeAsync(0);
      expect(reading.resume).toHaveBeenCalledTimes(stage === 'request' ? 1 : 0);
      controller.closeLinuxDoPanel();
      pending.resolve();
      await checking;
      await vi.advanceTimersByTimeAsync(1000);
      expect(reading.cancel).toHaveBeenCalledTimes(1);
      expect(reading.resume).toHaveBeenCalledTimes(stage === 'request' ? 1 : 0);
      expect(await controller.showLinuxDoVerification('late', reading)).toBe(false);
      expect(panel.opened).toHaveBeenCalledTimes(1);
      expect(onRecoveryStateChanged).toHaveBeenLastCalledWith({ phase: 'idle', dedicated: false, results: [] });
    }
  );

  it('does not load verification for an expired batch on retry or first notification', async () => {
    let expired = false;
    const reading = createReadingRecovery(10, { outcome: 'verification-required', isExpired: () => expired });
    const { controller, panel, onRecoveryStateChanged } = createController();
    await controller.showLinuxDoVerification('reading', reading);
    await controller.checkLinuxDoCookie();
    expired = true;
    controller.retryLinuxDoRecovery();
    expectCalledOnce({ opened: panel.opened, resume: reading.resume });
    expect(onRecoveryStateChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'result',
        results: [expect.objectContaining({ outcome: 'stale' })]
      })
    );
    controller.closeLinuxDoPanel();
    const next = createController();
    await next.controller.showLinuxDoVerification('expired', { ...reading, batchId: 11 });
    expect(next.panel.opened).not.toHaveBeenCalled();
  });

  it('hands off cookies before checking account and resumes public reads attached to manual login when stably anonymous', async () => {
    const order: string[] = [];
    const anonymousScope = recoveryScope('linuxdo:anonymous', 'none', 0, true);
    const handoffLinuxDoCookies = vi.fn(async () => {
      order.push('handoff');
    });
    const reconcileAccountStatus = vi.fn(async () => {
      order.push('reconcile');
      return anonymousReconcile();
    });
    const { controller, panel } = createController({
      getRecoveryScope: () => anonymousScope,
      handoffLinuxDoCookies,
      reconcileAccountStatus
    });
    controller.changeLinuxDoPanel(true);
    const makeOrderedRead = (label: string, plans: ForumReadPlan[], queryKey: readonly unknown[]) => ({
      plans,
      queryKey,
      isCurrent: () => true,
      cancel: vi.fn(),
      resume: vi.fn(async () => {
        order.push(label);
        return 'completed' as const;
      })
    });
    const topicRead = makeOrderedRead('resume-topic', [publicPlan('topic')], ['opaque-topic-key', '101']);
    const feed = publicPlan('feed');
    const feedRead = makeOrderedRead('resume-feed', [feed], forumQueryKeys.feed(feed));
    const sites = [resolveForumReadPlan('v2ex', 'feed', true), feed];
    const aggregateRead = makeOrderedRead(
      'resume-aggregate',
      sites,
      forumQueryKeys.feed(aggregateForumReadPlan('feed', sites))
    );
    await controller.showLinuxDoVerification('主题验证', topicRead);
    await controller.showLinuxDoVerification('首页验证', feedRead);
    await controller.showLinuxDoVerification('聚合首页验证', aggregateRead);

    await controller.checkLinuxDoCookie();

    expect(order).toEqual(['handoff', 'reconcile', 'resume-topic', 'resume-feed', 'resume-aggregate']);
    expect(reconcileAccountStatus).toHaveBeenCalledWith('linuxdo', { publishAnonymous: true });
    for (const target of [topicRead, feedRead, aggregateRead]) {
      expect(target.resume).toHaveBeenCalledTimes(1);
      expect(target.cancel).not.toHaveBeenCalled();
    }
    expect(panel.visible.current).toBe(false);
  });

  it('resumes only anonymous-allowed public reads and rejects private or reading targets when stably anonymous', async () => {
    const anonymousScope = recoveryScope('linuxdo:anonymous', 'none', 0, true);
    const { controller, onRecoveryStateChanged } = createController({
      getRecoveryScope: () => anonymousScope,
      reconcileAccountStatus: anonymousReconcile
    });
    controller.changeLinuxDoPanel(true);
    const makeTarget = (queryKey: readonly unknown[]) => ({
      queryKey,
      isCurrent: () => true,
      cancel: vi.fn(),
      resume: vi.fn(async () => 'completed' as const)
    });
    const publicTopic = { ...makeTarget(publicTopicKey('202')), plans: [publicPlan('topic'), publicPlan('replies')] };
    const privateSession = {
      source: 'linuxdo',
      authenticated: true,
      sourceEnabled: true,
      sessionTransitionPending: false,
      identityKey: 'linuxdo:alice',
      identityTrust: 'confirmed',
      sessionEpoch: 0
    } as const;
    const privateReply = resolveForumReadPlan('linuxdo', 'replies', true, privateSession);
    const privateReads = [
      forumQueryKeys.levelProfile(resolveForumReadPlan('linuxdo', 'level', true, privateSession)),
      forumQueryKeys.accountData({
        plan: resolveForumReadPlan('linuxdo', 'account-data', true, privateSession),
        kind: 'ldc-account',
        userId: 'alice'
      }),
      forumQueryKeys.notificationList({ source: 'linuxdo', identityKey: 'linuxdo:alice', unreadOnly: false }),
      forumQueryKeys.topic(resolveForumReadPlan('linuxdo', 'topic', true, privateSession), '203'),
      ['create-topic', 'linuxdo:alice', 'draft-1', 0, 'tags'] as const
    ]
      .map(makeTarget)
      .concat([makeTarget(publicTopicKey('204'))]);
    const mixed = { ...makeTarget(publicTopicKey('205')), plans: [publicPlan('topic'), privateReply] };
    privateReads.push(mixed);
    const reading = createReadingRecovery(404);
    await controller.showLinuxDoVerification('公开主题', publicTopic);
    for (const target of privateReads) await controller.showLinuxDoVerification('私有读取', target);
    await controller.showLinuxDoVerification('阅读记录', reading);

    await controller.checkLinuxDoCookie();

    expect(publicTopic.resume).toHaveBeenCalledTimes(1);
    expect(publicTopic.cancel).not.toHaveBeenCalled();
    for (const target of privateReads) {
      expect(target.resume).not.toHaveBeenCalled();
      expect(target.cancel).toHaveBeenCalledTimes(1);
    }
    expect(reading.resume).not.toHaveBeenCalled();
    expect(reading.cancel).toHaveBeenCalledTimes(1);
    expect(onRecoveryStateChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'result',
        results: [
          expect.objectContaining({ kind: 'page', outcome: 'completed' }),
          ...privateReads.map(() => expect.objectContaining({ kind: 'page', outcome: 'stale' })),
          expect.objectContaining({ kind: 'reading', outcome: 'stale' })
        ]
      })
    );
  });

  const alice = recoveryScope('linuxdo:alice');
  const bob = recoveryScope('linuxdo:bob', 'confirmed', 1);
  const unknown = recoveryScope('linuxdo:anonymous', 'unknown');
  const anonymous = recoveryScope('linuxdo:anonymous', 'none');
  const signedOut = recoveryScope('linuxdo:anonymous', 'none', 1);
  const disabled = recoveryScope('linuxdo:anonymous', 'none', 0, false);
  const changedAccount: AccountReconcileResult = {
    status: 'changed',
    session: {
      ...loggedInSession,
      currentUser: { ...loggedInSession.currentUser!, id: '99', username: 'bob', displayName: 'Bob' }
    }
  };
  const sameAccount: AccountReconcileResult = { status: 'same', session: loggedInSession };
  it.each([
    ['account-switch', alice, bob, () => changedAccount],
    ['logged-in-to-anonymous', alice, signedOut, anonymousReconcile],
    ['unknown-to-anonymous', unknown, anonymous, anonymousReconcile],
    ['unknown-to-logged-in', unknown, alice, () => sameAccount],
    ['identity-still-unknown', unknown, unknown, () => unknownIdentity('identity still unknown')],
    ['source-disabled', anonymous, disabled, anonymousReconcile],
    ['session-epoch-changed', anonymous, signedOut, anonymousReconcile],
    ['left-original-page', anonymous, anonymous, anonymousReconcile],
    ['stale-webview-callback', anonymous, anonymous, anonymousReconcile]
  ] as const)(
    'never resumes attached reads when %s prevents stable recovery',
    async (scenario, initialScope, checkedScope, reconcile) => {
      let scope = initialScope;
      let pageCurrent = true;
      const deferredReconcile = Promise.withResolvers<AccountReconcileResult>();
      const reconcileAccountStatus = vi.fn(async (): Promise<AccountReconcileResult> => {
        if (scenario === 'stale-webview-callback') return deferredReconcile.promise;
        scope = checkedScope;
        return reconcile();
      });
      const { controller } = createController({ getRecoveryScope: () => scope, reconcileAccountStatus });
      controller.changeLinuxDoPanel(true);
      const cancel = vi.fn();
      const resume = vi.fn(async () => 'completed' as const);
      await controller.showLinuxDoVerification('公开主题', {
        queryKey: publicTopicKey('303'),
        plans: [publicPlan('topic')],
        isCurrent: () => pageCurrent,
        cancel,
        resume
      });
      if (scenario === 'left-original-page') pageCurrent = false;
      const checking = controller.checkLinuxDoCookie();
      if (scenario === 'stale-webview-callback') {
        await vi.waitFor(() => expect(reconcileAccountStatus).toHaveBeenCalledOnce());
        controller.closeLinuxDoPanel();
        deferredReconcile.resolve({ status: 'anonymous', session: anonymousSession });
      }
      await checking;

      expect(resume).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  );

  it('allows a new refresh round with incremented dataUpdateCount while blocking unchanged stamps and same-round dismissal groups', async () => {
    vi.useFakeTimers();
    const query = { isActive: () => true, state: { errorUpdateCount: 0, dataUpdateCount: 1 } };
    serverStateMocks.query = query;
    const { controller } = createController();
    const group1 = {};
    const group2 = {};
    const makeRecovery = (dismissalGroup: object) => pageRecovery('aggregate-partial', { dismissalGroup });
    expect(await controller.showLinuxDoVerification('首轮验证', makeRecovery(group1))).toBe(true);
    controller.closeLinuxDoPanel();
    await vi.advanceTimersByTimeAsync(350);
    // Unchanged cached query stamp stays blocked even with a new dismissal group.
    expect(await controller.showLinuxDoVerification('缓存未变', makeRecovery(group2))).toBe(false);
    // Same-round pagination increments dataUpdateCount but shares dismissed group1 -> stays blocked.
    query.state.dataUpdateCount = 2;
    expect(await controller.showLinuxDoVerification('同轮翻页', makeRecovery(group1))).toBe(false);
    // Active pull-to-refresh starts a new dismissalGroup with incremented dataUpdateCount (errorUpdateCount still 0) -> allowed once.
    expect(await controller.showLinuxDoVerification('新一轮刷新', makeRecovery(group2))).toBe(true);
  });

  it('keeps the 5s egress probe and post-challenge auto-check across a same-document Discourse SPA route change', async () => {
    vi.useFakeTimers();
    const { probe, settle: settleProbe } = createPendingProbe();
    const { controller, key, send, resume } = await startChallengeRecovery('spa');
    send('https://linux.do/latest:100', 'unknown', false, false);
    expect(egressMocks.start).toHaveBeenCalledTimes(1);
    // Changing paths within the same document keeps the original probe.
    send('https://linux.do/:100', 'logged-in', false, true);
    expect(probe.cancel).not.toHaveBeenCalled();
    expect(egressMocks.start).toHaveBeenCalledTimes(1);
    controller.handleLinuxDoMessage(
      linuxDoWebViewMessage('https://linux.do', {
        type: 'linuxdo-egress-probe',
        documentKey: 'https://linux.do/latest:100',
        result: 'success'
      }),
      key
    );
    expect(probe.receive).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(resume).not.toHaveBeenCalled();
    settleProbe();
    await vi.advanceTimersByTimeAsync(0);
    expect(resume).toHaveBeenCalledOnce();
  });

  it.each(['document', 'continuation-race', 'generation', 'scope', 'cancel'] as const)(
    'does not mutate automatic state or trigger a late check when a stale probe callback wakes after %s',
    async (scenario) => {
      vi.useFakeTimers();
      const first = createPendingProbe();
      const second = createPendingProbe(scenario === 'continuation-race');
      let scope = recoveryScope('scope-1');
      const { controller, key, send, resume } = await startChallengeRecovery(`stale-${scenario}`, {
        getRecoveryScope: () => scope
      });
      send('https://linux.do/latest:100', 'logged-in', false, true);
      if (scenario === 'document') send('https://linux.do/latest:200', 'logged-in', false, true);
      if (scenario === 'continuation-race') {
        // A renewed challenge leaves the second document waiting for its own probe.
        send('https://linux.do/latest:100', 'unknown', true, true);
        controller.beginLinuxDoDocumentNavigation(key, 'https://linux.do/latest?__cf_chl_tk=1');
        send('https://linux.do/latest?__cf_chl_tk=1:200', 'logged-in', false, true);
      }
      if (scenario === 'generation') controller.changeLinuxDoPanel(true);
      if (scenario === 'scope') scope = recoveryScope('scope-2');
      if (scenario === 'cancel') controller.resetLinuxDoWebView();

      first.settle();
      await vi.advanceTimersByTimeAsync(0);
      expect(resume).not.toHaveBeenCalled();

      if (scenario === 'scope') {
        scope = recoveryScope('scope-1');
        controller.tryLinuxDoPostChallengeCheck();
        await vi.advanceTimersByTimeAsync(10);
        expect(resume).not.toHaveBeenCalled();
      }
      if (scenario === 'continuation-race') {
        second.settle();
        await vi.advanceTimersByTimeAsync(0);
        expect(resume).toHaveBeenCalledOnce();
      }
    }
  );

  it.each([
    ['same-path', true, 'https://linux.do/latest', 'https://linux.do/latest:200', true],
    [
      'same-path-cf-query',
      true,
      'https://linux.do/latest?__cf_chl_tk=abc',
      'https://linux.do/latest?__cf_chl_tk=abc:200',
      true
    ],
    ['direct-same-path', true, null, 'https://linux.do/latest?__cf_chl_tk=abc:200', true],
    ['different-topic', true, 'https://linux.do/t/123', 'https://linux.do/t/123:200', false],
    ['different-login', true, 'https://linux.do/login', 'https://linux.do/login:200', false],
    ['external-host', true, 'https://evil.example/latest', 'https://linux.do/latest:200', false],
    ['omitted-url', true, undefined, 'https://linux.do/latest:200', false],
    ['prior-no-challenge', false, 'https://linux.do/latest', 'https://linux.do/latest:200', false],
    ['prior-unknown-marker', undefined, 'https://linux.do/latest', 'https://linux.do/latest:200', false]
  ] as const)(
    'strictly gates main-site challenge continuation on %s',
    async (_label, priorChallenge, navUrl, nextDocumentKey, shouldAutoCheck) => {
      vi.useFakeTimers();
      const { controller, key, send, resume } = await startChallengeRecovery(`cont-${_label}`);
      send('https://linux.do/latest:100', 'unknown', priorChallenge, false);
      if (navUrl !== null) controller.beginLinuxDoDocumentNavigation(key, navUrl);
      send(nextDocumentKey, 'logged-in', false, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(resume).toHaveBeenCalledTimes(shouldAutoCheck ? 1 : 0);
    }
  );

  it('keeps manual login strictly manual even after a confirmed main-site challenge reload', async () => {
    vi.useFakeTimers();
    const { controller, panel, reconcileAccountStatus } = createController({
      fetcher: vi.fn<Fetcher>()
    });
    controller.changeLinuxDoPanel(true);
    const key = panel.session.current;
    const send = challengeSender(controller, key);
    send('https://linux.do/latest:100', 'unknown', true, false);
    controller.beginLinuxDoDocumentNavigation(key, 'https://linux.do/latest');
    send('https://linux.do/latest:200', 'logged-in', false, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcileAccountStatus).not.toHaveBeenCalled();
  });

  it('records sanitized hasSessionInitialization and closed-set autoCheckReason transitions without routine spam', async () => {
    vi.useFakeTimers();
    const events = captureDiagnosticEvents();
    const first = createPendingProbe();
    const second = createPendingProbe();
    let focused = false;
    const { controller, key, send } = await startChallengeRecovery(
      'diag',
      { isRecoveryRouteFocused: () => focused },
      'feed'
    );
    // Routine unknown/challenge reports must NOT emit autoCheckReason spam (even while unfocused).
    send('https://linux.do/latest?secret=PRIVATE_TOKEN:100', 'unknown', true, false);
    send('https://linux.do/latest?secret=PRIVATE_TOKEN:100', 'unknown', true, false);
    controller.beginLinuxDoDocumentNavigation(key, 'https://linux.do/latest?__cf_chl_tk=PRIVATE_TOKEN');
    send('https://linux.do/latest?__cf_chl_tk=PRIVATE_TOKEN:200', 'logged-in', false, true);
    focused = true;
    controller.tryLinuxDoPostChallengeCheck();
    first.settle();
    second.settle();
    await vi.advanceTimersByTimeAsync(0);

    const parseEvents = events.filter((e) => e.phase === 'parse' && e.messageRecognized === true);
    expect(parseEvents.map((e) => e.hasSessionInitialization)).toEqual([false, false, true]);
    expect(autoCheckReasons(events)).toEqual([
      'armed',
      'continued-after-challenge',
      'skipped-unfocused',
      'waiting-probe',
      'triggered'
    ]);
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_TOKEN|https:\/\/linux\.do/);

    // Verify revocation & stale-callback diagnostic reasons on an active trace.
    events.length = 0;
    const third = createPendingProbe();
    const rev = await startChallengeRecovery('diag-rev');
    rev.send('https://linux.do/latest:300', 'logged-in', false, true);
    rev.controller.beginLinuxDoDocumentNavigation(rev.key, 'https://linux.do/t/999');
    third.settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(autoCheckReasons(events)).toEqual([
      'armed',
      'waiting-probe',
      'revoked-navigation',
      'skipped-stale-callback'
    ]);
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_TOKEN|https:\/\/linux\.do/);
  });

  it('does not treat an ordinary unknown page without a challenge marker as a challenge continuation', async () => {
    vi.useFakeTimers();
    const events = captureDiagnosticEvents();
    const { send, resume } = await startChallengeRecovery('plain-http-unknown');
    send('https://linux.do/latest:1', 'unknown', false, false);
    await vi.advanceTimersByTimeAsync(0);
    send('https://linux.do/latest:2', 'logged-in', false, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(resume).not.toHaveBeenCalled();
    expect(autoCheckReasons(events)).toEqual(['armed', 'revoked-document-change']);
  });

  it('continues auto-check once when returning to the original tab after the probe settled while unfocused, and ends invalidated recoveries cleanly', async () => {
    vi.useFakeTimers();
    const events = captureDiagnosticEvents();
    for (const [id, clock, expectedReasons] of [
      ['refocus-after-settle', 100, ['armed', 'waiting-probe', 'skipped-unfocused', 'waiting-probe', 'triggered']],
      ['invalid-while-waiting', 200, ['armed', 'waiting-probe', 'revoked-scope']],
      ['disabled-while-waiting', 300, ['armed', 'waiting-probe', 'skipped-stale-callback']]
    ] as const) {
      events.length = 0;
      const pending = createPendingProbe();
      let focused = true;
      let scope = recoveryScope('scope-a');
      let enabled = true;
      const { controller, send, resume } = await startChallengeRecovery(
        id,
        {
          isRecoveryRouteFocused: () => focused,
          ...(id === 'invalid-while-waiting' && { getRecoveryScope: () => scope }),
          ...(id === 'disabled-while-waiting' && { canOpenLinuxDoPanel: () => enabled })
        },
        'feed'
      );
      send(`https://linux.do/latest:${clock}`, 'logged-in', false, true);
      focused = false;
      if (id === 'invalid-while-waiting') scope = recoveryScope('scope-b');
      if (id === 'disabled-while-waiting') enabled = false;
      pending.settle();
      await vi.advanceTimersByTimeAsync(0);
      expect(resume, id).not.toHaveBeenCalled();
      enabled = true;
      focused = true;
      scope = recoveryScope('scope-a');
      controller.tryLinuxDoPostChallengeCheck();
      await vi.advanceTimersByTimeAsync(0);
      expect(resume, id).toHaveBeenCalledTimes(id === 'refocus-after-settle' ? 1 : 0);
      expect(autoCheckReasons(events), id).toEqual(expectedReasons);
    }
  });

  it.each(['direct-reload', 'with-navigation'] as const)(
    'ignores late messages from a superseded challenge document (%s) without canceling the new homepage probe or auto-check',
    async (mode) => {
      vi.useFakeTimers();
      const events = captureDiagnosticEvents();
      const challenge = createPendingProbe();
      const forum = createPendingProbe();
      const { controller, key, send, resume } = await startChallengeRecovery(`late-old-doc-${mode}`);
      // 1. Old challenge page (Doc #1)
      send('https://linux.do/latest:100', 'unknown', true, false);
      if (mode === 'with-navigation') {
        controller.beginLinuxDoDocumentNavigation(key, 'https://linux.do/latest');
        // Late Doc #1 message arriving between navigation start and Doc #2 first paint must also be ignored.
        send('https://linux.do/latest:100', 'unknown', false, false);
      }
      // 2. New homepage (Doc #2) takes over via challenge continuation and starts forumProbe
      send('https://linux.do/latest:200', 'logged-in', false, true);
      expect(egressMocks.start).toHaveBeenCalledTimes(2);
      // 3. Late page messages from Doc #1 (and any unseen older clock) arrive while Doc #2's probe is still pending
      send('https://linux.do/latest:100', 'unknown', false, false);
      send('https://linux.do/latest:50', 'unknown', false, false);
      expect(forum.probe.cancel).not.toHaveBeenCalled();
      expect(egressMocks.start).toHaveBeenCalledTimes(2);

      challenge.settle();
      forum.settle();
      await vi.advanceTimersByTimeAsync(0);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(autoCheckReasons(events)).toEqual(['armed', 'continued-after-challenge', 'waiting-probe', 'triggered']);
    }
  );
});
