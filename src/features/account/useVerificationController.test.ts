// @vitest-environment jsdom
import { createElement } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { createLinuxDoOperation } from './linuxDoOperation';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type { WebView } from 'react-native-webview';
import { linuxDoWebViewMessage } from '../../../tests/helpers/linuxDoWebViewMessage';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({}));

const recoveryActive = vi.fn(() => true);
const client = new QueryClient();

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

vi.mock('./cloudflareEgressDiagnostics', () => ({
  startCloudflareEgressProbe: egressMocks.start
}));

vi.mock('./linuxDoLoginInitialization', async (original) => ({
  ...(await original<typeof import('./linuxDoLoginInitialization')>()),
  waitForLinuxDoLoginInitialization: vi.fn(async () => true)
}));

import type { SiteSessionEvent, SiteSessionState } from '@/domain/session/siteSessionState';
import type {
  AccountReconcileResult,
  LinuxDoReadingRecovery,
  ReadResumeOutcome
} from '@/domain/session/sessionContracts';
import type { Fetcher } from '@/platform/network/request';
import { waitForLinuxDoLoginInitialization } from './linuxDoLoginInitialization';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticFields } from '@/platform/diagnostics/diagnosticPolicy';
import { forumQueryKeys } from '@/platform/query/serverState';
import { useVerificationController, type LinuxDoRecoveryScope } from './useVerificationController';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import { expectCalledOnce, expectNoCalls } from '../../../tests/unit/checks';
import { testForumUser } from '../../../tests/helpers/topicFixtures';
import { createTestSiteSession } from '../../../tests/helpers/accountSessions';

const ref = <T>(current: T) => ({ current });
const recoveryQueryKeyFor = (id: string) => ['test-recovery', id] as const;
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
const mounted: Root[] = [];
function unmountControllers() {
  for (const root of mounted.splice(0)) root.unmount();
}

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
    isCurrent: recoveryActive,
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
    | 'canRecheckPreviousAccount'
    | 'getRecoveryScope'
    | 'isRecoveryRouteFocused'
  >
>;

