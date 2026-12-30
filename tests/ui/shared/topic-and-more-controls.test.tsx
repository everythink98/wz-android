import { nativeHostMocks } from '../nativeHostMocks';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { onlineManager, QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor } from '../render';
import React from 'react';
import { Dimensions, StyleSheet, View } from 'react-native';
import { morePanelFixture } from '../more/morePanelFixture';
import { AppearancePanel } from '@/features/more/components/AppearancePanel';
import { ReadingSettingsScreen } from '@/features/more/ReadingSettingsScreen';
import { AppButton } from '@/ui/controls/ButtonControls';
import { NavigationBackdropProvider, NavigationBackdropTarget, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import { localReaderFontCatalog, useEffectiveReaderFontSettings } from '@/ui/theme/useReaderFonts';
import { createQueryTestWrapper, QueryTestWrapper } from '../QueryTestWrapper';
import {
  downloadableReaderFonts,
  downloadReaderFont,
  listLocalReaderFonts,
  pickLocalReaderFont,
  prepareLocalReaderFont,
  type ReaderFontDownloadProgress
} from '@/platform/storage/readerFonts';

jest.mock('@/platform/storage/readerFonts', () => ({
  ...jest.requireActual<typeof import('@/platform/storage/readerFonts')>('@/platform/storage/readerFonts'),
  downloadReaderFont: jest.fn(),
  listLocalReaderFonts: jest.fn(),
  pickLocalReaderFont: jest.fn(),
  prepareLocalReaderFont: jest.fn()
}));

jest.mock('@react-native-community/slider', () => {
  const ReactModule = require('react') as typeof React;
  const { View } = require('react-native') as typeof import('react-native');
  return {
    __esModule: true,
    default: (props: Record<string, unknown>) => ReactModule.createElement(View, props)
  };
});

const { readerData, styles, theme } = morePanelFixture();

const appearanceProps = { settings: readerData.settings, showSettingsPanel: true, styles, theme };
const font = downloadableReaderFonts.find((entry) => entry.name === 'Inter')!;

function measureFontMenu(x: number, y: number, width: number, height: number) {
  return jest
    .spyOn(nativeHostMocks.view, 'measureInWindow')
    .mockImplementation((callback) => callback(x, y, width, height));
}

function renderAppearance(onUpdateSettings: jest.Mock, wrapper = QueryTestWrapper) {
  return render(<AppearancePanel {...appearanceProps} onUpdateSettings={onUpdateSettings} />, { wrapper });
}

function pendingFontDownload() {
  const installed = { family: font.family, name: font.name };
  const result = Promise.withResolvers<typeof installed>();
  const subscription = Promise.withResolvers<(event: ReaderFontDownloadProgress) => void>();
  const download = jest.mocked(downloadReaderFont).mockImplementationOnce((_font, onProgress) => {
    subscription.resolve(onProgress);
    return result.promise;
  });
  return { installed, result, subscription, download };
}

describe('Topic and More controls', () => {
  beforeEach(() => {
    jest.mocked(listLocalReaderFonts).mockReset().mockResolvedValue([]);
  });

  it('switches the shared backdrop without committing its existing publisher or a local glass', async () => {
    const publisherCommits = jest.fn();
    const localGlassCommits = jest.fn();
    const sharedGlassCommits = jest.fn();
    const ExistingScene = React.memo(function ExistingScene() {
      return (
        <>
          <React.Profiler id="existing-target" onRender={publisherCommits}>
            <NavigationBackdropTarget active>
              <View />
            </NavigationBackdropTarget>
          </React.Profiler>
          <React.Profiler id="local-glass" onRender={localGlassCommits}>
            <NavigationGlass backdropView={null} variant="control" />
          </React.Profiler>
        </>
      );
    });
    function NextScene() {
      const [visible, setVisible] = React.useState(false);
      return (
        <>
          <AppButton label="切换背景" onPress={() => setVisible(true)} />
          {visible ? (
            <NavigationBackdropTarget active>
              <View />
            </NavigationBackdropTarget>
          ) : null}
        </>
      );
    }
    const native = jest.requireActual<typeof import('react-native')>('react-native');
    const findNodeHandle = jest.spyOn(native, 'findNodeHandle').mockReturnValueOnce(42).mockReturnValueOnce(44);
    try {
      const view = await render(
        <NavigationBackdropProvider>
          <ExistingScene />
          <NextScene />
          <React.Profiler id="shared-glass" onRender={sharedGlassCommits}>
            <NavigationGlass />
          </React.Profiler>
        </NavigationBackdropProvider>
      );
      const target = () => view.getByTestId('navigation-glass').props.blurTarget?.current;
      const initial: unknown = target();
      expect(initial).toBeTruthy();
      expect(findNodeHandle).toHaveBeenCalledWith(initial);
      publisherCommits.mockClear();
      localGlassCommits.mockClear();
      sharedGlassCommits.mockClear();

      await fireEvent.press(view.getByRole('button', { name: '切换背景' }));

      expect(target()).toBeTruthy();
      expect(target() === initial).toBe(false);
      expect(findNodeHandle).toHaveBeenCalledWith(target());
      expect({
        publisher: publisherCommits.mock.calls.length,
        localGlass: localGlassCommits.mock.calls.length,
        sharedGlass: sharedGlassCommits.mock.calls.length
      }).toEqual({
        publisher: 0,
        localGlass: 0,
        sharedGlass: 1
      });
    } finally {
      findNodeHandle.mockRestore();
    }
  });

  it('keeps the mounted blur target while its screen is suspended and releases it on removal', async () => {
    const contentReady = Promise.withResolvers<{ default: typeof View }>();
    const DeferredBody = React.lazy(() => contentReady.promise);
    const screen = (state: 'visible' | 'suspended' | 'removed') => (
      <NavigationBackdropProvider>
        <React.Suspense fallback={<View testID="covered-screen" />}>
          {state !== 'removed' && (
            <NavigationBackdropTarget active={state === 'visible'}>
              {state === 'suspended' ? <DeferredBody /> : <View />}
            </NavigationBackdropTarget>
          )}
        </React.Suspense>
        <NavigationGlass />
      </NavigationBackdropProvider>
    );
    const view = await render(screen('visible'));
    const currentTarget = () => view.getByTestId('navigation-glass').props.blurTarget?.current;
    const target: unknown = currentTarget();
    expect(target).toBeTruthy();
    await view.rerender(screen('suspended'));
    expect(view.getByTestId('covered-screen')).toBeTruthy();
    expect(currentTarget() === target).toBe(true);
    await view.rerender(screen('visible'));
    expect(currentTarget() === target).toBe(true);
    await view.rerender(screen('suspended'));
    await view.rerender(screen('removed'));
    await act(() => contentReady.resolve({ default: View }));
    expect(currentTarget()).toBeUndefined();
  });

  it('retains a mounted backdrop until replacement and clears only the current unmounted target', async () => {
    const content = (firstMounted: boolean, firstActive: boolean, secondMounted: boolean) => (
      <NavigationBackdropProvider>
        {firstMounted ? (
          <NavigationBackdropTarget key="first" active={firstActive}>
            <View />
          </NavigationBackdropTarget>
        ) : null}
        {secondMounted ? (
          <NavigationBackdropTarget key="second" active>
            <View />
          </NavigationBackdropTarget>
        ) : null}
        <NavigationGlass variant="control" />
      </NavigationBackdropProvider>
    );
    const view = await render(content(true, true, false));
    const firstTarget: unknown = view.getByTestId('navigation-glass-control').props.blurTarget?.current;
    expect(firstTarget).toBeTruthy();

    await view.rerender(content(true, false, false));
    expect(view.getByTestId('navigation-glass-control').props.blurTarget?.current === firstTarget).toBe(true);

    await view.rerender(content(true, false, true));
    const secondTarget: unknown = view.getByTestId('navigation-glass-control').props.blurTarget?.current;
    expect(secondTarget).toBeTruthy();
    expect(secondTarget === firstTarget).toBe(false);

    await view.rerender(content(false, false, true));
    expect(view.getByTestId('navigation-glass-control').props.blurTarget?.current === secondTarget).toBe(true);

    await view.rerender(content(false, false, false));
    const fallback = view.getByTestId('navigation-glass-control');
    expect(fallback.props.blurTarget).toBeUndefined();
    expect(StyleSheet.flatten(fallback.props.style).backgroundColor).toBe(theme.surface);
  });

  it('shares imported fonts while offline and handles a canceled picker', async () => {
    const measurement = measureFontMenu(20, 160, 225, 225);
    const family = `WzLocalFont_${'a'.repeat(64)}` as const;
    const localFont = { family, name: '本地阅读字体' };
    const chooseFont = jest.mocked(pickLocalReaderFont);
    chooseFont.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
      jest.mocked(listLocalReaderFonts).mockResolvedValue([localFont]);
      return localFont;
    });
    const onUpdateSettings = jest.fn();
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    const view = await renderAppearance(onUpdateSettings);
    try {
      await fireEvent.press(view.getByTestId('appearance-reading-font-dropdown'));
      await fireEvent.press(await view.findByRole('menuitem', { name: '新增字体' }));
      expect(onUpdateSettings).not.toHaveBeenCalled();
      await fireEvent.press(view.getByTestId('appearance-reading-font-dropdown'));
      await fireEvent.press(await view.findByRole('menuitem', { name: '新增字体' }));
      await waitFor(() => expect(onUpdateSettings).toHaveBeenCalledWith({ fontFamily: family }));
      await fireEvent.press(view.getByTestId('appearance-interface-font-dropdown'));
      await fireEvent.press(await view.findByRole('menuitem', { name: localFont.name }));
      await waitFor(() => expect(onUpdateSettings).toHaveBeenLastCalledWith({ uiFontFamily: family }));
    } finally {
      onlineManager.setOnline(wasOnline);
      measurement.mockRestore();
      chooseFont.mockReset();
    }
  });

  it('keeps a prior font picker failure out of the reopened settings panel', async () => {
    const measurement = measureFontMenu(20, 160, 225, 225);
    const operation = Promise.withResolvers<never>();
    const chooseFont = jest.mocked(pickLocalReaderFont).mockReturnValueOnce(operation.promise);
    const update = jest.fn();
    const appearance = (active: boolean) => (
      <AppearancePanel {...appearanceProps} showSettingsPanel={active} onUpdateSettings={update} />
    );
    const view = await render(appearance(true), { wrapper: QueryTestWrapper });
    try {
      await fireEvent.press(view.getByTestId('appearance-reading-font-dropdown'));
      await fireEvent.press(await view.findByRole('menuitem', { name: '新增字体' }));
      expect(chooseFont).toHaveBeenCalledTimes(1);
      await view.rerender(appearance(false));
      await view.rerender(appearance(true));
      await act(async () => operation.reject(new Error('上次选择的字体导入失败')));
      expect(view.queryByText('上次选择的字体导入失败')).toBeNull();
    } finally {
      await view.unmount();
      measurement.mockRestore();
      chooseFont.mockReset();
    }
  });

  it('keeps the font menu open across download, installation and selection', async () => {
    const dimensions = jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 360,
      height: 720,
      scale: 3,
      fontScale: 1
    });
    const measurement = measureFontMenu(180, 160, 164, 48);
    const { installed, result, subscription, download } = pendingFontDownload();
    const onUpdateSettings = jest.fn();
    const wasOnline = onlineManager.isOnline();
    const appearance = (fontFamily = readerData.settings.fontFamily) => (
      <AppearancePanel
        {...appearanceProps}
        settings={{ ...readerData.settings, fontFamily }}
        onUpdateSettings={onUpdateSettings}
      />
    );
    const view = await render(appearance(), { wrapper: QueryTestWrapper });
    try {
      expect(view.getByLabelText('界面字体，思源黑体')).toBeTruthy();
      await fireEvent.press(view.getByLabelText('阅读字体，思源黑体'));
      expect(await view.findByText('Noto Sans SC')).toBeOnTheScreen();
      expect(view.getByRole('menuitem', { name: '思源宋体，安装' })).toBeOnTheScreen();
      await fireEvent.press(view.getByRole('menuitem', { name: 'Inter，安装' }));
      const reportProgress = await subscription.promise;
      const installing = view.getByRole('menuitem', { name: 'Inter，正在连接…', busy: true });
      expect(installing).not.toHaveStyle({ opacity: 0.5 });
      for (const name of ['跟随系统', '新增字体']) {
        const option = view.getByRole('menuitem', { name });
        expect(option).toBeDisabled();
        expect(option).toHaveStyle({ opacity: 0.5 });
      }
      const otherFont = view.getByTestId('appearance-interface-font-dropdown', { includeHiddenElements: true });
      expect(otherFont).toBeDisabled();
      expect(otherFont).toHaveStyle({ opacity: 0.5 });
      const menuID = 'appearance-reading-font-dropdown-menu-view';
      const openMenu = view.getByTestId(menuID);
      const listID = 'appearance-reading-font-dropdown-options';
      const openList = view.getByTestId(listID);
      expect(StyleSheet.flatten(openMenu.props.style)).toMatchObject({
        left: 72,
        top: 214,
        width: 272,
        maxHeight: 400
      });

      await act(async () => reportProgress({ phase: 'downloading', percent: 35 }));
      expect(await view.findByRole('menuitem', { name: 'Inter，下载中 35%', busy: true })).toBeOnTheScreen();
      expect(view.getByTestId('appearance-font-download-progress')).toBeOnTheScreen();
      await act(async () => reportProgress({ phase: 'downloading', percent: 36 }));
      expect(await view.findByRole('menuitem', { name: 'Inter，下载中 36%', busy: true })).toBeOnTheScreen();

      await act(async () => reportProgress({ phase: 'installing' }));
      expect(await view.findByRole('menuitem', { name: 'Inter，正在安装…', busy: true })).toBeOnTheScreen();
      expect(view.getByTestId('appearance-font-installing')).toBeOnTheScreen();
      expect(view.getByTestId(menuID)).toBe(openMenu);
      expect(view.getByTestId(listID)).toBe(openList);
      expect(onUpdateSettings).not.toHaveBeenCalled();
      expect(download).toHaveBeenCalledWith(font, expect.any(Function));
      jest.mocked(listLocalReaderFonts).mockResolvedValue([installed]);
      await act(async () => result.resolve(installed));
      await waitFor(() => expect(onUpdateSettings.mock.calls).toEqual([[{ fontFamily: font.family }]]));
      await view.rerender(appearance(font.family));
      expect(view.getByRole('menuitem', { name: 'Inter', selected: true })).toBeOnTheScreen();
      expect(view.getByTestId(menuID)).toBe(openMenu);
      expect(view.getByTestId(listID)).toBe(openList);

      onlineManager.setOnline(false);
      await fireEvent.press(view.getByRole('button', { name: '关闭阅读字体选择' }));
      await fireEvent.press(view.getByLabelText('界面字体，思源黑体'));
      await fireEvent.press(await view.findByRole('menuitem', { name: 'Inter' }));
      await waitFor(() => expect(onUpdateSettings).toHaveBeenLastCalledWith({ uiFontFamily: font.family }));
      expect(download).toHaveBeenCalledTimes(1);
    } finally {
      onlineManager.setOnline(wasOnline);
      dimensions.mockRestore();
      measurement.mockRestore();
      download.mockReset();
    }
  });

  it.each(['success', 'failure'] as const)(
    'observes the same font download after reading settings is removed and reopened (%s)',
    async (outcome) => {
      const measurement = measureFontMenu(180, 160, 164, 48);
      const { installed, result, subscription, download } = pendingFontDownload();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const onUpdateSettings = jest.fn();
      const page = <ReadingSettingsScreen settings={readerData.settings} onUpdateSettings={onUpdateSettings} />;
      const view = await render(page, { wrapper: createQueryTestWrapper(client) });
      try {
        await fireEvent.press(view.getByLabelText('阅读字体，思源黑体'));
        await fireEvent.press(await view.findByRole('menuitem', { name: 'Inter，安装' }));
        const progress = await subscription.promise;
        await act(async () => progress({ phase: 'downloading', percent: 35 }));
        expect(await view.findByRole('menuitem', { name: 'Inter，下载中 35%', busy: true })).toBeOnTheScreen();

        await view.rerender(<View />);
        await view.rerender(page);
        await fireEvent.press(view.getByLabelText('阅读字体，下载中 35%'));
        expect(await view.findByRole('menuitem', { name: 'Inter，下载中 35%', busy: true })).toBeOnTheScreen();

        if (outcome === 'failure') {
          await act(async () => result.reject(new Error('字体下载失败，请重试。')));
          const retry = await view.findByRole('menuitem', { name: 'Inter，重试' });
          expect(retry).toBeEnabled();
          expect(onUpdateSettings).not.toHaveBeenCalled();
          download.mockResolvedValueOnce(installed);
          await fireEvent.press(retry);
          await waitFor(() => expect(onUpdateSettings).toHaveBeenCalledWith({ fontFamily: font.family }));
          expect(download).toHaveBeenCalledTimes(2);
        } else {
          await act(async () => result.resolve(installed));
          await waitFor(() => expect(view.getByRole('menuitem', { name: 'Inter' })).toBeEnabled());
          expect(onUpdateSettings).not.toHaveBeenCalled();
          expect(download).toHaveBeenCalledTimes(1);
        }
      } finally {
        result.resolve(installed);
        await view.unmount();
        client.clear();
        measurement.mockRestore();
        download.mockReset();
      }
    }
  );

  it('keeps the chosen font after a failed download and allows another tap to retry', async () => {
    const measurement = measureFontMenu(20, 160, 225, 225);
    const download = jest
      .mocked(downloadReaderFont)
      .mockRejectedValueOnce(new Error('字体下载失败，请重试。'))
      .mockResolvedValueOnce({ family: font.family, name: font.name });
    const onUpdateSettings = jest.fn();
    const view = await renderAppearance(onUpdateSettings);
    try {
      await fireEvent.press(view.getByLabelText('阅读字体，思源黑体'));
      await fireEvent.press(await view.findByRole('menuitem', { name: 'Inter，安装' }));
      expect(await view.findByText('字体下载失败，请重试。')).toBeOnTheScreen();
      expect(onUpdateSettings).not.toHaveBeenCalled();
      await fireEvent.press(view.getByRole('menuitem', { name: 'Inter，重试' }));
      await waitFor(() => expect(onUpdateSettings.mock.calls).toEqual([[{ fontFamily: font.family }]]));
      expect(view.queryByText('字体下载失败，请重试。')).toBeNull();
      expect(download).toHaveBeenCalledTimes(2);
    } finally {
      measurement.mockRestore();
      download.mockReset();
    }
  });

  it('keeps a reinstalled font when the earlier registration check finishes late', async () => {
    const measurement = measureFontMenu(20, 160, 225, 44);
    const old = Promise.withResolvers<boolean>();
    const prepare = jest.mocked(prepareLocalReaderFont).mockReturnValueOnce(old.promise);
    const download = jest.mocked(downloadReaderFont).mockResolvedValueOnce({ family: font.family, name: font.name });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const update = jest.fn();
    const saved = { ...readerData.settings, fontFamily: font.family };
    function RestoredAppearance() {
      const settings = useEffectiveReaderFontSettings(saved);
      return <AppearancePanel {...appearanceProps} settings={settings} onUpdateSettings={update} />;
    }
    const view = await render(<RestoredAppearance />, { wrapper: createQueryTestWrapper(client) });
    try {
      await waitFor(() => expect(prepare).toHaveBeenCalledWith(font.family));
      await fireEvent.press(view.getByLabelText('阅读字体，思源黑体'));
      await fireEvent.press(await view.findByRole('menuitem', { name: 'Inter，安装' }));
      await waitFor(() => expect(update).toHaveBeenCalledWith({ fontFamily: font.family }));
      await act(async () => old.resolve(false));
      await waitFor(() => expect(client.isFetching()).toBe(0));
      await view.rerender(<RestoredAppearance />);
      expect(await view.findByLabelText('阅读字体，Inter')).toBeTruthy();
      expect(client.getQueryData(localReaderFontCatalog.queryKey)).toContainEqual({
        family: font.family,
        name: font.name
      });
    } finally {
      old.resolve(false);
      await view.unmount();
      client.clear();
      measurement.mockRestore();
      prepare.mockReset();
      download.mockReset();
    }
  });

  it('offers to reinstall a catalog font that cannot be opened', async () => {
    const measurement = measureFontMenu(20, 160, 225, 44);
    const stored = { family: font.family, name: font.name };
    jest.mocked(listLocalReaderFonts).mockResolvedValue([stored]);
    const prepare = jest.mocked(prepareLocalReaderFont).mockResolvedValueOnce(false);
    const download = jest.mocked(downloadReaderFont).mockResolvedValueOnce(stored);
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
    const onUpdateSettings = jest.fn();
    const view = await renderAppearance(onUpdateSettings, createQueryTestWrapper(client));
    try {
      await fireEvent.press(view.getByLabelText('阅读字体，思源黑体'));
      await fireEvent.press(await view.findByRole('menuitem', { name: 'Inter' }));
      await waitFor(() => expect(prepare).toHaveBeenCalledWith(font.family));
      expect(onUpdateSettings).not.toHaveBeenCalled();
      await fireEvent.press(view.getByLabelText('阅读字体，思源黑体'));
      await fireEvent.press(await view.findByRole('menuitem', { name: 'Inter，安装' }));
      expect(download).toHaveBeenCalledWith(font, expect.any(Function));
      await waitFor(() => expect(onUpdateSettings).toHaveBeenCalledWith({ fontFamily: font.family }));
    } finally {
      measurement.mockRestore();
      prepare.mockReset();
      download.mockReset();
    }
  });

  it('previews font-scale dragging and commits the setting once on completion', async () => {
    const onUpdateSettings = jest.fn();
    const view = await renderAppearance(onUpdateSettings);

    const slider = view.getByTestId('appearance-reading-font-scale-slider');
    await act(async () => slider.props.onValueChange(1.15));
    expect(view.getByText('115%')).toBeTruthy();
    expect(onUpdateSettings).not.toHaveBeenCalled();

    await act(async () => slider.props.onSlidingComplete(1.15));
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ fontScale: 1.15 });

    await fireEvent.press(view.getByLabelText('减小阅读字号'));
    expect(view.getByText('110%')).toBeTruthy();
    expect(onUpdateSettings).toHaveBeenCalledTimes(2);
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ fontScale: 1.1 });
    await act(async () => view.getByTestId('appearance-interface-font-scale-slider').props.onSlidingComplete(0.85));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ uiFontScale: 0.85 });
    expect(view.getByLabelText('阅读字号').props.accessibilityValue.now).toBe(110);
  });

  it.each<['interface' | 'reading', string, 'uiFontScale' | 'fontScale']>([
    ['interface', '界面字号', 'uiFontScale'],
    ['reading', '阅读字号', 'fontScale']
  ])('restores the applied %s font scale when Android cancels dragging', async (kind, label, setting) => {
    const onUpdateSettings = jest.fn();
    const view = await render(
      <AppearancePanel
        {...appearanceProps}
        settings={{ ...readerData.settings, [setting]: 1.05 }}
        onUpdateSettings={onUpdateSettings}
      />,
      { wrapper: QueryTestWrapper }
    );

    const slider = () => view.getByTestId(`appearance-${kind}-font-scale-slider`);
    await act(async () => slider().props.onValueChange(1.15));
    expect(slider().props.accessibilityValue.now).toBe(115);

    await fireEvent(slider(), 'touchCancel');
    expect(onUpdateSettings).not.toHaveBeenCalled();
    expect(slider().props.accessibilityValue.now).toBe(105);

    await fireEvent.press(view.getByLabelText(`减小${label}`));
    expect(onUpdateSettings).toHaveBeenCalledTimes(1);
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ [setting]: 1 });
  });
});
