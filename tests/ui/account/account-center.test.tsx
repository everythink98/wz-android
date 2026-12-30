import {
  createTestSiteSession,
  createLoggedInSession,
  projectTestAccountSessions,
  testAccountUser,
  createSiteSessionStates
} from '../../helpers/accountSessions';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor, within } from '../render';
import { DeviceEventEmitter, Platform, Text } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import { useState, type ComponentProps } from 'react';
import { CredentialVaultError, emptyCredentialSummaries } from '@/platform/storage/credentialVault';
import { morePanelFixture } from '../more/morePanelFixture';
import { AccountCenterPanel } from '@/features/more/components/AccountCenterPanel';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import { expectNoTexts, expectTexts } from '../checks';
import { testForumUser } from '../../helpers/topicFixtures';

const { styles, theme } = morePanelFixture();
const sessions = projectTestAccountSessions(createSiteSessionStates());
const allSessionSources = ['nodeseek', 'linuxdo', 'yaohuo'] as const;

function savedCredentials(site: keyof ReturnType<typeof emptyCredentialSummaries>, protection: 'biometric' | 'device') {
  const credentials = emptyCredentialSummaries();
  credentials[site] = { site, state: 'saved', hasCredential: true, protection };
  return credentials;
}

function panelProps(
  onCommand: ComponentProps<typeof AccountCenterPanel>['onCommand'] = jest.fn<() => void>(),
  credentials = emptyCredentialSummaries()
): ComponentProps<typeof AccountCenterPanel> {
  return {
    active: true,
    credentials,
    enabledSessionSources: allSessionSources,
    nodeSeekUserId: null,
    onCommand,
    onSelectedSiteChange: jest.fn(),
    selectedSite: 'nodeseek',
    sessions,
    siteContent: {},
    statusBusy: false,
    styles,
    theme
  };
}

function InteractiveAccountPanel(props: ComponentProps<typeof AccountCenterPanel>) {
  const [selectedSite, setSelectedSite] = useState(props.selectedSite);
  return <AccountCenterPanel {...props} selectedSite={selectedSite} onSelectedSiteChange={setSelectedSite} />;
}

afterEach(() => {
  jest.restoreAllMocks();
});

type PanelView = Awaited<ReturnType<typeof render>>;

async function openEditor(view: PanelView) {
  await fireEvent.press(view.getByLabelText('站点设置'));
  await fireEvent.press(view.getByText('设置'));
}

async function enterCredentials(view: PanelView, account = 'local-account', password = 'local-password') {
  await fireEvent.changeText(view.getByLabelText('NodeSeek 登录账号'), account);
  await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), password);
}

async function requestCredentialDeletion(view: PanelView) {
  await fireEvent.press(view.getByLabelText('站点设置'));
  await fireEvent.press(view.getByText('管理'));
  await fireEvent.press(view.getByLabelText('删除'));
}