function createController(options: ControllerOptions = {}) {
  const panel = {
    visible: ref(false),
    get browser() {
      return operation.snapshot().browser;
    },
    view: ref({ stopLoading: vi.fn(), injectJavaScript: vi.fn() }),

    commitUserAgent: vi.fn<(userAgent: string) => void>(),
    opened: vi.fn(() => {
      panel.visible.current = true;
    }),
    closed: vi.fn(() => {
      panel.visible.current = false;
    })
  };
  const nativeViewRef: { current: Pick<WebView, 'stopLoading' | 'injectJavaScript'> } = panel.view;
  const cookieHandoff = {
    awaitLinuxDoCookieHandoff: vi.fn(options.awaitLinuxDoCookieHandoff ?? (async () => undefined)),
    handoffLinuxDoCookies: vi.fn(options.handoffLinuxDoCookies ?? (async () => undefined))
  };
  const operation = createLinuxDoOperation(client);
  const callbacks = {
    onLoginWebViewFailure: vi.fn(),
    notify: vi.fn(),
    reconcileAccountStatus: vi.fn(
      options.reconcileAccountStatus || (async () => ({ status: 'same', session: loggedInSession }) as const)
    ),
    operation,
    updateLinuxDoSession: vi.fn<(event: SiteSessionEvent) => void>()
  };
  const inputs: Parameters<typeof useVerificationController>[0] = {
    getLinuxDoSurfaceGeneration: () => undefined,
    canOpenLinuxDoPanel: () => true,
    canRecheckPreviousAccount: () => false,
    awaitLinuxDoWebViewUnmount: async () => undefined,
    isRecoveryRouteFocused: () => true,
    getReadingRouteKey: () => undefined,
    onBeforeLinuxDoSurfaceOpened: () => undefined,
    onQueuedLinuxDoLoginCanceled: () => undefined,
    prepareLinuxDoCookieResponseBarrier: async () => undefined,
    fetcher: vi.fn<Fetcher>(),
    ...options,
    ...cookieHandoff,
    ...callbacks,
    getRecoveryScope: options.getRecoveryScope ?? (() => recoveryScope('linuxdo:test')),
    changeNodeSeekLoginPanel: vi.fn(),
    closeYaohuoLoginPanel: vi.fn(),
    linuxDoWebViewRef: nativeViewRef as { current: WebView },
    isLinuxDoSurfaceVisible: () => panel.visible.current,
    onLinuxDoSurfaceClosed: panel.closed,
    onLinuxDoSurfaceOpened: panel.opened,
    commitLinuxDoWebViewUserAgent: panel.commitUserAgent,
    updateNodeSeekSession: vi.fn()
  };
  let controller!: ReturnType<typeof useVerificationController>;
  function Host() {
    controller = useVerificationController(inputs);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  mounted.push(root);
  flushSync(() => root.render(createElement(Host)));
  return { ...callbacks, controller, panel, cookieHandoff, recoveryView: () => operation.snapshot().recoveryPanel };
}

function pendingInitialization() {
  const initialization = Promise.withResolvers<boolean>();
  vi.mocked(waitForLinuxDoLoginInitialization).mockReturnValueOnce(initialization.promise);
  return initialization;
}

afterEach(() => {
  unmountControllers();
  setDiagnosticWriter(null);
  vi.clearAllMocks();
  egressMocks.start.mockReset();
  vi.mocked(waitForLinuxDoLoginInitialization).mockReset().mockResolvedValue(true);
  recoveryActive.mockReset().mockReturnValue(true);
  client.clear();
  vi.useRealTimers();
});

describe('linux.do visible verification coordinator', () => {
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

  it.each([
    ['challenge-return', 'check'],
    ['navigation', 'check'],
    ['navigation', 'close']
  ] as const)(
    'protects the standalone main document on %s before its first page observation during %s',
    async (entry, action) => {
      const { controller, panel, reconcileAccountStatus } = createController();
      controller.changeLinuxDoPanel(true, true);
      controller.observeLinuxDoForumDocument(panel.browser.key, entry);
      if (action === 'close') {
        controller.closeLinuxDoPanel();
        expect(panel.closed).toHaveBeenCalledWith({ reason: 'initialization-incomplete' });
      } else {
        if (entry === 'navigation')
          vi.mocked(waitForLinuxDoLoginInitialization).mockRejectedValueOnce(new Error('initialization pending'));
        await controller.checkLinuxDoCookie();
        expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledTimes(entry === 'challenge-return' ? 0 : 1);
        expect(panel.closed).not.toHaveBeenCalled();
      }
      expect(reconcileAccountStatus).not.toHaveBeenCalled();
    }
  );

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
      expect(panel.browser.phase).toBe('detached');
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
        isCurrent: recoveryActive,
        resume
      });
      const key = panel.browser.key;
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
    const { controller, panel, reconcileAccountStatus } = createController();
    await controller.showLinuxDoVerification();
    const key = panel.browser.key;
    controller.observeLinuxDoForumDocument(key, 'challenge-return');
    return { controller, key, reconcileAccountStatus };
  }

  it.each(['unknown', 'challenge', 'missing-marker', 'missing-init'] as const)(
    'does not automatically check an authorized document with %s evidence',
    async (evidence) => {
      vi.useFakeTimers();
      const { controller, key, reconcileAccountStatus } = await returnFromChallenge();
      const ready = (trusted: boolean) =>
        sendWebViewPage(controller, key, {
          documentKey: 'https://linux.do/latest:1',
          status: !trusted && evidence === 'unknown' ? 'unknown' : 'logged-in',
          hasSessionInitialization: trusted || evidence !== 'missing-init',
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
      getRecoveryScope: () => scope
    });
    await controller.showLinuxDoVerification('验证', reading);
    const key = panel.browser.key;
    controller.observeLinuxDoForumDocument(key, 'challenge-return');
    const ready = (documentKey: string, status: string) =>
      sendWebViewPage(controller, key, {
        documentKey,
        status,
        hasChallengeMarker: false,
        hasSessionInitialization: status === 'logged-in'
      });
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
    const { controller, panel } = createController();
    await controller.showLinuxDoVerification();
    sendWebViewPage(controller, panel.browser.key, { documentKey }, url);
    expect(egressMocks.start).not.toHaveBeenCalled();
  });

  it.each(['check', 'close', 'refresh', 'background', 'renderer-error', 'unmount'] as const)(
    'cancels egress diagnostics on %s without waiting for the probe or accepting late results',
    async (exit) => {
      const events = captureDiagnosticEvents();
      let active = true;
      const { controller, panel, reconcileAccountStatus } = createController({
        canOpenLinuxDoPanel: () => active
      });
      await controller.showLinuxDoVerification();
      const key = panel.browser.key;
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
      if (exit === 'unmount') unmountControllers();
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

  it.each(['manual', 'recovery'] as const)(
    'keeps the %s document and pending recovery available after initialization fails, then retries',
    async (entry) => {
      vi.useFakeTimers();
      vi.mocked(waitForLinuxDoLoginInitialization).mockRejectedValueOnce(new Error('initialization pending'));
      const reading = createReadingRecovery(92);
      const { controller, panel, reconcileAccountStatus, recoveryView, cookieHandoff } = createController();
      await controller.showLinuxDoVerification('验证', entry === 'manual' ? undefined : reading);
      await vi.advanceTimersByTimeAsync(100);
      panel.view.current.stopLoading.mockClear();

      await controller.checkLinuxDoCookie();

      expect(panel.view.current.stopLoading).not.toHaveBeenCalled();
      expect(panel.browser.phase).not.toBe('detached');
      expectNoCalls({ reconcileAccountStatus, ...cookieHandoff, resume: reading.resume, cancel: reading.cancel });
      expect(panel.visible.current).toBe(true);
      expect(panel.browser.error).toContain('initialization pending');
      if (entry === 'recovery')
        expect(recoveryView()).toEqual(
          expect.objectContaining({ phase: 'web', results: [{ kind: 'reading', outcome: 'pending' }] })
        );

      await controller.checkLinuxDoCookie();
      expect(waitForLinuxDoLoginInitialization).toHaveBeenCalledTimes(2);
      expect(reconcileAccountStatus).toHaveBeenCalledTimes(entry === 'manual' ? 1 : 0);
      expect(reading.resume).toHaveBeenCalledTimes(entry === 'manual' ? 0 : 1);
      expect(reading.cancel).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['manual', 'refresh'],
    ['manual', 'disabled'],
    ['manual', 'close'],
    ['recovery', 'navigation'],
    ['recovery', 'unmount'],
    ['recovery', 'background']
  ] as const)('does not hand off a late %s initialization after %s', async (entry, exit) => {
    vi.useFakeTimers();
    const initialization = pendingInitialization();
    let enabled = true;
    const reading = createReadingRecovery(93);
    const { controller, panel, reconcileAccountStatus, cookieHandoff } = createController({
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
    if (exit === 'unmount') unmountControllers();
    if (exit === 'navigation') controller.beginLinuxDoDocumentNavigation(panel.browser.key);
    const stopCount = panel.view.current.stopLoading.mock.calls.length;
    initialization.resolve(true);
    await check;

    expect(panel.view.current.stopLoading).toHaveBeenCalledTimes(stopCount);
    expectNoCalls({ ...cookieHandoff, reconcileAccountStatus, resume: reading.resume });
    if (entry === 'manual' && exit === 'refresh') {
      controller.closeLinuxDoPanel();
      expect(panel.closed).toHaveBeenCalledWith({ reason: 'initialization-incomplete' });
    }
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
      if (action === 'navigation') controller.beginLinuxDoDocumentNavigation(panel.browser.key);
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
    else unmountControllers();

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
        await vi.waitFor(() => expect(panel.browser.phase).toBe('detached'));
        controller.cancelLinuxDoCheckForInactiveApp();
      }
      unmounted.resolve();
      await check;
      expect(panel.closed).toHaveBeenCalledWith({ reason: 'initialization-incomplete' });
      expect(reading.resume).not.toHaveBeenCalled();
    }
  );

  it.each(['before-check', 'during-resume'] as const)(
    'resumes valid reading when its attached page query becomes inactive %s',
    async (phase) => {
      const { controller } = createController();
      const page = pageRecovery('page');
      page.resume.mockImplementation(async () => {
        recoveryActive.mockReturnValue(false);
        return 'stale' as const;
      });
      await controller.showLinuxDoVerification('page', page);
      const reading = createReadingRecovery(8002);
      await controller.showLinuxDoVerification('reading', reading);
      if (phase === 'before-check') recoveryActive.mockReturnValue(false);
      await controller.checkLinuxDoCookie();
      expect(page.resume).toHaveBeenCalledTimes(phase === 'before-check' ? 0 : 1);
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
  const { controller, panel } = createController(options);
  await controller.showLinuxDoVerification('验证', recovery, route);
  const key = panel.browser.key;
  controller.observeLinuxDoForumDocument(key, 'challenge-return');
  return { controller, key, panel, resume: recovery.resume, send: challengeSender(controller, key) };
}

describe('bounded recovery sessions', () => {
  it('resumes only the reopened page once after canceling the same request', async () => {
    const { controller } = createController();
    const first = pageRecovery('same-page');
    const reopened = pageRecovery('same-page');
    await controller.showLinuxDoVerification('first', first);
    controller.closeLinuxDoPanel();
    await controller.showLinuxDoVerification('retry', reopened);
    await controller.checkLinuxDoCookie();
    await controller.checkLinuxDoCookie();
    expect(first.resume).not.toHaveBeenCalled();
    expect(reopened.resume).toHaveBeenCalledTimes(1);
  });

  it.each(['leave', 'account', 'unmount'])('drops a page invalidated during cookie handoff on %s', async (exit) => {
    const pending = Promise.withResolvers<void>();
    let scope = recoveryScope('linuxdo:7');
    let active = true;
    const page = pageRecovery('held', { isCurrent: () => active });
    const handoff = vi.fn(() => pending.promise);
    const { controller } = createController({
      awaitLinuxDoCookieHandoff: handoff,
      handoffLinuxDoCookies: handoff,
      getRecoveryScope: () => scope
    });
    await controller.showLinuxDoVerification('held', page);
    const checking = controller.checkLinuxDoCookie();
    try {
      await vi.waitFor(() => expect(handoff).toHaveBeenCalled());
      if (exit === 'leave') active = false;
      if (exit === 'account') scope = recoveryScope('linuxdo:8');
      if (exit === 'unmount') unmountControllers();
    } finally {
      pending.resolve();
      await checking;
    }
    expect(page.resume).not.toHaveBeenCalled();
  });

  it('keeps the prior outcome of a retired page when backgrounding interrupts another read', async () => {
    vi.useFakeTimers();
    const { controller, recoveryView } = createController();
    let active = true;
    const retired = pageRecovery('retired', { isCurrent: () => active });
    const pending = Promise.withResolvers<ReadResumeOutcome>();
    const current = pageRecovery('current');
    current.resume.mockReturnValueOnce(pending.promise);
    await controller.showLinuxDoVerification('first', retired);
    await controller.showLinuxDoVerification('second', current);
    active = false;
    const checking = controller.checkLinuxDoCookie();
    await vi.advanceTimersByTimeAsync(0);
    expect(current.resume).toHaveBeenCalledOnce();
    controller.cancelLinuxDoCheckForInactiveApp();
    pending.resolve('completed');
    await checking;
    expect(recoveryView().results.map((entry) => entry.outcome)).toEqual(['stale', 'failed']);
    controller.closeLinuxDoPanel();
  });

  it('leaves replacements for the next check and retires expired reads while an earlier read is waiting', async () => {
    vi.useFakeTimers();
    const { controller, recoveryView } = createController();
    const pending = Promise.withResolvers<ReadResumeOutcome>();
    const first = pageRecovery('first');
    first.resume.mockReturnValueOnce(pending.promise);
    let current = true;
    let expired = false;
    const cancel = vi.fn();
    const previous = pageRecovery('tags', { isCurrent: () => current, cancel });
    const replacement = pageRecovery('tags');
    const reading = createReadingRecovery(11, { isExpired: () => expired });
    await controller.showLinuxDoVerification('first', first);
    await controller.showLinuxDoVerification('tags', previous);
    await controller.showLinuxDoVerification('reading', reading);
    const checking = controller.checkLinuxDoCookie();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.resume).toHaveBeenCalledOnce();
    expectNoCalls({ previous: previous.resume, reading: reading.resume });

    current = false;
    await controller.showLinuxDoVerification('new tags', replacement);
    expect(cancel).toHaveBeenCalledOnce();
    current = true;
    expired = true;
    pending.resolve('completed');
    await checking;
    expectNoCalls({ previous: previous.resume, replacement: replacement.resume, reading: reading.resume });
    expect(reading.cancel).toHaveBeenCalledOnce();
    expect(recoveryView()).toEqual(
      expect.objectContaining({
        phase: 'result',
        results: [
          expect.objectContaining({ outcome: 'completed' }),
          expect.objectContaining({ outcome: 'pending' }),
          expect.objectContaining({ outcome: 'stale' })
        ]
      })
    );

    controller.retryLinuxDoRecovery();
    await controller.checkLinuxDoCookie();
    expectCalledOnce({ first: first.resume, replacement: replacement.resume, cancel, expired: reading.cancel });
    expectNoCalls({ previous: previous.resume, reading: reading.resume });
    controller.closeLinuxDoPanel();
  });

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
      isCurrent: recoveryActive,
      resume: vi.fn(async () => pageOutcome)
    };
    const reading = createReadingRecovery(8, { outcome: readingOutcome });
    const { controller, panel, recoveryView } = createController();
    await controller.showLinuxDoVerification('page', page);
    await controller.showLinuxDoVerification('reading', reading);
    await controller.checkLinuxDoCookie();
    expect(recoveryView()).toEqual(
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
      const { controller, panel, recoveryView } = createController({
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
      expect(recoveryView()).toEqual({ phase: 'idle', dedicated: false, results: [] });
    }
  );

  it('does not load verification for an expired batch on retry or first notification', async () => {
    let expired = false;
    const reading = createReadingRecovery(10, { outcome: 'verification-required', isExpired: () => expired });
    const { controller, panel, recoveryView } = createController();
    await controller.showLinuxDoVerification('reading', reading);
    await controller.checkLinuxDoCookie();
    expired = true;
    controller.retryLinuxDoRecovery();
    expectCalledOnce({ opened: panel.opened, resume: reading.resume });
    expect(recoveryView()).toEqual(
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

  it('resumes only anonymous-allowed public reads and rejects private or reading targets when stably anonymous', async () => {
    const anonymousScope = recoveryScope('linuxdo:anonymous', 'none', 0, true);
    const { controller, recoveryView } = createController({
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
    expect(recoveryView()).toEqual(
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
    const key = recoveryQueryKeyFor('aggregate-partial');
    client.setQueryData(key, ['initial']);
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
    client.setQueryData(key, ['initial', 'next-page']);
    expect(await controller.showLinuxDoVerification('同轮翻页', makeRecovery(group1))).toBe(false);
    // Active pull-to-refresh starts a new dismissalGroup with incremented dataUpdateCount (errorUpdateCount still 0) -> allowed once.
    expect(await controller.showLinuxDoVerification('新一轮刷新', makeRecovery(group2))).toBe(true);
  });

  it('waits for a user agent before checking a trusted post-challenge document', async () => {
    vi.useFakeTimers();
    const events = captureDiagnosticEvents();
    const { controller, key, panel, resume } = await startChallengeRecovery('missing-agent');
    const page = {
      documentKey: 'https://linux.do/latest:1',
      status: 'logged-in',
      hasChallengeMarker: false,
      hasSessionInitialization: true
    };
    controller.handleLinuxDoMessage(linuxDoWebViewMessage('https://linux.do', page), key);
    await vi.advanceTimersByTimeAsync(0);

    const parsed = events.find((event) => event.phase === 'parse');
    expect(parsed).toMatchObject({ messageRecognized: true, pageStatus: 'logged-in', userAgentSource: 'unknown' });
    expect(parsed).not.toHaveProperty('userAgentHash');
    expectNoCalls({ commit: panel.commitUserAgent, probe: egressMocks.start, resume });

    sendWebViewPage(controller, key, { ...page, userAgent: 'reported-agent' });
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.commitUserAgent).toHaveBeenCalledWith('reported-agent');
    expectCalledOnce({ probe: egressMocks.start, resume });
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
