import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook as renderNativeHook, waitFor } from '@testing-library/react-native';
import { actStart, actAndWait } from '../../helpers/actAndWait';
import type { ReadGateway } from '@/sources/readGateway';
import type { LinuxDoLevelProfile } from '@/domain/forum/discourseLevel';
import { resolveForumReadPlan } from '@/domain/forum/readPlan';
import { buildDiscourseLevelProfileFromSummary } from '@/sources/discourse/level';
import { useLinuxDoLevel } from '@/features/account/useLinuxDoLevel';
import { useLoginClearCommands } from '@/features/account/useLoginClearCommands';
import { useNodeSeekLoginPanel } from '@/features/account/useNodeSeekLoginPanel';
import { currentAppRoute, isAccountCenterFocused, navigationRef } from '@/app/appNavigation';
import { createListenerSet } from '@/domain/shared/listenerSet';
import type { SiteSessionState } from '@/domain/session/siteSessionState';
import { appQueryClient, forumQueryKeys } from '@/platform/query/serverState';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import type { ReadRecovery } from '../../../src/forum/readRecovery';
import { QueryTestWrapper } from '../QueryTestWrapper';
import { createLoggedInSession } from '../../helpers/accountSessions';
import { webViewMessage } from '../../helpers/nativeEvents';
import { expectCalledOnce } from '../checks';

const ref = <T,>(current: T) => ({ current });
const currentCheck = () => true;
const loggedInSession: SiteSessionState = createLoggedInSession('nodeseek', {
  cookieSummary: ['session'],
  currentUser: {
    source: 'nodeseek',
    id: '42',
    username: 'alice',
    url: 'https://www.nodeseek.com/people/alice'
  }
});

function linuxDoCloudflareError(message = 'linux.do 需要完成 Cloudflare 验证') {
  return Object.assign(new Error(message), {
    source: 'linuxdo',
    reason: 'cloudflare'
  });
}

const mockManagedLinuxDoLevelProfile = jest.fn<ReadGateway['getLinuxDoLevelProfile']>();
const confirmedLevelPlan = resolveForumReadPlan('linuxdo', 'level', true, {
  source: 'linuxdo',
  authenticated: true,
  identityKey: 'linuxdo:alice',
  identityTrust: 'confirmed',
  sourceEnabled: true,
  sessionTransitionPending: false,
  sessionEpoch: 0
});
const pendingLevelPlan = resolveForumReadPlan('linuxdo', 'level', true);

type ControllerProps = Parameters<typeof useLinuxDoLevel>[0] &
  Parameters<typeof useNodeSeekLoginPanel>[0] &
  Parameters<typeof useLoginClearCommands>[0];
type ControllerOverrides = Partial<Omit<ControllerProps, 'readGateway'>> & {
  readGateway?: Partial<ControllerProps['readGateway']>;
};

async function renderAccountController(overrides: ControllerOverrides = {}) {
  const baseProps: ControllerProps = {
    isAccountCenterFocused: () => true,
    subscribeNavigation: () => () => {},
    forumVerificationActive: false,
    showConnectVerification: () => false,
    reconcileAccount: async () => ({ status: 'same', session: createLoggedInSession('linuxdo') }),
    clearLoginState: jest.fn(async () => true),
    commitNodeSeekWebViewUserAgent: jest.fn(),
    linuxDoLevelPlan: confirmedLevelPlan,
    nodeSeekPanelGeneration: 7,
    notify: jest.fn(),
    onLoginWebViewFailure: jest.fn(),
    reconcileAccountStatus: jest.fn<ControllerProps['reconcileAccountStatus']>(async () => ({
      status: 'same',
      session: loggedInSession
    })),
    resetLinuxDoLevelState: jest.fn(),
    resetLinuxDoWebView: jest.fn(),
    showLinuxDoVerification: jest.fn<(message?: string, recovery?: ReadRecovery) => void>(),
    readGateway: {
      getLinuxDoLevelProfile: mockManagedLinuxDoLevelProfile,
      getReadPlan: () => overrides.linuxDoLevelPlan ?? confirmedLevelPlan
    },
    webViewRef: ref({
      reload: jest.fn(),
      stopLoading: jest.fn()
    }) as never
  };
  const hook = await renderNativeHook(
    () => {
      const props = {
        ...baseProps,
        ...overrides,
        readGateway: { ...baseProps.readGateway, ...overrides.readGateway }
      };
      return { ...useLinuxDoLevel(props).level, ...useNodeSeekLoginPanel(props), ...useLoginClearCommands(props) };
    },
    { wrapper: QueryTestWrapper }
  );
  return { hook };
}

