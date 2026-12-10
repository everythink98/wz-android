import { projectTestAccountSessions, testAccountUser } from '../../helpers/accountSessions';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor, within } from '../render';
import { Alert, DeviceEventEmitter, Platform, StyleSheet, Text } from 'react-native';
import { Profiler } from 'react';
import { CredentialVaultError, emptyCredentialSummaries } from '@/platform/storage/credentialVault';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { AccountCenterPanel } from '@/features/more/components/AccountCenterPanel';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import { createSiteSessionStates } from '@/domain/session/siteSessionState';
import { createTheme } from '@/ui/theme/tokens';
import { createTestStyles as createStyles } from '../styleFixture';

jest.mock('lucide-react-native', () => ({
  ChevronDown: () => null,
  ChevronRight: () => null,
  ChevronUp: () => null,
  KeyRound: () => null,
  LogIn: () => null,
  LogOut: () => null,
  RefreshCw: () => null,
  Settings2: () => null,
  X: () => null,
  User: () => null
}));

const readerData = createEmptyReaderData();
const theme = createTheme(readerData.settings);
const styles = createStyles(theme, readerData.settings, 800);
const sessions = projectTestAccountSessions(createSiteSessionStates());
const allSessionSources = ['nodeseek', 'linuxdo', 'yaohuo'] as const;

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Account center user authentication', () => {
  const credentialPanel = (active: boolean, onCommand: (command: AccountCenterCommand) => Promise<void>) => (
    <AccountCenterPanel
      credentials={emptyCredentialSummaries()}
      enabledSessionSources={allSessionSources}
      active={active}
      nodeSeekUserId={null}
      sessions={sessions}
      siteContent={{}}
      statusBusy={false}
      styles={styles}
      theme={theme}
      onCommand={onCommand}
    />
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
        await fireEvent.changeText(view.getByLabelText('NodeSeek 登录账号'), account);
        await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), 'local-password');
        await fireEvent.press(view.getByLabelText('保存'));
        await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(index + 1));
      }
      await act(async () => {
        previous.resolve();
      });
      expect(view.getByLabelText('保存中').props.accessibilityState.disabled).toBe(true);
      expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe('new-account');
      await act(async () => {
        current.resolve();
      });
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
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(
      <AccountCenterPanel
        credentials={emptyCredentialSummaries()}
        enabledSessionSources={allSessionSources}
        active
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{}}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={onCommand}
      />
    );
    try {
      await fireEvent.press(view.getByLabelText('站点设置'));
      await fireEvent.press(view.getByText('设置'));
      await fireEvent.changeText(view.getByLabelText('NodeSeek 登录账号'), 'local-account');
      await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), 'local-password');
      await fireEvent.press(view.getByLabelText('保存'));
      await waitFor(() => expect(alert).toHaveBeenCalled());
      const proceed = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '继续保存')?.onPress;
      expect(proceed).toBeDefined();
      await fireEvent.press(view.getByLabelText('取消'));
      await act(async () => {
        proceed?.();
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      });
      expect(onCommand).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
    }
  });

  it.each(['success', 'failure'] as const)(
    'preserves a reopened credential draft when an older save finishes with %s',
    async (outcome) => {
      const saved = Promise.withResolvers<void>();
      const onCommand = jest.fn<(command: AccountCenterCommand) => Promise<void>>(() => saved.promise);
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      const view = await render(credentialPanel(true, onCommand));
      try {
        await fireEvent.press(view.getByLabelText('站点设置'));
        await fireEvent.press(view.getByText('设置'));
        await fireEvent.changeText(view.getByLabelText('NodeSeek 登录账号'), 'first-account');
        await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), 'first-password');
        await fireEvent.press(view.getByLabelText('保存'));
        await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1));
        await view.rerender(credentialPanel(false, onCommand));
        await view.rerender(credentialPanel(true, onCommand));
        await fireEvent.press(view.getByText('设置'));
        await fireEvent.changeText(view.getByLabelText('NodeSeek 登录账号'), 'new-account');
        await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), 'new-password');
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
    const view = await render(
      <AccountCenterPanel
        credentials={emptyCredentialSummaries()}
        enabledSessionSources={allSessionSources}
        active
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{}}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={onCommand}
      />
    );
    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(view.getByText('设置'));
    await fireEvent.changeText(view.getByLabelText('NodeSeek 登录账号'), 'local-account');
    await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), 'local-password');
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
    const credentials = emptyCredentialSummaries();
    credentials.nodeseek = { site: 'nodeseek', state: 'saved', hasCredential: true, protection: 'device' };
    const onCommand = jest.fn<(command: AccountCenterCommand) => Promise<void>>(async () => undefined);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(
      <AccountCenterPanel
        credentials={credentials}
        enabledSessionSources={allSessionSources}
        active
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{}}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={onCommand}
      />
    );
    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(view.getByText('管理'));
    await fireEvent.press(view.getByLabelText('删除'));
    const confirm = alert.mock.calls.at(-1)?.[2]?.find((button) => button.text === '删除')?.onPress;
    expect(confirm).toBeDefined();
    await view.unmount();
    await act(async () => {
      confirm?.();
    });
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('reuses the account card when switching cached content without fading it', async () => {
    const view = await render(
      <AccountCenterPanel
        credentials={emptyCredentialSummaries()}
        enabledSessionSources={allSessionSources}
        active
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{
          nodeseek: <Text>NS 账号内容</Text>,
          linuxdo: <Text>L 账号内容</Text>,
          yaohuo: <Text>妖火账号内容</Text>
        }}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={jest.fn<() => void>()}
      />
    );
    const card = view.getByText('NS 账号内容').parent?.parent?.parent;
    expect(card).toBeTruthy();
    for (const [site, label] of [
      ['linuxdo', 'L 账号内容'],
      ['yaohuo', '妖火账号内容'],
      ['nodeseek', 'NS 账号内容']
    ]) {
      await fireEvent.press(view.getByTestId(`account-site-${site}`));
      expect(view.getByText(label).parent?.parent?.parent).toBe(card);
      for (let node = view.getByText(label).parent; node; node = node.parent) {
        expect(node.props.entering).toBeUndefined();
      }
    }
  });

  it('opens site settings inline and closes them when the account owner changes', async () => {
    const settingsRender = jest.fn(() => <Text>NS 低频设置</Text>);
    const panel = (selectedSite: (typeof allSessionSources)[number]) => (
      <AccountCenterPanel
        credentials={emptyCredentialSummaries()}
        enabledSessionSources={allSessionSources}
        active
        selectedSite={selectedSite}
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{}}
        siteSettings={{ nodeseek: settingsRender }}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={jest.fn<() => void>()}
      />
    );
    const view = await render(panel('nodeseek'));

    expect(settingsRender).not.toHaveBeenCalled();
    expect(view.queryByText('登录信息', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByLabelText('站点设置'));
    expect(view.getByLabelText('站点设置').props.accessibilityState.expanded).toBe(true);
    const inlineSettings = within(view.getByTestId('my-account')).getByTestId('account-site-settings');
    const settingsContent = within(inlineSettings).getByText('NS 低频设置');
    expect(within(inlineSettings).getByText('登录信息')).toBeTruthy();
    expect(view.queryByLabelText('关闭NodeSeek站点设置')).toBeNull();
    await fireEvent.press(view.getByLabelText('站点设置'));
    expect(view.getByLabelText('站点设置').props.accessibilityState.expanded).toBe(false);
    expect(view.queryByText('NS 低频设置')).toBeNull();
    expect(view.getByText('NS 低频设置', { includeHiddenElements: true })).toBe(settingsContent);

    await fireEvent.press(view.getByLabelText('站点设置'));
    expect(view.getByText('NS 低频设置')).toBe(settingsContent);
    await view.rerender(panel('linuxdo'));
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
          nodeseek: {
            site: 'nodeseek',
            status: 'logged-in',
            cookieSummary: [],
            isVerifying: false,
            currentUser: { ...testAccountUser('nodeseek'), id }
          }
        })
      );
    const panel = (id: string, selectedSite: (typeof allSessionSources)[number] = 'nodeseek') => (
      <AccountCenterPanel
        credentials={emptyCredentialSummaries()}
        enabledSessionSources={allSessionSources}
        active
        selectedSite={selectedSite}
        nodeSeekUserId={Number(id)}
        sessions={accountSessions(id)}
        siteContent={{ nodeseek: <Text>NS 账号内容</Text> }}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={jest.fn<() => void>()}
      />
    );
    const view = await render(panel('123'));
    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(view.getByText('设置'));
    await fireEvent.changeText(view.getByLabelText('NodeSeek 登录账号'), 'local-account');
    await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), 'local-password');
    await view.rerender(panel('123', 'linuxdo'));
    expect(view.queryByLabelText('NodeSeek 登录密码', { includeHiddenElements: true })).toBeNull();
    await view.rerender(panel('123', 'nodeseek'));
    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(view.getByText('设置'));
    expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe('');
    expect(view.getByLabelText('NodeSeek 登录密码').props.value).toBe('');
    await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), 'another-draft');
    await view.rerender(panel('456'));
    expect(view.queryByLabelText('NodeSeek 登录密码', { includeHiddenElements: true })).toBeNull();
    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(view.getByText('设置'));
    expect(view.getByLabelText('NodeSeek 登录账号').props.value).toBe('');
    expect(view.getByLabelText('NodeSeek 登录密码').props.value).toBe('');
  });

  it('preserves credential drafts across Android keyboard cycles and clears them when the editor is cancelled', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android');
    const onCommand = jest.fn<() => void>();
    try {
      const view = await render(
        <AccountCenterPanel
          credentials={emptyCredentialSummaries()}
          enabledSessionSources={allSessionSources}
          active
          nodeSeekUserId={null}
          sessions={sessions}
          siteContent={{}}
          statusBusy={false}
          styles={styles}
          theme={theme}
          onCommand={onCommand}
        />
      );
      await fireEvent.press(view.getByLabelText('站点设置'));
      await fireEvent.press(view.getByText('设置'));
      for (let cycle = 0; cycle < 2; cycle += 1) {
        await act(() =>
          DeviceEventEmitter.emit('keyboardDidShow', {
            duration: 250,
            easing: 'keyboard',
            endCoordinates: { height: 300, width: 400, screenX: 0, screenY: 500 }
          })
        );
        await fireEvent.changeText(view.getByLabelText('NodeSeek 登录账号'), `draft-account-${cycle}`);
        await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), `draft-password-${cycle}`);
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

  it('commits a controlled site change once without echoing the selection', async () => {
    const commits = jest.fn();
    const selectionChanges = jest.fn();
    const common = {
      credentials: emptyCredentialSummaries(),
      enabledSessionSources: allSessionSources,
      active: true,
      nodeSeekUserId: null,
      sessions,
      siteContent: {},
      statusBusy: false,
      styles,
      theme,
      onCommand: jest.fn<() => void>(),
      onSelectedSiteChange: selectionChanges
    };
    const panel = (site: (typeof allSessionSources)[number]) => (
      <Profiler id="account" onRender={commits}>
        <AccountCenterPanel {...common} selectedSite={site} />
      </Profiler>
    );
    const view = await render(panel('nodeseek'));
    commits.mockClear();
    for (const site of ['linuxdo', 'yaohuo', 'nodeseek'] as const) {
      await view.rerender(panel(site));
      expect(view.getByTestId(`account-site-${site}`).props.accessibilityState.selected).toBe(true);
    }
    expect(commits).toHaveBeenCalledTimes(3);
    expect(selectionChanges).not.toHaveBeenCalled();
    await fireEvent.press(view.getByTestId('account-site-nodeseek'));
    expect(commits).toHaveBeenCalledTimes(3);
    expect(selectionChanges).not.toHaveBeenCalled();
  });

  it('renders only enabled account sites in user order and fails closed for disabled forced or pending sites', async () => {
    const disabledLinuxContentRender = jest.fn();
    const DisabledLinuxContent = () => {
      disabledLinuxContentRender();
      return <Text>linux.do 专属内容</Text>;
    };
    const view = await render(
      <AccountCenterPanel
        key="forced-disabled"
        credentials={emptyCredentialSummaries()}
        enabledSessionSources={['yaohuo', 'nodeseek']}
        active
        forcedSite="linuxdo"
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{
          linuxdo: <DisabledLinuxContent />,
          yaohuo: <Text>妖火专属内容</Text>
        }}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={jest.fn(async (_command: AccountCenterCommand) => undefined)}
      />
    );

    expect(view.getAllByRole('tab').map((tab) => tab.props.testID)).toEqual([
      'account-site-yaohuo',
      'account-site-nodeseek'
    ]);
    expect(view.getByTestId('account-site-yaohuo').props.accessibilityState.selected).toBe(true);
    expect(view.getByText('妖火专属内容')).toBeTruthy();
    expect(view.queryByText('linux.do 专属内容')).toBeNull();
    expect(disabledLinuxContentRender).not.toHaveBeenCalled();

    await view.rerender(
      <AccountCenterPanel
        key="pending-disabled"
        credentials={emptyCredentialSummaries()}
        enabledSessionSources={['yaohuo', 'nodeseek']}
        active
        pendingFillSite="linuxdo"
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{ yaohuo: <Text>妖火专属内容</Text> }}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={jest.fn(async (_command: AccountCenterCommand) => undefined)}
      />
    );
    expect(view.getByTestId('account-site-yaohuo').props.accessibilityState.selected).toBe(true);
  });

  it('falls back to the first enabled site when the selected site is disabled', async () => {
    const common = {
      credentials: emptyCredentialSummaries(),
      active: true,
      nodeSeekUserId: null,
      sessions,
      siteContent: {},
      statusBusy: false,
      styles,
      theme,
      onCommand: jest.fn(async (_command: AccountCenterCommand) => undefined)
    };
    const view = await render(<AccountCenterPanel {...common} enabledSessionSources={['nodeseek', 'linuxdo']} />);
    await fireEvent.press(view.getByTestId('account-site-linuxdo'));
    expect(view.getByTestId('account-site-linuxdo').props.accessibilityState.selected).toBe(true);

    await view.rerender(<AccountCenterPanel {...common} enabledSessionSources={['yaohuo', 'nodeseek']} />);
    expect(view.getByTestId('account-site-yaohuo').props.accessibilityState.selected).toBe(true);
    expect(view.queryByTestId('account-site-linuxdo')).toBeNull();
  });

  it('shows stable management guidance for an empty enabled account set', async () => {
    const onCommand = jest.fn(async (_command: AccountCenterCommand) => undefined);
    const view = await render(
      <AccountCenterPanel
        credentials={emptyCredentialSummaries()}
        enabledSessionSources={[]}
        active
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{}}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={onCommand}
      />
    );

    expect(view.getByText('尚未启用账号站点')).toBeTruthy();
    expect(view.getByText('请在“内容源”面板启用支持账号的站点。')).toBeTruthy();
    expect(view.queryAllByRole('tab')).toHaveLength(0);
    expect(view.queryByLabelText('刷新账号')).toBeNull();
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('routes each site status to the matching account action', async () => {
    const currentUser = {
      source: 'nodeseek' as const,
      id: '42',
      username: 'alice',
      displayName: 'Alice',
      levelLabel: 'Lv2',
      url: 'https://www.nodeseek.com/space/42',
      topics: []
    };
    const mixedSessions = projectTestAccountSessions(
      createSiteSessionStates({
        nodeseek: {
          site: 'nodeseek',
          status: 'logged-in',
          cookieSummary: ['session'],
          currentUser,
          isVerifying: false
        },
        linuxdo: {
          site: 'linuxdo',
          status: 'verification-required',
          cookieSummary: [],
          isVerifying: false,
          lastError: '需要完成验证'
        },
        yaohuo: {
          site: 'yaohuo',
          status: 'expired',
          cookieSummary: ['sid'],
          isVerifying: false
        }
      })
    );
    const credentials = emptyCredentialSummaries();
    credentials.yaohuo = {
      site: 'yaohuo',
      state: 'saved',
      hasCredential: true,
      protection: 'device'
    };
    const onCommand = jest.fn(async (_command: AccountCenterCommand) => undefined);
    const view = await render(
      <AccountCenterPanel
        credentials={credentials}
        enabledSessionSources={allSessionSources}
        active
        nodeSeekUserId={42}
        sessions={mixedSessions}
        siteContent={{}}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={onCommand}
      />
    );

    expect(view.getByText('待处理 2 · 已登录 1/3')).toBeTruthy();
    expect(view.getAllByText('Alice')).toHaveLength(1);
    expect(view.getByText('已登录 · Lv2')).toBeTruthy();
    expect(view.queryByText('站点')).toBeNull();
    expect(view.queryByText('刷新账号')).toBeNull();
    expect(view.getByLabelText('刷新账号')).toBeTruthy();
    const identityStyle = StyleSheet.flatten(view.getByLabelText('查看主页').props.style);
    expect(identityStyle.paddingTop).toBe(identityStyle.paddingBottom);
    await fireEvent.press(view.getByLabelText('查看主页'));
    expect(onCommand).toHaveBeenLastCalledWith({ type: 'open-user', user: currentUser });

    const logoutAlert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    try {
      await fireEvent.press(view.getByLabelText('站点设置'));
      await fireEvent.press(view.getByTestId('account-site-logout'));
      expect(onCommand).not.toHaveBeenCalledWith({ type: 'logout-site', site: 'nodeseek' });
      await act(async () =>
        logoutAlert.mock.calls[0][2]?.find((button) => button.style === 'destructive')?.onPress?.()
      );
      expect(onCommand).toHaveBeenLastCalledWith({ type: 'logout-site', site: 'nodeseek' });
    } finally {
      logoutAlert.mockRestore();
    }

    await fireEvent.press(view.getByTestId('account-site-linuxdo'));
    expect(view.getByText('本次核对失败，可重试')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('去验证'));
    expect(onCommand).toHaveBeenLastCalledWith({ type: 'open-linuxdo-verification' });

    await fireEvent.press(view.getByTestId('account-site-yaohuo'));
    expect(view.getByText('已失效')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('重新登录'));
    expect(onCommand).toHaveBeenLastCalledWith({ type: 'open-login', site: 'yaohuo' });
  });

  it('keeps account checks, manual login, explicit fill and pending logout distinct inside site settings', async () => {
    const signedIn = projectTestAccountSessions(
      createSiteSessionStates({
        linuxdo: {
          site: 'linuxdo',
          status: 'logged-in',
          currentUser: testAccountUser('linuxdo'),
          cookieSummary: [],
          isVerifying: false
        }
      })
    );
    const credentials = emptyCredentialSummaries();
    credentials.linuxdo = { site: 'linuxdo', state: 'saved', hasCredential: true, protection: 'biometric' };
    const onCommand = jest.fn<() => void>();
    const panel = (siteSession: typeof signedIn.linuxdo) => (
      <AccountCenterPanel
        credentials={credentials}
        enabledSessionSources={allSessionSources}
        active
        selectedSite="linuxdo"
        nodeSeekUserId={null}
        sessions={{ ...signedIn, linuxdo: siteSession }}
        siteContent={{}}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={onCommand}
      />
    );
    const view = await render(panel(signedIn.linuxdo));
    const settings = () => within(view.getByTestId('account-site-settings'));
    await fireEvent.press(view.getByLabelText('站点设置'));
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
    const credentials = emptyCredentialSummaries();
    credentials.nodeseek = {
      site: 'nodeseek',
      state: 'saved',
      hasCredential: true,
      protection: 'biometric'
    };
    const onCommand = jest.fn(async (command: AccountCenterCommand) => {
      if (command.type === 'save-credential' && !command.allowUnprotected) {
        throw new CredentialVaultError(
          'biometric-unavailable',
          '当前设备无法使用用户身份认证，请确认后再使用本机加密保存'
        );
      }
    });
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(
      <AccountCenterPanel
        credentials={credentials}
        enabledSessionSources={allSessionSources}
        active
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{}}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={onCommand}
      />
    );

    expect(view.queryByText('已设置 · 用户身份认证')).toBeNull();
    await fireEvent.press(view.getByLabelText('站点设置'));
    expect(view.getByText('已设置 · 用户身份认证')).toBeTruthy();
    await fireEvent.press(view.getByText('管理'));
    await fireEvent.changeText(view.getByLabelText('NodeSeek 登录账号'), 'local-account');
    await fireEvent.changeText(view.getByLabelText('NodeSeek 登录密码'), 'local-password');
    await fireEvent.press(view.getByLabelText('保存'));

    await waitFor(() => {
      expect(alert).toHaveBeenCalledWith(
        '无法使用用户身份认证',
        '继续后将使用 Android 本机加密保存，但填入时不会再次进行用户身份认证。',
        expect.any(Array)
      );
    });

    const buttons = alert.mock.calls[0]?.[2];
    buttons?.find((button) => button.text === '取消')?.onPress?.();
    expect(onCommand).toHaveBeenCalledTimes(1);

    await act(async () => {
      buttons?.find((button) => button.text === '继续保存')?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await waitFor(() => {
      expect(onCommand).toHaveBeenCalledWith({
        type: 'save-credential',
        site: 'nodeseek',
        account: 'local-account',
        password: 'local-password',
        allowUnprotected: true
      });
    });
  });

  it('disables account refresh while a status refresh is already running', async () => {
    const onCommand = jest.fn(async (_command: AccountCenterCommand) => undefined);
    const view = await render(
      <AccountCenterPanel
        credentials={emptyCredentialSummaries()}
        enabledSessionSources={allSessionSources}
        active
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{}}
        statusBusy
        styles={styles}
        theme={theme}
        onCommand={onCommand}
      />
    );

    expect(view.getByLabelText('刷新中').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('刷新中'));
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('deletes saved credentials only after destructive confirmation', async () => {
    const credentials = emptyCredentialSummaries();
    credentials.nodeseek = {
      site: 'nodeseek',
      state: 'saved',
      hasCredential: true,
      protection: 'biometric'
    };
    const onCommand = jest.fn(async (_command: AccountCenterCommand) => undefined);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const view = await render(
      <AccountCenterPanel
        credentials={credentials}
        enabledSessionSources={allSessionSources}
        active
        nodeSeekUserId={null}
        sessions={sessions}
        siteContent={{}}
        statusBusy={false}
        styles={styles}
        theme={theme}
        onCommand={onCommand}
      />
    );

    await fireEvent.press(view.getByLabelText('站点设置'));
    await fireEvent.press(view.getByText('管理'));
    await fireEvent.press(view.getByLabelText('删除'));
    expect(alert).toHaveBeenCalledWith(
      '删除已保存登录信息？',
      '只删除保存的账号密码，不会退出当前网站登录。',
      expect.any(Array)
    );
    expect(onCommand).not.toHaveBeenCalled();

    const buttons = alert.mock.calls[0]?.[2];
    buttons?.find((button) => button.text === '取消')?.onPress?.();
    expect(onCommand).not.toHaveBeenCalled();
    await act(async () => {
      buttons?.find((button) => button.text === '删除')?.onPress?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(onCommand).toHaveBeenCalledWith({ type: 'delete-credential', site: 'nodeseek' });
    });
  });
});
