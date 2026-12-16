import { fireEvent, render, waitFor, within } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import type { TestInstance } from 'test-renderer';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { getNativeAnimatedStyle } from '../nativeHostMocks';
import { SafeAreaFrameContext, SafeAreaInsetsContext } from 'react-native-safe-area-context';

jest.mock('@shopify/flash-list', () =>
  require('../flashListMock').createFlashListMock({
    hooks: 'state',
    includeMappingHelper: (value: string) => value,
    renderTarget: 'Cell'
  })
);

import capabilitiesRegistry from '../../contracts/capabilities.json';
import type { AppCapabilityId } from '../../contracts/capabilities';
import { visualScenarioCatalog, VisualScenarioView } from './catalog';
import { dataVisualScenarios } from './scenarios/data/manifest';
import { feedVisualScenarios } from './scenarios/feed/manifest';
import { libraryVisualScenarios } from './scenarios/library/manifest';
import { moreVisualScenarios } from './scenarios/more/manifest';
import { navVisualScenarios } from './scenarios/nav/manifest';
import { notificationVisualScenarios } from './scenarios/notifications/manifest';
import { searchVisualScenarios } from './scenarios/search/manifest';
import { userVisualScenarios } from './scenarios/user/manifest';
import type { VisualScenarioDefinition } from './types';
import { VisualGalleryApp } from '../../../dev/visual-gallery/VisualGalleryApp';
import { layoutEvent } from '../../helpers/nativeEvents';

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

  it('classifies exactly the App capabilities declared in the capability registry', () => {
    const expected = [...(capabilitiesRegistry.app as readonly AppCapabilityId[])].sort();
    expect(expected.length).toBeGreaterThan(0);
    expect([...new Set(visualScenarioCatalog.flatMap((scenario) => scenario.capabilityIds))].sort()).toEqual(expected);
  });

  it('shows the linux.do latest banner in the feed selection and paging scenarios', async () => {
    const id = 'feed.source.new-topics';
    expect(visualScenarioCatalog.find((scene) => scene.id === id)?.capabilityIds).toEqual(
      expect.arrayContaining(['FEED-02', 'FEED-04'])
    );
    const view = await render(
      <GestureHandlerRootView>
        <VisualScenarioView id={id} />
      </GestureHandlerRootView>
    );
    await fireEvent(view.getByTestId('feed-outcome-data-linuxdo-latest', { includeHiddenElements: true }), 'load');
    expect(view.getByRole('button', { name: '查看 5 个新帖' })).toBeVisible();
  });

  it.each([
    ['nav.exit-hint', '再返回一次即可退出阅坛'],
    ['write.upload.retry-dialog', '已核对，重新上传']
  ])('reaches the populated preview of %s', async (id, label) => {
    const view = await render(
      <GestureHandlerRootView>
        <VisualScenarioView id={id} />
      </GestureHandlerRootView>
    );
    expect(await view.findByText(label)).toBeVisible();
  });

  it('shows an inline emoji and keeps a technical identifier readable in the title preview', async () => {
    const view = await render(
      <GestureHandlerRootView>
        <VisualScenarioView id="nav.topic-entry.emoji" />
      </GestureHandlerRootView>
    );
    expect(view.getByLabelText(':smile:')).toBeVisible();
    expect(view.getByText(/redis:key:value/)).toBeVisible();
  });

  it('uses unique stable scenario and capability ids', () => {
    const ids = visualScenarioCatalog.map((scenario) => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const scenario of visualScenarioCatalog) {
      expect(scenario.id).toMatch(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/);
      expect(scenario.capabilityIds.length).toBeGreaterThan(0);
      expect(scenario.capabilityIds.every((id) => /^[A-Z]+-\d{2}$/.test(id))).toBe(true);
    }
  });

  it('keeps data background semantics non-visual and the system picker device-only', () => {
    expect(Array.from(new Set(dataVisualScenarios.flatMap(({ capabilityIds }) => capabilityIds))).sort()).toEqual([
      'DATA-01',
      'DATA-02',
      'DATA-03'
    ]);
    expect(dataVisualScenarios.find(({ id }) => id === 'data.reader.persistence')?.kind).toBe('non-visual');
    expect(dataVisualScenarios.find(({ id }) => id === 'data.reader.migration')?.kind).toBe('non-visual');
    expect(dataVisualScenarios.find(({ id }) => id === 'data.backup.system-picker')?.kind).toBe('device-only');
  });

  it('classifies every Library capability with stable ids', () => {
    expect(Array.from(new Set(libraryVisualScenarios.flatMap(({ capabilityIds }) => capabilityIds))).sort()).toEqual([
      'LIBRARY-01',
      'LIBRARY-02',
      'LIBRARY-03'
    ]);
    expect(libraryVisualScenarios.every(({ id }) => id.startsWith('library.'))).toBe(true);
    expect(libraryVisualScenarios.every(({ kind }) => kind === 'rendered')).toBe(true);
  });

  it('classifies every More capability and keeps system UI out of rendered scenes', () => {
    expect(Array.from(new Set(moreVisualScenarios.flatMap(({ capabilityIds }) => capabilityIds))).sort()).toEqual([
      'MORE-01',
      'MORE-02',
      'MORE-03',
      'MORE-04',
      'MORE-05'
    ]);
    expect(moreVisualScenarios.every(({ id }) => id.startsWith('more.'))).toBe(true);
    expect(moreVisualScenarios.find(({ id }) => id === 'more.update.system-installer')?.kind).toBe('device-only');
    expect(moreVisualScenarios.find(({ id }) => id === 'more.sources.talkback-drag')?.kind).toBe('device-only');
  });

  it('classifies every assigned content surface capability with unique ids', () => {
    const contentSurfaceScenarios: readonly VisualScenarioDefinition[] = [
      ...navVisualScenarios,
      ...feedVisualScenarios,
      ...searchVisualScenarios,
      ...userVisualScenarios,
      ...notificationVisualScenarios
    ];
    const expected = [
      'FEED-01',
      'FEED-02',
      'FEED-03',
      'FEED-04',
      'NAV-01',
      'NAV-02',
      'NAV-03',
      'NOTIFY-01',
      'NOTIFY-02',
      'NOTIFY-03',
      'SEARCH-01',
      'SEARCH-02',
      'SEARCH-03',
      'SEARCH-04',
      'USER-01',
      'USER-02'
    ];
    const actual = Array.from(new Set(contentSurfaceScenarios.flatMap(({ capabilityIds }) => capabilityIds))).sort();
    const ids = contentSurfaceScenarios.map(({ id }) => id);

    expect(actual).toEqual(expected);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(
    visualScenarioCatalog
      .filter(({ kind }) => kind === 'rendered')
      .flatMap(({ id }) => (['light', 'dark'] as const).map((theme) => ({ id, theme })))
  )('renders $id in the $theme theme', async ({ id, theme }) => {
    const view = await render(
      <GestureHandlerRootView>
        <VisualScenarioView appearance={{ theme }} id={id} />
      </GestureHandlerRootView>
    );
    if (id.startsWith('write.composer.')) {
      const panel = view.getByTestId('composer-bottom-sheet');
      if (id.includes('.yaohuo.')) {
        await fireEvent(view.getByTestId('composer-bottom-sheet-content'), 'layout', layoutEvent(390, 320));
      }
      await waitFor(() => expect(getNativeAnimatedStyle(panel).opacity).toBe(1));
      expect(within(panel).getByTestId('structured-composer-webview')).toBeOnTheScreen();
    } else {
      // This gallery wrapper has no text of its own. Portal content also belongs to the scenario.
      const visibleText = view.queryAllByText(/\S/).find((text) => {
        for (let node: TestInstance | null = text; node; node = node.parent) {
          if (StyleSheet.flatten(node.props.style)?.opacity === 0) return false;
        }
        return true;
      });
      expect(visibleText).toBeVisible();
    }
  });

  it.each(['search.aggregate.partial', 'user.profile.long'])(
    'keeps %s dates stable across capture days',
    async (id) => {
      const clock = jest.spyOn(Date, 'now');
      try {
        for (const day of ['2026-09-17T12:00:00Z', '2026-10-17T12:00:00Z']) {
          clock.mockReturnValue(Date.parse(day));
          const view = await render(
            <GestureHandlerRootView>
              <VisualScenarioView id={id} />
            </GestureHandlerRootView>
          );
          expect(view.getAllByText('2026-08-29').length).toBeGreaterThan(0);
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