function levelChallenge() {
  const getLevelProfile = jest
    .fn<ReadGateway['getLinuxDoLevelProfile']>()
    .mockRejectedValueOnce(linuxDoCloudflareError());
  const showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
  const overrides: ControllerOverrides = {
    showLinuxDoVerification,
    readGateway: { getLinuxDoLevelProfile: getLevelProfile }
  };
  return { getLevelProfile, showLinuxDoVerification, overrides };
}

function levelNavigation() {
  const { subscribe, notify } = createListenerSet();
  const ready = jest.spyOn(navigationRef, 'isReady').mockReturnValue(true);
  const home = { key: 'account', name: 'more' } as const;
  const route = jest.spyOn(navigationRef, 'getCurrentRoute').mockReturnValue(home);
  const options = {
    subscribeNavigation: subscribe,
    isAccountCenterFocused
  };
  return {
    options,
    async navigate(action: 'stay' | 'away' | 'roundtrip' | 'leaveMore') {
      if (action === 'stay') return;
      await act(async () => {
        route.mockReturnValue(
          action === 'leaveMore' ? { key: 'feed', name: 'feed' } : { key: 'network-settings', name: 'NetworkSettings' }
        );
        expect(currentAppRoute().screen === 'more').toBe(action !== 'leaveMore');
        expect(isAccountCenterFocused()).toBe(false);
        notify();
        if (action === 'roundtrip') {
          route.mockReturnValue(home);
          notify();
        }
      });
    },
    restore() {
      route.mockRestore();
      ready.mockRestore();
    }
  };
}

