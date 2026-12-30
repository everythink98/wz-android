import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import { Dimensions, Linking, StyleSheet } from 'react-native';
import type { TestInstance } from 'test-renderer';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { getNativeAnimatedStyle } from '../nativeHostMocks';
import { SafeAreaFrameContext, SafeAreaInsetsContext } from 'react-native-safe-area-context';
import * as SplashScreen from 'expo-splash-screen';
import * as WebBrowser from 'expo-web-browser';
import { expectNoCalls } from '../checks';

jest.unmock('lucide-react-native');

jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(async () => true),
  setOptions: jest.fn(),
  hide: jest.fn()
}));

jest.mock('@shopify/flash-list', () =>
  require('../flashListMock').createFlashListMock({
    renderTarget: 'Cell'
  })
);

import capabilitiesRegistry from '../../contracts/capabilities.json';
import { createTheme } from '@/ui/theme/tokens';
import { visualScenarioCatalog, VisualScenarioView } from './catalog';
import { libraryVisualScenarios } from './scenarios/library/manifest';
import { VisualGalleryApp } from '../../../dev/visual-gallery/VisualGalleryApp';
import { layoutEvent } from '../../helpers/nativeEvents';

function preview(id: string, theme: 'light' | 'dark' = 'light') {
  return (
    <GestureHandlerRootView>
      <VisualScenarioView appearance={{ theme }} id={id} />
    </GestureHandlerRootView>
  );
}

function renderGallery(top = 0, bottom = 0) {
  return render(
    <SafeAreaFrameContext.Provider value={{ x: 0, y: 0, width: 390, height: 844 }}>
      <SafeAreaInsetsContext.Provider value={{ top, right: 0, bottom, left: 0 }}>
        <VisualGalleryApp />
      </SafeAreaInsetsContext.Provider>
    </SafeAreaFrameContext.Provider>
  );
}

