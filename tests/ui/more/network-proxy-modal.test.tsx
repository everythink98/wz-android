import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '../render';
import React from 'react';
import { StyleSheet } from 'react-native';
import { AppDialog } from '@/ui/controls/appDialog';
import { AppDialogHost } from '@/ui/controls/AppDialogHost';
import * as KeyboardController from 'react-native-keyboard-controller';
import { createEmptyNetworkProxyState, type NetworkProxyProfile } from '@/platform/network/networkProxy';
import { morePanelFixture } from './morePanelFixture';
import { NetworkProxyScreen } from '@/features/more/components/NetworkProxyScreen';
import { createTheme } from '@/ui/theme/tokens';
import { expectTexts } from '../checks';
import { capturePress } from '../../helpers/nativeEvents';

let mockBottomInset = 0;
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: mockBottomInset, left: 0 })
}));

const { styles, theme } = morePanelFixture();
const primaryProfile: NetworkProxyProfile = {
  id: 'proxy-primary',
  name: '公司代理',
  protocol: 'socks5',
  host: '10.0.0.2',
  port: 1080,
  username: 'alice',
  password: 'secret'
};
const backupProfile: NetworkProxyProfile = {
  id: 'proxy-backup',
  name: '备用代理',
  protocol: 'http',
  host: 'proxy.example.com',
  port: 8080
};

function proxyScreen(overrides: Partial<React.ComponentProps<typeof NetworkProxyScreen>> = {}) {
  const props: React.ComponentProps<typeof NetworkProxyScreen> = {
    applyError: '',
    applyStatus: 'idle',
    proxyState: createEmptyNetworkProxyState(),
    styles,
    theme,
    active: true,
    onClose: jest.fn(),
    onDeleteProfile: jest.fn(async () => undefined),
    onSelectProfile: jest.fn(async () => undefined),
    onUpsertProfile: jest.fn(async () => undefined),
    ...overrides
  };
  return <NetworkProxyScreen {...props} />;
}

async function enterProxy(view: Awaited<ReturnType<typeof render>>, name: string, host = '127.0.0.1', port = '1080') {
  await fireEvent.press(view.getByText('添加代理'));
  await fireEvent.changeText(view.getByLabelText('名称'), name);
  await fireEvent.changeText(view.getByLabelText('服务器'), host);
  await fireEvent.changeText(view.getByLabelText('端口'), port);
}

afterEach(() => {
  mockBottomInset = 0;
  jest.restoreAllMocks();
});