describe('account workflows with canonical identity reconciliation', () => {
  beforeEach(() => {
    appQueryClient.clear();
    jest.clearAllMocks();
    mockManagedLinuxDoLevelProfile.mockReset();
  });

  it('refreshes cached linux.do levels through ReadGateway and preserves them during failure and retry', async () => {
    const profile = { username: 'alice' } as LinuxDoLevelProfile;
    const updatedProfile = { ...profile, currentLevel: 2, fetchedAt: '2026-10-13T00:00:00.000Z' };
    const failedRefresh = Promise.withResolvers<LinuxDoLevelProfile>();
    const notify = jest.fn();
    const getLevelProfile = jest
      .fn<ReadGateway['getLinuxDoLevelProfile']>()
      .mockResolvedValueOnce(profile)
      .mockImplementationOnce(() => failedRefresh.promise)
      .mockResolvedValueOnce(updatedProfile);
    const { hook } = await renderAccountController({
      notify,
      readGateway: { getLinuxDoLevelProfile: getLevelProfile }
    });

    let refresh!: Promise<boolean>;
    await act(async () => {
      refresh = hook.result.current.refreshLinuxDoLevel();
    });
    await waitFor(() => expect(hook.result.current.linuxDoLevelProfile).toEqual(profile));
    await expect(refresh).resolves.toBe(true);
    expect(getLevelProfile).toHaveBeenCalledWith(
      { source: 'linuxdo', signal: expect.any(Object) },
      { plan: confirmedLevelPlan }
    );
    notify.mockClear();
    await act(async () => {
      refresh = hook.result.current.refreshLinuxDoLevel();
      await expect(hook.result.current.refreshLinuxDoLevel()).resolves.toBe(false);
    });
    await waitFor(() => {
      expect(getLevelProfile).toHaveBeenCalledTimes(2);
      expect(hook.result.current.linuxDoLevelBusy).toBe(true);
    });
    expect(hook.result.current.linuxDoLevelProfile).toEqual(profile);
    await act(async () => failedRefresh.reject(new Error('等级读取失败')));
    await waitFor(() => expect(hook.result.current.linuxDoLevelError).toBe('等级读取失败'));
    await expect(refresh).resolves.toBe(false);
    expect(hook.result.current.linuxDoLevelProfile).toEqual(profile);
    expect(notify).not.toHaveBeenCalled();
    await act(async () => {
      refresh = hook.result.current.refreshLinuxDoLevel();
    });
    await waitFor(() => expect(hook.result.current.linuxDoLevelProfile).toEqual(updatedProfile));
    await expect(refresh).resolves.toBe(true);
    expect(getLevelProfile).toHaveBeenCalledTimes(3);
    expect(hook.result.current.linuxDoLevelError).toBe('');
    expect(notify).toHaveBeenCalledWith('linux.do 等级已更新。');
  });

  it('does not start a linux.do Level read while identity is pending', async () => {
    const getLevelProfile = jest.fn(async () => ({ username: 'alice' }) as LinuxDoLevelProfile);
    const { hook } = await renderAccountController({
      linuxDoLevelPlan: pendingLevelPlan,
      readGateway: { getLinuxDoLevelProfile: getLevelProfile }
    });

    await expect(hook.result.current.refreshLinuxDoLevel()).resolves.toBe(false);
    expect(getLevelProfile).not.toHaveBeenCalled();
    expect(hook.result.current.linuxDoLevelBusy).toBe(false);
  });

  it('surfaces a Connect failure without announcing a refresh of the retained forum activity', async () => {
    const profile = buildDiscourseLevelProfileFromSummary({ username: 'alice', trust_level: 3, days_visited: 42 });
    const connectError = 'Connect 当前登录会话不可用，请重试等级。';
    const getLevelProfile = jest
      .fn<ReadGateway['getLinuxDoLevelProfile']>()
      .mockResolvedValue({ ...profile, connectError });
    const notify = jest.fn();
    const { hook } = await renderAccountController({
      notify,
      readGateway: { getLinuxDoLevelProfile: getLevelProfile }
    });

    const { pending: refresh } = await actStart(() => hook.result.current.refreshLinuxDoLevel());

    await waitFor(() => expect(hook.result.current.linuxDoLevelError).toBe(connectError));
    await expect(refresh).resolves.toBe(false);
    expect(hook.result.current.linuxDoLevelProfile?.activity.daysVisited).toBe(42);
    expect(notify).not.toHaveBeenCalled();
    expect(getLevelProfile).toHaveBeenCalledTimes(1);
  });

  it('resumes the exact active Level Query once after verification', async () => {
    const profile = { username: 'alice' } as LinuxDoLevelProfile;
    const { getLevelProfile, showLinuxDoVerification, overrides } = levelChallenge();
    getLevelProfile.mockResolvedValueOnce(profile);
    const { hook } = await renderAccountController(overrides);

    const { pending: refresh } = await actStart(() => hook.result.current.refreshLinuxDoLevel());
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    await expect(refresh).resolves.toBe(false);
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;

    expect(recovery.queryKey).toEqual(forumQueryKeys.levelProfile(confirmedLevelPlan));
    overrides.linuxDoLevelPlan = pendingLevelPlan;
    await hook.rerender({});
    expect(getLevelProfile).toHaveBeenCalledTimes(1);
    overrides.linuxDoLevelPlan = confirmedLevelPlan;
    await hook.rerender({});
    expect(getLevelProfile).toHaveBeenCalledTimes(1);
    await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));

    expect(getLevelProfile).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(hook.result.current.linuxDoLevelProfile).toEqual(profile));
  });

  it('cancels a Level refresh if the account visit ends before its first render', async () => {
    const navigation = levelNavigation();
    const { getLevelProfile, showLinuxDoVerification, overrides } = levelChallenge();
    try {
      const { hook } = await renderAccountController({ ...navigation.options, ...overrides });
      let refresh!: Promise<boolean>;
      await act(async () => {
        refresh = hook.result.current.refreshLinuxDoLevel();
        await navigation.navigate('roundtrip');
      });
      expect(getLevelProfile).not.toHaveBeenCalled();
      await expect(refresh).resolves.toBe(false);
      expect(showLinuxDoVerification).not.toHaveBeenCalled();
    } finally {
      navigation.restore();
    }
  });

  describe.each(['forum', 'connect', 'handoff'] as const)('Level %s challenge', (stage) => {
    it.each(['stay', 'away', 'roundtrip', 'leaveMore'] as const)(
      'belongs to one account visit (%s)',
      async (action) => {
        const navigation = levelNavigation();
        const pending = Promise.withResolvers<LinuxDoLevelProfile>();
        const getLevelProfile = jest.fn<ReadGateway['getLinuxDoLevelProfile']>();
        if (stage === 'handoff') getLevelProfile.mockRejectedValueOnce(linuxDoCloudflareError());
        getLevelProfile.mockReturnValueOnce(pending.promise);
        const forum = jest.fn<(message?: string, recovery?: ReadRecovery) => void>();
        const connect = jest.fn<(recovery: ReadRecovery) => boolean>(() => true);
        const overrides = {
          ...navigation.options,
          readGateway: { getLinuxDoLevelProfile: getLevelProfile },
          showLinuxDoVerification: forum,
          showConnectVerification: connect,
          forumVerificationActive: false
        };
        const partial = { connectVerificationRequired: true } as LinuxDoLevelProfile;
        try {
          const { hook } = await renderAccountController(overrides);
          const { pending: refresh } = await actStart(() => hook.result.current.refreshLinuxDoLevel());
          await waitFor(() => expect(getLevelProfile).toHaveBeenCalledTimes(1));
          if (stage === 'handoff') {
            await waitFor(() => expect(forum).toHaveBeenCalledTimes(1));
            const recovery = forum.mock.calls[0]![1]!;
            overrides.forumVerificationActive = true;
            await hook.rerender({});
            pending.resolve(partial);
            await actAndWait(() => expect(recovery.resume()).resolves.toBe('completed'));
            expect(connect).not.toHaveBeenCalled();
            expect(recovery.isCurrent()).toBe(false);
            forum.mockClear();
          }
          await navigation.navigate(action);
          overrides.forumVerificationActive = false;
          await hook.rerender({});
          if (stage !== 'handoff') {
            await act(async () => {
              if (stage === 'forum') pending.reject(linuxDoCloudflareError());
              else pending.resolve(partial);
            });
          }
          await expect(refresh).resolves.toBe(false);
          expect(forum).toHaveBeenCalledTimes(action === 'stay' && stage === 'forum' ? 1 : 0);
          expect(connect).toHaveBeenCalledTimes(action === 'stay' && stage !== 'forum' ? 1 : 0);
          expect(getLevelProfile).toHaveBeenCalledTimes(stage === 'handoff' ? 2 : 1);
        } finally {
          navigation.restore();
        }
      }
    );
  });

  it('aborts Level recovery and makes it stale after leaving More', async () => {
    let recoverySignal: AbortSignal | undefined;
    const { getLevelProfile, showLinuxDoVerification, overrides } = levelChallenge();
    getLevelProfile.mockImplementationOnce(async ({ signal }) => {
      recoverySignal = signal;
      return new Promise<LinuxDoLevelProfile>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const { hook } = await renderAccountController(overrides);
    await act(async () => {
      void hook.result.current.refreshLinuxDoLevel();
      await Promise.resolve();
    });
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;

    let resume!: ReturnType<ReadRecovery['resume']>;
    await act(async () => {
      resume = recovery.resume();
      await Promise.resolve();
    });
    await waitFor(() => expect(getLevelProfile).toHaveBeenCalledTimes(2));

    overrides.isAccountCenterFocused = () => false;
    await hook.rerender({});

    await waitFor(() => expect(recoverySignal?.aborted).toBe(true));
    await actAndWait(() => expect(resume).resolves.toBe('stale'));
  });

  it('settles a pending Level command when its controller unmounts', async () => {
    const pending = Promise.withResolvers<LinuxDoLevelProfile>();
    let signal: AbortSignal | undefined;
    const getLevelProfile = jest.fn<ReadGateway['getLinuxDoLevelProfile']>(async (options) => {
      signal = options.signal;
      return pending.promise;
    });
    const { hook } = await renderAccountController({ readGateway: { getLinuxDoLevelProfile: getLevelProfile } });
    const settled = jest.fn();
    await act(async () => void hook.result.current.refreshLinuxDoLevel().then(settled));
    await waitFor(() => expect(getLevelProfile).toHaveBeenCalledTimes(1));
    await actAndWait(() => hook.unmount());
    expect(signal?.aborted).toBe(true);
    expect(settled).toHaveBeenCalledWith(false);
    pending.resolve({ username: 'alice' } as LinuxDoLevelProfile);
  });

  it('uses a separate Connect challenge for a partial profile and only resumes the current level read once', async () => {
    const profile = { username: 'alice' } as LinuxDoLevelProfile;
    const getLevelProfile = jest
      .fn<ReadGateway['getLinuxDoLevelProfile']>()
      .mockResolvedValueOnce({ ...profile, connectError: '需要验证', connectVerificationRequired: true })
      .mockResolvedValueOnce(profile);
    const showConnectVerification = jest.fn<(recovery: ReadRecovery) => boolean>(() => true);
    const main = jest.fn<() => void>();
    const { hook } = await renderAccountController({
      showConnectVerification,
      showLinuxDoVerification: main,
      readGateway: { getLinuxDoLevelProfile: getLevelProfile }
    });
    await act(async () => void hook.result.current.refreshLinuxDoLevel());
    await waitFor(() => expect(showConnectVerification).toHaveBeenCalledTimes(1));
    expect(main).not.toHaveBeenCalled();
    const recovery = showConnectVerification.mock.calls[0]![0];
    await act(async () => {
      await expect(recovery.resume()).resolves.toBe('completed');
      await expect(recovery.resume()).resolves.toBe('stale');
    });
    expect(getLevelProfile).toHaveBeenCalledTimes(2);
  });

  it('retains Level recovery across explicit repeated checks', async () => {
    const profile = { username: 'alice' } as LinuxDoLevelProfile;
    const { getLevelProfile, showLinuxDoVerification, overrides } = levelChallenge();
    getLevelProfile.mockRejectedValueOnce(linuxDoCloudflareError('仍需验证')).mockResolvedValueOnce(profile);
    const { hook } = await renderAccountController(overrides);
    await act(async () => {
      void hook.result.current.refreshLinuxDoLevel();
      await Promise.resolve();
    });
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;

    await act(async () => {
      await expect(recovery.resume()).resolves.toBe('verification-required');
      await expect(recovery.resume()).resolves.toBe('completed');
    });

    expect(getLevelProfile).toHaveBeenCalledTimes(3);
    expect(showLinuxDoVerification).toHaveBeenCalledTimes(1);
  });

  it('releases Level state when verification preparation is rejected', async () => {
    const profile = { username: 'alice' } as LinuxDoLevelProfile;
    const { getLevelProfile, overrides } = levelChallenge();
    getLevelProfile.mockResolvedValueOnce(profile);
    const showLinuxDoVerification = jest.fn<(message?: string, recovery?: ReadRecovery) => Promise<boolean>>(
      async () => false
    );
    const { hook } = await renderAccountController({ ...overrides, showLinuxDoVerification });

    const { pending: first } = await actStart(() => hook.result.current.refreshLinuxDoLevel());
    await actAndWait(() => expect(first).resolves.toBe(false));
    await waitFor(() => expect(showLinuxDoVerification).toHaveBeenCalledTimes(1));
    const recovery = showLinuxDoVerification.mock.calls[0]?.[1] as ReadRecovery;
    await waitFor(() =>
      expect(
        appQueryClient
          .getQueryCache()
          .find({
            queryKey: recovery.queryKey,
            exact: true
          })
          ?.isActive()
      ).toBe(false)
    );

    const { pending: second } = await actStart(() => hook.result.current.refreshLinuxDoLevel());
    await actAndWait(() => expect(second).resolves.toBe(true));
    expect(getLevelProfile).toHaveBeenCalledTimes(2);
  });

  it('commits only the user agent from a same-origin NodeSeek login message', async () => {
    const commitNodeSeekWebViewUserAgent = jest.fn<ControllerProps['commitNodeSeekWebViewUserAgent']>();
    const { hook } = await renderAccountController({ commitNodeSeekWebViewUserAgent });
    const send = (url: string, userAgent: string) =>
      hook.result.current.handleLoginMessage(
        webViewMessage({ type: 'nodeseek-login', cookie: 'PAGE_COOKIE_MUST_BE_IGNORED', userAgent }, url) as never
      );

    await act(() => send('https://challenges.cloudflare.com/frame', 'forged-agent'));
    await act(() => send('https://www.nodeseek.com/signIn.html', 'trusted-agent'));

    expect(commitNodeSeekWebViewUserAgent.mock.calls).toEqual([['trusted-agent']]);
  });

  it.each(['response', 'error'] as const)(
    'ignores a late %s after the NodeSeek check has been retired',
    async (outcome) => {
      const first = Promise.withResolvers<AccountReconcileResult>();
      const reconcileAccountStatus = jest
        .fn<(source: 'nodeseek' | 'yaohuo') => Promise<AccountReconcileResult>>()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ status: 'same', session: loggedInSession });
      const notify = jest.fn();
      const { hook } = await renderAccountController({
        notify,
        reconcileAccountStatus
      });

      let retired = false;
      const oldCheck = hook.result.current.checkNodeSeekAccount(() => !retired);
      retired = true;
      await actAndWait(() =>
        expect(hook.result.current.checkNodeSeekAccount(currentCheck)).resolves.toMatchObject({ status: 'same' })
      );
      if (outcome === 'response') first.resolve({ status: 'changed', session: loggedInSession });
      else first.reject(new Error('old failure'));
      await actAndWait(() => expect(oldCheck).resolves.toMatchObject({ status: 'stale' }));

      expect(notify.mock.calls).toEqual([['已确认 NodeSeek当前账号。']]);
    }
  );

  it('resets linux.do views only after an explicit confirmed native clear', async () => {
    const clearLoginState = jest.fn<ControllerProps['clearLoginState']>(async () => true);
    const resetLinuxDoLevelState = jest.fn();
    const resetLinuxDoWebView = jest.fn();
    const { hook } = await renderAccountController({
      clearLoginState,
      resetLinuxDoLevelState,
      resetLinuxDoWebView
    });

    await actAndWait(() => hook.result.current.clearLinuxDoCookie());

    expect(clearLoginState).toHaveBeenCalledTimes(1);
    expect(clearLoginState).toHaveBeenCalledWith('linuxdo');
    expectCalledOnce({ resetLinuxDoLevelState, resetLinuxDoWebView });
  });

  it('keeps a terminal page failure separate from a later manual account check until navigation restarts', async () => {
    const onLoginWebViewFailure = jest.fn();
    const { hook } = await renderAccountController({ onLoginWebViewFailure });

    await act(() => {
      hook.result.current.recordNodeSeekLoginWebViewState('renderer-gone', 3);
      hook.result.current.recordNodeSeekLoginWebViewState('error', 3);
    });

    expect(onLoginWebViewFailure).toHaveBeenCalledTimes(1);
    expect(onLoginWebViewFailure).toHaveBeenCalledWith('nodeseek', 3, 'renderer_gone');

    await act(async () => {
      await hook.result.current.checkNodeSeekAccount(currentCheck);
      hook.result.current.recordNodeSeekLoginWebViewState('ready', 3);
      hook.result.current.recordNodeSeekLoginWebViewState('error', 3);
    });
    expect(onLoginWebViewFailure).toHaveBeenCalledTimes(1);

    await act(() => {
      hook.result.current.recordNodeSeekLoginWebViewState('start', 3);
      hook.result.current.recordNodeSeekLoginWebViewState('timeout', 3);
    });
    expect(onLoginWebViewFailure).toHaveBeenCalledTimes(2);
    expect(onLoginWebViewFailure).toHaveBeenLastCalledWith('nodeseek', 3, 'timeout');
  });
});