describe('visual scenario catalog', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });
  it.each([
    ['account.credentials.saved-summary', ['ACCOUNT-03', 'ACCOUNT-05']],
    ['account.credentials.system-auth', ['ACCOUNT-05']]
  ])('routes %s to credential protection', (id, ids) => {
    expect(visualScenarioCatalog.find((scene) => scene.id === id)?.capabilityIds).toEqual(ids);
  });
  it.each([
    [410, 56, 123],
    [411, 57, 124],
    [420, 58, 126],
    [440, 61, 132]
  ])(
    'renders four square reorder grips inside 48 dp or larger targets at %i dpi (MORE-05)',
    async (dpi, pixels, minimum) => {
      const original = Dimensions.get('window');
      const scale = dpi / 160;
      try {
        Dimensions.set({ window: { ...original, scale } });
        const view = await render(preview('more.sources.mixed'));
        const handles = view.getAllByLabelText(/^拖动排序：/);
        expect(handles).toHaveLength(4);
        for (const handle of handles) {
          const target = StyleSheet.flatten(handle.props.style);
          expect(target.width * scale).toBeGreaterThanOrEqual(minimum);
          expect(target.height * scale).toBeGreaterThanOrEqual(minimum);
          expect(handle.children[0]).toHaveStyle({
            width: '100%',
            height: '100%',
            maxWidth: pixels / scale,
            maxHeight: pixels / scale
          });
        }
      } finally {
        await act(() => Dimensions.set({ window: original }));
      }
    }
  );

  it('opens the exit hint in full screen with automatic splash dismissal', async () => {
    const view = await renderGallery();
    const search = view.getByLabelText('搜索视觉场景');
    expect(search).toBeVisible();
    await fireEvent.changeText(search, 'nav.exit-hint');
    await fireEvent.press(view.getByRole('button', { name: '全屏预览' }));
    const frame = view.getByTestId('visual-frame-nav.exit-hint-light-1-full');
    expect(within(frame).getByText('再返回一次即可退出阅坛')).toBeVisible();
    expect(SplashScreen.preventAutoHideAsync).not.toHaveBeenCalled();
  });

  it('changes the recent search text size when the Gallery font preset changes', async () => {
    const view = await renderGallery();
    await fireEvent.changeText(view.getByLabelText('搜索视觉场景'), 'search.idle.recent');
    await fireEvent(view.getByTestId('search-screen'), 'layout', layoutEvent(390, 700));
    const recentTextSize = () => StyleSheet.flatten(view.getByText('Android 大字号').props.style).fontSize;
    const ordinary = recentTextSize();
    expect(ordinary).toBeGreaterThan(0);
    await fireEvent.press(view.getByRole('button', { name: '140%' }));
    expect(recentTextSize()).toBe(Math.round(ordinary * 1.4));
    await fireEvent.press(view.getByRole('button', { name: '100%' }));
    expect(recentTextSize()).toBe(ordinary);
  });

  it('restores the last explicitly selected scenario when a temporary filter is cleared', async () => {
    const view = await renderGallery();
    const selected = visualScenarioCatalog[1]!.id;
    await fireEvent.press(view.getByText('下一个'));
    expect(view.getByTestId(`visual-frame-${selected}-light-1-controls`)).toBeTruthy();
    const search = view.getByLabelText('搜索视觉场景');
    await fireEvent.changeText(search, 'more.proxy.failed');
    expect(view.getByTestId('visual-frame-more.proxy.failed-light-1-controls')).toBeTruthy();
    await fireEvent.changeText(search, '');
    expect(view.getByTestId(`visual-frame-${selected}-light-1-controls`)).toBeTruthy();
  });

  it('keeps fullscreen portals on the window while only ordinary content consumes vertical safe areas', async () => {
    const view = await renderGallery(48, 24);
    await fireEvent.changeText(view.getByLabelText('搜索视觉场景'), 'notifications.detail.conversation');
    const controlFrame = view.getByTestId('visual-frame-notifications.detail.conversation-light-1-controls');
    expect(controlFrame).toHaveProp('edges', {
      top: 'additive',
      right: 'additive',
      bottom: 'additive',
      left: 'additive'
    });
    const lastMessage = view.getByText('本地会话消息 80：保留上下文，检查草稿编辑与返回。');
    await fireEvent.press(view.getByRole('button', { name: '全屏预览' }));
    const fullFrame = view.getByTestId('visual-frame-notifications.detail.conversation-light-1-full');
    expect(fullFrame).toHaveProp('edges', { top: 'off', right: 'additive', bottom: 'off', left: 'additive' });
    const ordinaryContent = view.getByTestId('visual-scenario-content');
    expect(ordinaryContent).toHaveProp('edges', { top: 'additive', right: 'off', bottom: 'additive', left: 'off' });
    await fireEvent.press(view.getByLabelText('继续编辑私信草稿'));
    expect(view.getByTestId('composer-bottom-sheet-backdrop', { includeHiddenElements: true })).toBeTruthy();
    expect(
      within(ordinaryContent).queryByTestId('composer-bottom-sheet-backdrop', { includeHiddenElements: true })
    ).toBeNull();
    expect(within(ordinaryContent).queryByTestId('composer-bottom-sheet', { includeHiddenElements: true })).toBeNull();
    expect(view.getByText('本地会话消息 80：保留上下文，检查草稿编辑与返回。')).toBe(lastMessage);
  });

  it('shows the linux.do latest banner in the feed selection and paging scenarios', async () => {
    const id = 'feed.source.new-topics';
    expect(visualScenarioCatalog.find((scene) => scene.id === id)?.capabilityIds).toEqual(
      expect.arrayContaining(['FEED-02', 'FEED-04'])
    );
    const view = await render(preview(id));
    await fireEvent(view.getByTestId('feed-outcome-data-linuxdo-latest', { includeHiddenElements: true }), 'load');
    expect(view.getByRole('button', { name: '查看 5 个新帖' })).toBeVisible();
  });

  it('shows an inline emoji and keeps a technical identifier readable in the title preview', async () => {
    const view = await render(preview('nav.topic-entry.emoji'));
    expect(view.getByLabelText(':smile:')).toBeVisible();
    expect(view.getByText(/redis:key:value/)).toBeVisible();
  });

  it('uses unique stable scenario IDs and covers the registered App capabilities', () => {
    expect(new Set(visualScenarioCatalog.map(({ id }) => id)).size).toBe(visualScenarioCatalog.length);
    for (const { id, capabilityIds } of visualScenarioCatalog) {
      expect(id).toMatch(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/);
      expect(capabilityIds.length).toBeGreaterThan(0);
    }
    expect(new Set(visualScenarioCatalog.flatMap(({ capabilityIds }) => capabilityIds))).toEqual(
      new Set(Object.keys(capabilitiesRegistry.app))
    );
  });

  it('keeps library previews rendered and system or background operations out of the gallery', () => {
    expect(libraryVisualScenarios.every(({ kind }) => kind === 'rendered')).toBe(true);
    const kind = (id: string) => visualScenarioCatalog.find((scene) => scene.id === id)?.kind;
    expect(kind('data.reader.persistence')).toBe('non-visual');
    expect(kind('data.reader.migration')).toBe('non-visual');
    expect(kind('data.backup.system-picker')).toBe('device-only');
    expect(kind('more.update.system-installer')).toBe('device-only');
    expect(kind('more.sources.talkback-drag')).toBe('device-only');
  });

  it.each(visualScenarioCatalog.filter((scene) => scene.kind === 'rendered'))(
    'keeps $id visible when switching from light to dark',
    async ({ id }) => {
      const block = (): never => {
        throw new Error('Visual previews cannot access external services');
      };
      const external = {
        fetch: jest.spyOn(globalThis, 'fetch').mockImplementation(block),
        openURL: jest.mocked(Linking.openURL).mockClear(),
        openBrowser: jest.spyOn(WebBrowser, 'openBrowserAsync').mockImplementation(block),
        ...(typeof XMLHttpRequest === 'function' && {
          xhr: jest.spyOn(globalThis, 'XMLHttpRequest').mockImplementation(block)
        }),
        ...(typeof WebSocket === 'function' && {
          socket: jest.spyOn(globalThis, 'WebSocket').mockImplementation(block)
        })
      };
      const view = await render(preview(id));
      for (const theme of ['light', 'dark'] as const) {
        if (theme === 'dark') await view.rerender(preview(id, theme));
        const { ink, muted, primary, accent, danger, surface } = createTheme({ theme });
        if (id.startsWith('write.composer.')) {
          const panel = view.getByTestId('composer-bottom-sheet');
          if (id.includes('.yaohuo.')) {
            await fireEvent(view.getByTestId('composer-bottom-sheet-content'), 'layout', layoutEvent(390, 320));
          }
          await waitFor(() => expect(getNativeAnimatedStyle(panel).opacity).toBe(1));
          expect(panel).toHaveStyle({ backgroundColor: surface });
          expect(within(panel).getByTestId('structured-composer-webview')).toBeOnTheScreen();
          continue;
        }
        if (id === 'nav.exit-hint') expect(await view.findByText('再返回一次即可退出阅坛')).toBeVisible();
        if (id === 'write.upload.retry-dialog') expect(await view.findByText('已核对，重新上传')).toBeVisible();

        // Portal text belongs to the scene too. A blank frame or an unstyled placeholder cannot prove the theme changed.
        const visibleText = view.queryAllByText(/\S/).find((text) => {
          if (![ink, muted, primary, accent, danger].includes(StyleSheet.flatten(text.props.style)?.color))
            return false;
          for (let node: TestInstance | null = text; node; node = node.parent) {
            if (StyleSheet.flatten(node.props.style)?.opacity === 0) return false;
          }
          return true;
        });
        expect(visibleText).toBeVisible();
      }
      await view.unmount();
      expectNoCalls(external);
    }
  );

  it('announces the library records as read and marks favorites only in history', async () => {
    const view = await render(preview('library.history.populated'));
    expect(view.getAllByRole('button', { name: /，已读，.*已收藏/ })).toHaveLength(3);
    await view.rerender(preview('library.favorites.populated'));
    expect(view.getAllByRole('button', { name: /，已读，/ })).toHaveLength(3);
    expect(view.queryByRole('button', { name: /，已读，.*已收藏/ })).toBeNull();
    await view.rerender(preview('library.sources.disabled'));
    expect(view.queryByRole('button', { name: /，(?:已读|未读)，/ })).toBeNull();
  });

  it('labels aggregate search groups with the visible site names', async () => {
    const view = await render(preview('search.aggregate.data'));
    for (const label of ['V2EX', 'linux.do', 'NodeSeek', '妖火']) {
      const header = view.getByRole('button', { name: `查看 ${label} 全部搜索结果` });
      expect(within(header).getByText(label)).toBeVisible();
    }
  });

  it.each(['search.aggregate.partial', 'user.profile.long'])(
    'keeps %s dates stable across capture days',
    async (id) => {
      const clock = jest.spyOn(Date, 'now');
      try {
        for (const day of ['2026-09-17T12:00:00Z', '2026-10-17T12:00:00Z']) {
          clock.mockReturnValue(Date.parse(day));
          const view = await render(preview(id));
          const title = id === 'user.profile.long' ? /^用户发布的主题 \d+/ : /^\w+ Android 搜索结果 \d+/;
          for (const card of view.getAllByRole('button', { name: title })) {
            expect(within(card).getByText('2026-08-29')).toBeVisible();
          }
          await view.unmount();
        }
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('applies the gallery safe area once around the embedded proxy management screen', async () => {
    const view = await render(
      <GestureHandlerRootView>
        <SafeAreaInsetsContext.Provider value={{ top: 32, right: 0, bottom: 24, left: 0 }}>
          <VisualScenarioView id="more.proxy.failed" insetContent />
        </SafeAreaInsetsContext.Provider>
      </GestureHandlerRootView>
    );
    expect(view.getByText('管理代理')).toBeTruthy();
    expect(view.getByTestId('visual-scenario-content')).toHaveProp('edges', {
      top: 'additive',
      right: 'off',
      bottom: 'additive',
      left: 'off'
    });
    expect(view.getByTestId('network-proxy-settings')).toHaveStyle({ paddingTop: 0, paddingBottom: 0 });
  });
});