describe('Network proxy settings', () => {
  it('allows tapping the current profile to retry a failed application', async () => {
    const onSelectProfile = jest.fn<React.ComponentProps<typeof NetworkProxyScreen>['onSelectProfile']>(
      async () => undefined
    );
    const view = await render(
      proxyScreen({
        applyStatus: 'failed',
        applyError: '代理应用失败',
        proxyState: { enabled: true, activeId: primaryProfile.id, profiles: [primaryProfile] },
        onSelectProfile
      })
    );
    expect(view.getByText('代理异常')).toBeTruthy();
    await fireEvent.press(view.getByText(primaryProfile.name));
    expect(onSelectProfile).toHaveBeenCalledWith(primaryProfile.id);
  });

  it.each(['light', 'dark'] as const)('matches the %s page background throughout its transition', async (mode) => {
    const theme = createTheme({ theme: mode });
    const view = await render(proxyScreen({ theme }));
    expect(view.root?.queryAll((node) => String(node.type) === 'Modal' && node.props.visible)).toHaveLength(0);
    expect(StyleSheet.flatten(view.getByTestId('network-proxy-settings').props.style).backgroundColor).toBe(
      theme.background
    );
  });

  it('shows field errors and does not save an empty proxy profile', async () => {
    const onUpsertProfile = jest.fn(async (_profile: NetworkProxyProfile) => undefined);
    const view = await render(proxyScreen({ onUpsertProfile }));

    await fireEvent.press(view.getByText('添加代理'));
    await fireEvent.press(view.getByLabelText('确定'));

    expectTexts(view, '请填写名称', '请填写服务器', '端口必须是 1-65535');
    expect(onUpsertProfile).not.toHaveBeenCalled();
  });

  it.each([
    ['2001:', '2001:db8::1'],
    ['::::', '::'],
    ['[2001:::1]', '[::1]'],
    ['1234:5678', '::ffff:192.0.2.1']
  ])('rejects malformed IPv6 %s under the installed React Native URL implementation', async (invalid, valid) => {
    const originalURL = globalThis.URL;
    globalThis.URL = jest.requireActual<{ URL: typeof URL }>('react-native/Libraries/Blob/URL').URL;
    try {
      const onUpsertProfile = jest.fn(async (_profile: NetworkProxyProfile) => undefined);
      const view = await render(proxyScreen({ onUpsertProfile }));
      await fireEvent.press(view.getByText('添加代理'));
      await fireEvent.changeText(view.getByLabelText('名称'), 'IPv6 代理');
      await fireEvent.changeText(view.getByLabelText('端口'), '1080');
      await fireEvent.changeText(view.getByLabelText('服务器'), invalid);
      await fireEvent.press(view.getByLabelText('确定'));
      expect(onUpsertProfile).not.toHaveBeenCalled();
      expect(view.getByText('服务器只填 IP 或域名')).toBeTruthy();

      await fireEvent.changeText(view.getByLabelText('服务器'), valid);
      await fireEvent.press(view.getByLabelText('确定'));
      expect(onUpsertProfile).toHaveBeenCalledTimes(1);
      expect(onUpsertProfile).toHaveBeenCalledWith(expect.objectContaining({ host: valid, port: 1080 }));
    } finally {
      globalThis.URL = originalURL;
    }
  });

  it('keeps a valid draft editable after saving the proxy profile fails', async () => {
    const onUpsertProfile = jest.fn(async (_profile: NetworkProxyProfile) => {
      throw new Error('代理保存失败');
    });
    const tree = (active: boolean) => (
      <>
        {proxyScreen({ active, onUpsertProfile })}
        <AppDialogHost />
      </>
    );
    const view = await render(tree(true));

    await enterProxy(view, '公司代理');
    await fireEvent.changeText(view.getByLabelText('密码'), ' ');
    await fireEvent.press(view.getByLabelText('确定'));

    expect(await view.findByText('代理保存失败')).toBeTruthy();
    expect(view.getByText('服务器代理')).toBeTruthy();
    await fireEvent.press(view.getByText('知道了'));
    expect(onUpsertProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        name: '公司代理',
        protocol: 'socks5',
        host: '127.0.0.1',
        port: 1080,
        password: ' '
      })
    );
    expect(view.getByLabelText('名称').props.value).toBe('公司代理');
    expect(view.getByLabelText('服务器').props.value).toBe('127.0.0.1');
    expect(view.getByLabelText('端口').props.value).toBe('1080');
    expect(view.getByLabelText('密码').props.value).toBe(' ');
    expect(view.getByLabelText('确定').props.accessibilityState.disabled).toBe(false);
    const firstProfile = onUpsertProfile.mock.calls[0]![0];
    await fireEvent.changeText(view.getByLabelText('端口'), '1081');
    await fireEvent.press(view.getByLabelText('确定'));
    expect(onUpsertProfile.mock.calls[1]![0]).toEqual({ ...firstProfile, port: 1081 });
    expect(await view.findByText('代理保存失败')).toBeTruthy();
    await view.rerender(tree(false));
    expect(view.queryByTestId('app-dialog')).toBeNull();
  });

  it.each(['success', 'failure'] as const)(
    'ignores an old save %s after route blur closes the proxy modal and a new draft opens',
    async (outcome) => {
      const saving = Promise.withResolvers<void>();
      const onUpsertProfile = jest.fn<(_profile: NetworkProxyProfile) => Promise<void>>(() => saving.promise);
      const alert = jest.spyOn(AppDialog, 'show').mockImplementation(() => undefined);
      const view = await render(proxyScreen({ onUpsertProfile }));

      await enterProxy(view, '旧表单');
      await fireEvent.press(view.getByLabelText('确定'));
      expect(onUpsertProfile).toHaveBeenCalledTimes(1);

      await view.rerender(proxyScreen({ active: false, onUpsertProfile }));
      await view.rerender(proxyScreen({ active: true, onUpsertProfile }));
      await fireEvent.press(view.getByText('添加代理'));
      await fireEvent.changeText(view.getByLabelText('名称'), '新表单草稿');
      await act(async () => {
        if (outcome === 'success') saving.resolve();
        else saving.reject(new Error('旧保存失败'));
        await Promise.resolve();
      });

      expect(view.getByLabelText('名称').props.value).toBe('新表单草稿');
      expect(view.getByLabelText('确定').props.accessibilityState.disabled).toBe(false);
      expect(alert).not.toHaveBeenCalled();
      expect(onUpsertProfile).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['reopen', 'edit'])('ignores an outdated proxy confirmation after %s on the same page', async (action) => {
    const onUpsertProfile = jest.fn(async (_profile: NetworkProxyProfile) => undefined);
    const view = await render(proxyScreen({ onUpsertProfile }));
    await enterProxy(view, '旧表单');
    const stale = capturePress(view.getByLabelText('确定'));
    const oldInput = view.getByLabelText('名称').props.onChangeText;
    if (action === 'reopen') {
      await fireEvent.press(view.getByLabelText('关闭代理编辑'));
      await enterProxy(view, '新表单');
    }
    await act(async () => {
      oldInput(action === 'edit' ? '新表单' : '过期输入');
      stale();
    });
    expect(onUpsertProfile).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('确定'));
    expect(onUpsertProfile).toHaveBeenCalledWith(expect.objectContaining({ name: '新表单' }));
  });

  it('keeps a reopened proxy save busy when the previous route session finishes saving', async () => {
    const oldSave = Promise.withResolvers<void>();
    const currentSave = Promise.withResolvers<void>();
    const onUpsertProfile = jest
      .fn<(_profile: NetworkProxyProfile) => Promise<void>>()
      .mockImplementationOnce(() => oldSave.promise)
      .mockImplementation(() => currentSave.promise);
    const view = await render(proxyScreen({ onUpsertProfile }));
    try {
      await enterProxy(view, '旧表单');
      await fireEvent.press(view.getByLabelText('确定'));

      await view.rerender(proxyScreen({ active: false, onUpsertProfile }));
      await view.rerender(proxyScreen({ active: true, onUpsertProfile }));
      await enterProxy(view, '本次表单', '127.0.0.2', '8080');
      await fireEvent.press(view.getByLabelText('确定'));
      expect(onUpsertProfile).toHaveBeenCalledTimes(2);

      await act(async () => oldSave.resolve());
      const name = view.getByLabelText('名称');
      expect(name.props.value).toBe('本次表单');
      expect(name).toBeDisabled();
      expect(view.getByRole('radio', { name: '类型，HTTP' })).toBeDisabled();
      const saving = view.getByLabelText('保存中');
      expect(saving.props.accessibilityState.disabled).toBe(true);
      await fireEvent.press(saving);
      expect(onUpsertProfile).toHaveBeenCalledTimes(2);

      await act(async () => currentSave.resolve());
      expect(view.queryByPlaceholderText('名称')).toBeNull();
      await fireEvent.press(view.getByText('添加代理'));
      expect(view.getByLabelText('名称').props.value).toBe('');
      expect(view.getByLabelText('确定').props.accessibilityState.disabled).toBe(false);
    } finally {
      await act(async () => {
        oldSave.resolve();
        currentSave.resolve();
      });
    }
  });

  it.each(['添加代理', '编辑代理'])(
    'keeps the proxy password masked and out of system autofill in %s',
    async (action) => {
      const view = await render(
        proxyScreen({ proxyState: { enabled: false, activeId: primaryProfile.id, profiles: [primaryProfile] } })
      );
      await fireEvent.press(action === '添加代理' ? view.getByText(action) : view.getByLabelText(action));
      const password = view.getByLabelText('密码');

      expect(password.props.secureTextEntry).toBe(true);
      expect(password.props.autoComplete).toBe('off');
      expect(password.props.importantForAutofill).toBe('no');
      expect(password.props.textContentType).toBeUndefined();
      await fireEvent.changeText(password, 'updated-fixture');
      expect(password.props.value).toBe('updated-fixture');
    }
  );

  it('selects and edits existing proxy profiles without losing their identity', async () => {
    const onSelectProfile = jest.fn(async (_id: string) => undefined);
    const onUpsertProfile = jest.fn(async (_profile: NetworkProxyProfile) => undefined);
    const view = await render(
      proxyScreen({
        proxyState: {
          activeId: primaryProfile.id,
          enabled: false,
          profiles: [primaryProfile, backupProfile]
        },
        onSelectProfile,
        onUpsertProfile
      })
    );

    await fireEvent.press(view.getByText('备用代理'));
    await waitFor(() => expect(onSelectProfile).toHaveBeenCalledWith(backupProfile.id));

    await fireEvent.press(view.getAllByLabelText('编辑代理')[1]);
    expect(view.getByText('编辑代理')).toBeTruthy();
    expect(view.getByLabelText('名称').props.value).toBe('备用代理');
    expect(view.getByLabelText('服务器').props.value).toBe('proxy.example.com');
    await fireEvent.changeText(view.getByLabelText('名称'), '家庭代理');
    await fireEvent.press(view.getByLabelText('确定'));

    await waitFor(() =>
      expect(onUpsertProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          id: backupProfile.id,
          name: '家庭代理',
          protocol: 'http',
          host: 'proxy.example.com',
          port: 8080
        })
      )
    );
  });

  it.each([0, 24, 48])(
    'uses Android keyboard height once and releases it with a %s dp system bottom inset',
    async (bottom) => {
      mockBottomInset = bottom;
      const keyboard = { ...KeyboardController.KeyboardController.state(), height: 0, isVisible: false };
      jest.spyOn(KeyboardController, 'useKeyboardState').mockImplementation((select) => select?.(keyboard));
      const view = await render(proxyScreen());

      await fireEvent.press(view.getByText('添加代理'));
      keyboard.height = 240 + bottom;
      keyboard.isVisible = true;
      await view.rerender(proxyScreen());
      expect(StyleSheet.flatten(view.getByTestId('modal-sheet').props.style)).toMatchObject({
        marginBottom: 240,
        flexShrink: 1
      });

      keyboard.isVisible = false;
      await view.rerender(proxyScreen());
      expect(StyleSheet.flatten(view.getByTestId('modal-sheet').props.style).marginBottom).toBeUndefined();
    }
  );

  it('deletes selected profiles only after destructive confirmation', async () => {
    const onDeleteProfile = jest.fn(async (_id: string) => undefined);
    const proxyState = { activeId: primaryProfile.id, enabled: false, profiles: [primaryProfile, backupProfile] };
    const tree = (active: boolean) => (
      <>
        {proxyScreen({ active, proxyState, onDeleteProfile })}
        <AppDialogHost />
      </>
    );
    const view = await render(tree(true));

    expect(view.getByRole('button', { selected: true })).toHaveTextContent(/^公司代理/);
    await fireEvent(view.getByText('备用代理'), 'longPress');
    expect(view.getByRole('button', { selected: true })).toHaveTextContent(/^备用代理/);
    expect(view.getByLabelText('删除选中的代理')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('删除选中的代理'));
    expect(view.getByText('确定删除选中的 1 个代理？')).toBeTruthy();
    await view.rerender(tree(false));
    expect(view.queryByTestId('app-dialog')).toBeNull();
    expect(onDeleteProfile).not.toHaveBeenCalled();

    await view.rerender(tree(true));
    await fireEvent(view.getByText('备用代理'), 'longPress');
    await fireEvent.press(view.getByLabelText('删除选中的代理'));
    await fireEvent.press(view.getByRole('button', { name: '取消' }));
    expect(onDeleteProfile).not.toHaveBeenCalled();
    await fireEvent.press(view.getByLabelText('删除选中的代理'));
    await fireEvent.press(view.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(onDeleteProfile).toHaveBeenCalledWith(backupProfile.id));
    expect(onDeleteProfile).toHaveBeenCalledTimes(1);
  });
});