describe('Account center user authentication', () => {
  const credentialPanel = (active: boolean, onCommand: (command: AccountCenterCommand) => Promise<void>) => (
    <AccountCenterPanel {...panelProps(onCommand)} active={active} />
  );

  it('does not let an old credential receipt release a new editor operation', async () => {
    const previous = Promise.withResolvers<void>();
    const current = Promise.withResolvers<void>();
    const onCommand = jest
      .fn<(command: AccountCenterCommand) => Promise<void>>()
      .mockReturnValueOnce(previous.promise)
      .mockReturnValueOnce(current.promise);
    const view = await render(credentialPanel(true, onCommand));
    try {
      await fireEvent.press(view.getByLabelText('站点设置'));
      for (const [index, account] of ['first-account', 'new-account'].entries()) {
        if (index) {
          await view.rerender(credentialPanel(false, onCommand));
          await view.rerender(credentialPanel(true, onCommand));
        }
        await fireEvent.press(view.getByText('设置'));
        await enterCredentials(view, account);
        await fireEvent.press(view.getByLabelText('保存'));
        await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(index + 1));
      }
      await act(async () => previous.resolve());
      expect(view.getByLabelText('保存中').props.accessibilityState.disabled).toBe(true);
      expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe('new-account');
      await act(async () => current.resolve());
      expect(view.queryByLabelText('NodeSeek 登录账号')).toBeNull();
    } finally {
      previous.resolve();
      current.resolve();
      await view.unmount();
    }
  });

  it('retires a biometric fallback confirmation when its credential editor closes', async () => {
    const onCommand = jest
      .fn<(command: AccountCenterCommand) => Promise<void>>()
      .mockRejectedValueOnce(new CredentialVaultError('biometric-unavailable', 'confirmation required'))
      .mockResolvedValue(undefined);
    const dialogs = await render(<AppDialogHost />);
    const alert = jest.spyOn(AppDialog, 'show');
    const view = await render(<AccountCenterPanel {...panelProps(onCommand)} />);
    await openEditor(view);
    await enterCredentials(view);
    await fireEvent.press(view.getByLabelText('保存'));
    await waitFor(() => expect(alert).toHaveBeenCalled());
    const proceed = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '继续保存')?.onPress;
    expect(proceed).toBeDefined();
    expect(dialogs.getByText('继续保存')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('取消'));
    expect(dialogs.queryByTestId('app-dialog')).toBeNull();
    await act(async () => {
      proceed?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    expect(onCommand).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'] as const)(
    'preserves a reopened credential draft when an older save finishes with %s',
    async (outcome) => {
      const saved = Promise.withResolvers<void>();
      const onCommand = jest.fn<(command: AccountCenterCommand) => Promise<void>>(() => saved.promise);
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      const view = await render(credentialPanel(true, onCommand));
      try {
        await openEditor(view);
        await enterCredentials(view, 'first-account', 'first-password');
        await fireEvent.press(view.getByLabelText('保存'));
        await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1));
        await view.rerender(credentialPanel(false, onCommand));
        await view.rerender(credentialPanel(true, onCommand));
        await fireEvent.press(view.getByText('设置'));
        await enterCredentials(view, 'new-account', 'new-password');
        await act(async () => {
          if (outcome === 'success') saved.resolve();
          else saved.reject(new Error('old save failure'));
        });
        expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe('new-account');
        expect(view.getByLabelText('NodeSeek 登录密码').props.value).toBe('new-password');
        expect(alert).not.toHaveBeenCalled();
      } finally {
        saved.resolve();
        await view.unmount();
      }
    }
  );

  it('does not dispatch a credential save after its editor retires before the frame', async () => {
    const onCommand = jest.fn<(command: AccountCenterCommand) => Promise<void>>(async () => undefined);
    const view = await render(<AccountCenterPanel {...panelProps(onCommand)} />);
    await openEditor(view);
    await enterCredentials(view);
    const frames: FrameRequestCallback[] = [];
    const frame = jest.spyOn(global, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    try {
      await fireEvent.press(view.getByLabelText('保存'));
      expect(onCommand).not.toHaveBeenCalled();
      await view.unmount();
      await act(async () => {
        for (const callback of frames.splice(0)) callback(0);
      });
      expect(onCommand).not.toHaveBeenCalled();
    } finally {
      frame.mockRestore();
    }
  });

  it('does not dispatch a destructive credential confirmation after its editor unmounts', async () => {
    const credentials = savedCredentials('nodeseek', 'device');
    const onCommand = jest.fn<(command: AccountCenterCommand) => Promise<void>>(async () => undefined);
    const dialogs = await render(<AppDialogHost />);
    const alert = jest.spyOn(AppDialog, 'show');
    const view = await render(<AccountCenterPanel {...panelProps(onCommand, credentials)} />);
    await requestCredentialDeletion(view);
    const confirm = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '删除')?.onPress;
    expect(confirm).toBeDefined();
    expect(dialogs.getByText('删除已保存登录信息？')).toBeTruthy();
    await view.unmount();
    expect(dialogs.queryByTestId('app-dialog')).toBeNull();
    await act(async () => {
      confirm?.();
    });
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('opens site settings inline and closes them when the account owner changes', async () => {
    const settingsRender = jest.fn(() => <Text>NS 低频设置</Text>);
    const panel = (selectedSite: (typeof allSessionSources)[number]) => (
      <AccountCenterPanel {...panelProps()} selectedSite={selectedSite} siteSettings={{ nodeseek: settingsRender }} />
    );
    const view = await render(panel('nodeseek'));

    expect(settingsRender).not.toHaveBeenCalled();
    expect(view.queryByText('登录信息', { includeHiddenElements: true })).toBeNull();
    expect(view.queryByTestId('account-site-settings-collapsed')).toBeNull();
    await fireEvent.press(view.getByLabelText('站点设置'));
    expect(view.getByLabelText('站点设置').props.accessibilityState.expanded).toBe(true);
    expect(view.queryByTestId('account-site-settings-collapsed')).toBeNull();
    const inlineSettings = within(view.getByTestId('my-account')).getByTestId('account-site-settings');
    const settingsContent = within(inlineSettings).getByText('NS 低频设置');
    expect(within(inlineSettings).getByText('登录信息')).toBeTruthy();
    expect(view.queryByLabelText('关闭NodeSeek站点设置')).toBeNull();
    await fireEvent.press(view.getByLabelText('站点设置'));
    expect(view.getByLabelText('站点设置').props.accessibilityState.expanded).toBe(false);
    expect(view.getByTestId('account-site-settings-collapsed')).toBe(view.getByLabelText('站点设置'));
    expect(view.queryByText('NS 低频设置')).toBeNull();
    expect(view.getByText('NS 低频设置', { includeHiddenElements: true })).toBe(settingsContent);

    await fireEvent.press(view.getByLabelText('站点设置'));
    expect(view.getByText('NS 低频设置')).toBe(settingsContent);
    await view.rerender(panel('linuxdo'));
    expect(view.queryByTestId('account-site-settings-collapsed')).toBeNull();
    expect(view.queryByText('登录信息', { includeHiddenElements: true })).toBeNull();
    expect(view.queryByText('NS 低频设置', { includeHiddenElements: true })).toBeNull();
    const rendersBeforeReturn = settingsRender.mock.calls.length;
    await view.rerender(panel('nodeseek'));
    expect(settingsRender).toHaveBeenCalledTimes(rendersBeforeReturn);
    expect(view.queryByText('登录信息', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByLabelText('站点设置'));
    expect(view.getByText('NS 低频设置')).toBeTruthy();
  });

  it('clears credential drafts across source and user changes while retaining the account card', async () => {
    const accountSessions = (id: string) =>
      projectTestAccountSessions(
        createSiteSessionStates({
          nodeseek: createLoggedInSession('nodeseek', { currentUser: { ...testAccountUser('nodeseek'), id } })
        })
      );
    const panel = (id: string, selectedSite: (typeof allSessionSources)[number] = 'nodeseek') => (
      <AccountCenterPanel
        {...panelProps()}
        selectedSite={selectedSite}
        nodeSeekUserId={Number(id)}
        sessions={accountSessions(id)}
        siteContent={{ nodeseek: <Text>NS 账号内容</Text> }}
      />
    );
    const view = await render(panel('123'));
    await openEditor(view);
    await enterCredentials(view);
    await view.rerender(panel('123', 'linuxdo'));
    expect(view.queryByLabelText('NodeSeek 登录密码', { includeHiddenElements: true })).toBeNull();
    await view.rerender(panel('123', 'nodeseek'));
    await openEditor(view);
    expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe('');
    expect(view.getByLabelText('NodeSeek 登录密码').props.value).toBe('');
    await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), 'another-draft');
    await view.rerender(panel('456'));
    expect(view.queryByLabelText('NodeSeek 登录密码', { includeHiddenElements: true })).toBeNull();
    await openEditor(view);
    expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe('');
    expect(view.getByLabelText('NodeSeek 登录密码').props.value).toBe('');
  });

  it('preserves credential drafts across Android keyboard cycles and clears them when the editor is cancelled', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android');
    const onCommand = jest.fn<() => void>();
    try {
      const view = await render(<AccountCenterPanel {...panelProps(onCommand)} />);
      await openEditor(view);
      for (const label of ['NodeSeek 登录账号', 'NodeSeek 登录密码']) {
        const input = view.getByLabelText(label);
        expect(input.props.autoComplete).toBe('off');
        expect(input.props.importantForAutofill).toBe('no');
      }
      for (let cycle = 0; cycle < 2; cycle += 1) {
        await act(() =>
          DeviceEventEmitter.emit('keyboardDidShow', {
            duration: 250,
            easing: 'keyboard',
            endCoordinates: { height: 300, width: 400, screenX: 0, screenY: 500 }
          })
        );
        await enterCredentials(view, `draft-account-${cycle}`, `draft-password-${cycle}`);
        await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
        expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe(`draft-account-${cycle}`);
        expect(view.getByLabelText('NodeSeek 登录密码').props.value).toBe(`draft-password-${cycle}`);
        expect(view.getByLabelText('NodeSeek 登录密码').props.secureTextEntry).toBe(true);
      }

      await fireEvent.press(view.getByLabelText('取消'));
      expect(view.queryByLabelText('NodeSeek 登录密码')).toBeNull();
      await fireEvent.press(view.getByText('设置'));
      expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe('');
      expect(view.getByLabelText('NodeSeek 登录密码').props.value).toBe('');
      expect(view.getByLabelText('保存').props.accessibilityState.disabled).toBe(true);
      expect(onCommand).not.toHaveBeenCalled();
    } finally {
      await act(() => DeviceEventEmitter.emit('keyboardDidHide', {}));
      platform.restore();
    }
  });

  it('retires the current site logout confirmation if the account changes', async () => {
    const onCommand = jest.fn(async (_command: AccountCenterCommand) => undefined);
    const panel = (id: string) => (
      <AccountCenterPanel
        {...panelProps(onCommand)}
        nodeSeekUserId={Number(id)}
        sessions={projectTestAccountSessions(
          createSiteSessionStates({
            nodeseek: createLoggedInSession('nodeseek', { currentUser: { ...testAccountUser('nodeseek'), id } })
          })
        )}
      />
    );
    const dialogs = await render(<AppDialogHost />);
    const view = await render(panel('42'));
    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(view.getByTestId('account-site-logout'));
    expect(dialogs.getByText('退出 NodeSeek？')).toBeTruthy();
    await view.rerender(panel('45'));
    expect(dialogs.queryByTestId('app-dialog')).toBeNull();
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('routes each site status to the matching account action', async () => {
    const currentUser = {
      ...testForumUser('nodeseek', '42', 'alice'),
      displayName: 'Alice',
      levelLabel: 'Lv2',
      topics: []
    };
    const mixedSessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: createLoggedInSession('nodeseek', { cookieSummary: ['session'], currentUser }),
        linuxdo: createTestSiteSession('linuxdo', { status: 'verification-required', lastError: '需要完成验证' }),
        yaohuo: createTestSiteSession('yaohuo', { status: 'expired', cookieSummary: ['sid'] })
      })
    );
    const credentials = savedCredentials('yaohuo', 'device');
    const onCommand = jest.fn(async (_command: AccountCenterCommand) => undefined);
    const view = await render(
      <>
        <InteractiveAccountPanel {...panelProps(onCommand, credentials)} nodeSeekUserId={42} sessions={mixedSessions} />
        <AppDialogHost />
      </>
    );

    expect(view.getByText('待处理 2 · 已登录 1/3')).toBeTruthy();
    expect(view.getAllByText('Alice')).toHaveLength(1);
    expect(view.getByText('已登录 · Lv2')).toBeTruthy();
    expectNoTexts(view, '站点', '刷新账号');
    expect(view.getByLabelText('刷新账号')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('查看主页'));
    expect(onCommand).toHaveBeenLastCalledWith({ type: 'open-user', user: currentUser });

    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(view.getByTestId('account-site-logout'));
    expect(view.getByRole('header', { name: '退出 NodeSeek？' })).toBeTruthy();
    await fireEvent.press(view.getByTestId('app-dialog-backdrop', { includeHiddenElements: true }));
    expect(onCommand).not.toHaveBeenCalledWith({ type: 'logout-site', site: 'nodeseek' });
    await fireEvent.press(view.getByTestId('account-site-logout'));
    await fireEvent.press(within(view.getByTestId('app-dialog')).getByRole('button', { name: '退出登录' }));
    expect(onCommand).toHaveBeenLastCalledWith({ type: 'logout-site', site: 'nodeseek' });

    await fireEvent.press(view.getByTestId('account-site-linuxdo'));
    expect(view.getByText('暂时无法确认')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('去验证'));
    expect(onCommand).toHaveBeenLastCalledWith({ type: 'open-linuxdo-verification' });

    await fireEvent.press(view.getByTestId('account-site-yaohuo'));
    expect(view.getByText('登录已失效')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('重新登录'));
    expect(onCommand).toHaveBeenLastCalledWith({ type: 'open-login', site: 'yaohuo' });
  });

  it('keeps account checks, manual login, explicit fill and pending logout distinct inside site settings', async () => {
    const signedIn = projectTestAccountSessions(
      createSiteSessionStates({
        linuxdo: createLoggedInSession('linuxdo')
      })
    );
    const credentials = savedCredentials('linuxdo', 'biometric');
    const onCommand = jest.fn<() => void>();
    const panel = (siteSession: typeof signedIn.linuxdo) => (
      <AccountCenterPanel
        {...panelProps(onCommand, credentials)}
        selectedSite="linuxdo"
        sessions={{ ...signedIn, linuxdo: siteSession }}
      />
    );
    const view = await render(panel(signedIn.linuxdo));
    const settings = () => within(view.getByTestId('account-site-settings'));
    await fireEvent.press(view.getByLabelText('站点设置'));
    await view.rerender(panel({ ...signedIn.linuxdo, identityTrust: 'unknown', hasConfirmedAccount: false }));
    expect(settings().getByTestId('account-site-logout')).toBeDisabled();
    expect(settings().getByRole('button', { name: '重新登录' })).toBeEnabled();
    expect(settings().getByRole('button', { name: '填入已保存账号' })).toBeEnabled();
    await fireEvent.press(settings().getByRole('button', { name: '核对当前账号' }));
    await fireEvent.press(settings().getByRole('button', { name: '重新登录' }));
    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(settings().getByRole('button', { name: '填入已保存账号' }));
    await fireEvent.press(view.getByLabelText('站点设置'));

    await view.rerender(panel({ ...signedIn.linuxdo, logoutPending: true, isVerifying: true }));
    const checking = settings().getByRole('button', { name: '核对退出结果' });
    expect(checking).toBeDisabled();
    expect(checking.props.accessibilityState.busy).toBe(true);
    expect(settings().queryByTestId('account-site-logout')).toBeNull();
    await view.rerender(panel({ ...signedIn.linuxdo, logoutPending: true }));
    await fireEvent.press(settings().getByRole('button', { name: '核对退出结果' }));
    expect(onCommand.mock.calls).toEqual([
      [{ type: 'check-site', site: 'linuxdo' }],
      [{ type: 'open-login', site: 'linuxdo' }],
      [{ type: 'open-login-with-fill', site: 'linuxdo' }],
      [{ type: 'check-site', site: 'linuxdo' }]
    ]);
  });

  it('uses the canonical label and explains the confirmed device-encryption fallback', async () => {
    const credentials = savedCredentials('nodeseek', 'biometric');
    const onCommand = jest.fn(async (command: AccountCenterCommand) => {
      if (command.type === 'save-credential' && !command.allowUnprotected) {
        throw new CredentialVaultError(
          'biometric-unavailable',
          '当前设备无法使用用户身份认证，请确认后再使用本机加密保存'
        );
      }
    });
    const alert = jest.spyOn(AppDialog, 'show');
    const view = await render(
      <>
        <AccountCenterPanel {...panelProps(onCommand, credentials)} />
        <AppDialogHost />
      </>
    );
    const save = async () => {
      await fireEvent.press(view.getByLabelText('保存'));
      return within(await view.findByTestId('app-dialog'));
    };

    expect(view.queryByText('已设置 · 用户身份认证')).toBeNull();
    await fireEvent.press(view.getByLabelText('站点设置'));
    expect(view.getByText('已设置 · 用户身份认证')).toBeTruthy();
    await fireEvent.press(view.getByText('管理'));
    await enterCredentials(view);
    const dialog = await save();
    expect(alert).toHaveBeenCalledWith(
      '无法使用用户身份认证',
      '继续后将使用 Android 本机加密保存，但填入时不会再次进行用户身份认证。',
      expect.any(Array),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    await fireEvent.press(dialog.getByRole('button', { name: '取消' }));
    expect(view.queryByTestId('app-dialog')).toBeNull();
    expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe('local-account');
    expect(view.getByLabelText('NodeSeek 登录密码').props.value).toBe('local-password');
    expect(onCommand).toHaveBeenCalledTimes(1);

    const retry = await save();
    expect(onCommand).toHaveBeenCalledTimes(2);
    await fireEvent.press(retry.getByRole('button', { name: '继续保存' }));
    await waitFor(() =>
      expect(onCommand).toHaveBeenLastCalledWith({
        type: 'save-credential',
        site: 'nodeseek',
        account: 'local-account',
        password: 'local-password',
        allowUnprotected: true
      })
    );
  });

  it('deletes saved credentials only after destructive confirmation', async () => {
    const credentials = savedCredentials('nodeseek', 'biometric');
    const onCommand = jest.fn(async (_command: AccountCenterCommand) => undefined);
    const view = await render(
      <>
        <AccountCenterPanel {...panelProps(onCommand, credentials)} />
        <AppDialogHost />
      </>
    );
    const dialog = () => within(view.getByTestId('app-dialog'));

    await requestCredentialDeletion(view);
    expectTexts(view, '删除已保存登录信息？', '只删除保存的账号密码，不会退出当前网站登录。');
    await fireEvent.press(dialog().getByRole('button', { name: '取消' }));
    expect(view.queryByTestId('app-dialog')).toBeNull();
    expect(onCommand).not.toHaveBeenCalled();

    await fireEvent.press(view.getByLabelText('删除'));
    await fireEvent.press(dialog().getByRole('button', { name: '删除' }));
    await waitFor(() => expect(onCommand.mock.calls).toEqual([[{ type: 'delete-credential', site: 'nodeseek' }]]));
  });
});
