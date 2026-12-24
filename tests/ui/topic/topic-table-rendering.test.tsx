import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import * as Clipboard from 'expo-clipboard';
import { RenderHTMLConfigProvider, TRenderEngineProvider } from 'react-native-render-html';
import { StyleSheet, ToastAndroid, View, type StyleProp, type ViewStyle } from 'react-native';
import { compileForumContent, type CompiledForumContentRow } from '@/domain/forum/topicContentSplit';
import { TopicContentBlock } from '@/features/topic/components/TopicContentBlock';
import { TopicSelectionSurface, TopicSelectionRowProvider } from '@/features/topic/selection/TopicSelectionSurface';
import {
  createTopicTableRenderers,
  TopicHorizontalScroll,
  TopicTableRowKeyContext,
  TopicTableScrollProvider,
  TopicTableSemanticBoundary
} from '@/features/topic/rendering/topicTableRenderers';
import { useForumContentWidth } from '@/ui/content/ForumContentWidth';
import {
  TopicSplitDisclosureProvider,
  TopicSplitDisclosureScope,
  topicSemanticRowVisible,
  useTopicSplitDisclosureStore
} from '@/features/topic/rendering/TopicSplitDisclosure';
import { act, fireEvent, render, within } from '../render';
import {
  TopicBodyMediaCoordinatorProvider,
  useTopicSvgPlayback
} from '@/features/topic/media/TopicBodyMediaCoordinator';
import { expectCalledOnce, expectNoCalls } from '../checks';
import { withFakeMediaTimers } from './mediaFixture';

type MockPanGesture = {
  config: Record<string, unknown>;
  handlerTag: number;
  handlers: Record<string, (...args: any[]) => void>;
};

type MockGestureDetectorBinding = {
  child: React.ReactElement<Record<string, unknown>>;
  gesture: MockPanGesture;
};

let mockPanGestures: MockPanGesture[] = [];
let mockNativeGestures: MockPanGesture[] = [];
let mockGestureDetectorBindings: MockGestureDetectorBinding[] = [];
let mockAnimatedReactionRunners: (() => void)[] = [];
let mockNextGestureHandlerTag = 0;
const mockGestureStateManagers = new Map<number, { activate: () => void; fail: () => void }>();
const mockCancelNativeSelection = jest.fn<() => Promise<void>>(() => Promise.resolve());
const mockAnimatedScrollTo = jest.fn();
const mockWithDecay = jest.fn(({ clamp }: { clamp: [number, number]; velocity: number }) => clamp[0]);

beforeEach(() => {
  mockPanGestures = [];
  mockNativeGestures = [];
  mockGestureDetectorBindings = [];
  mockAnimatedReactionRunners = [];
  mockNextGestureHandlerTag = 0;
  mockGestureStateManagers.clear();
  mockCancelNativeSelection.mockClear();
  mockAnimatedScrollTo.mockClear();
  mockWithDecay.mockClear();
});

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(() => Promise.resolve()) }));

jest.mock('react-native', () => {
  const actual = jest.requireActual<typeof import('react-native')>('react-native');
  Object.defineProperty(actual.Platform, 'OS', { configurable: true, value: 'android' });
  return actual;
});

jest.mock('expo-modules-core', () => {
  const ReactModule = require('react') as typeof React;
  const NativeView = require('react-native').View;
  const actual = jest.requireActual<typeof import('expo-modules-core')>('expo-modules-core');
  const NativeSelectionView = ReactModule.forwardRef(function NativeSelectionView(
    props: Record<string, unknown> & { children?: React.ReactNode },
    ref: React.ForwardedRef<{ cancelSelection: () => Promise<void> }>
  ) {
    ReactModule.useImperativeHandle(ref, () => ({ cancelSelection: mockCancelNativeSelection }));
    return ReactModule.createElement(NativeView, props, props.children);
  });
  return {
    ...actual,
    requireNativeViewManager: jest.fn(() => NativeSelectionView)
  };
});

jest.mock('react-native-gesture-handler', () => {
  const ReactModule = require('react') as typeof React;
  const native = (config: Record<string, unknown> = {}) => {
    const gesture: MockPanGesture = {
      config,
      handlerTag: ++mockNextGestureHandlerTag,
      handlers: {}
    };
    mockNativeGestures.push(gesture);
    return gesture;
  };
  const pan = (config: Record<string, unknown> = {}) => {
    const handlers = Object.fromEntries(
      ['onBegin', 'onActivate', 'onDeactivate', 'onTouchesDown', 'onTouchesMove', 'onUpdate']
        .filter((name) => typeof config[name] === 'function')
        .map((name) => [name, config[name]])
    ) as MockPanGesture['handlers'];
    const gesture: MockPanGesture = {
      config,
      handlerTag: ++mockNextGestureHandlerTag,
      handlers
    };
    mockPanGestures.push(gesture);
    return gesture;
  };
  return {
    GestureStateManager: {
      activate: (handlerTag: number) => mockGestureStateManagers.get(handlerTag)?.activate(),
      fail: (handlerTag: number) => mockGestureStateManagers.get(handlerTag)?.fail()
    },
    useNativeGesture: native,
    usePanGesture: pan,
    GestureDetector: ({
      children,
      gesture
    }: {
      children: React.ReactElement<Record<string, unknown>>;
      gesture: MockPanGesture;
    }) => {
      mockGestureDetectorBindings.push({ child: children, gesture });
      const touchHandler = (name: 'onTouchesDown' | 'onTouchesMove') => {
        const handler = gesture.handlers[name];
        return handler
          ? (event: Record<string, unknown>, stateManager: { activate: () => void; fail: () => void }) => {
              mockGestureStateManagers.set(gesture.handlerTag, stateManager);
              handler({ ...event, handlerTag: gesture.handlerTag });
            }
          : undefined;
      };
      return ReactModule.cloneElement(children, {
        ...gesture.handlers,
        gestureConfig: gesture.config,
        onTouchesDown: touchHandler('onTouchesDown'),
        onTouchesMove: touchHandler('onTouchesMove')
      });
    }
  };
});

jest.mock('react-native-reanimated', () => {
  const ReactModule = require('react') as typeof React;
  const Native = require('react-native') as typeof import('react-native');
  const actual = jest.requireActual('react-native-reanimated/mock') as Record<string, any>;
  const sharedValue = <Value,>(initialValue: Value) => {
    let value = initialValue;
    return {
      get value() {
        return value;
      },
      set value(next: Value) {
        value = next;
        mockAnimatedReactionRunners.forEach((run) => run());
      },
      get: () => value,
      set(next: Value) {
        this.value = next;
      }
    };
  };
  const AnimatedScrollView = ReactModule.forwardRef(function AnimatedScrollView(
    props: React.ComponentProps<typeof Native.ScrollView>,
    ref: React.ForwardedRef<import('react-native').ScrollViewInstance>
  ) {
    return ReactModule.createElement(Native.ScrollView, { ...props, ref });
  });
  return require('../reanimatedMock').createReanimatedMock({
    base: 'mock',
    overrides: {
      default: { ...(actual.default || {}), ScrollView: AnimatedScrollView },
      cancelAnimation: jest.fn(),
      makeMutable: sharedValue,
      scrollTo: (...args: unknown[]) => mockAnimatedScrollTo(...args),
      useAnimatedRef: () => ReactModule.useRef(null),
      withDecay: (options: { clamp: [number, number]; velocity: number }) => mockWithDecay(options)
    },
    sharedValue,
    trackAnimatedReactions: {
      register: (run: () => void) => {
        mockAnimatedReactionRunners.push(run);
        return () => {
          mockAnimatedReactionRunners = mockAnimatedReactionRunners.filter((candidate) => candidate !== run);
        };
      }
    },
    useEvent: true
  });
});

jest.mock('react-native-worklets', () => ({
  ...(jest.requireActual('react-native-worklets') as Record<string, unknown>),
  scheduleOnRN: (callback: (...args: unknown[]) => unknown, ...args: unknown[]) => callback(...args)
}));

jest.mock('react-native-render-html', () => ({
  ...jest.requireActual<typeof import('react-native-render-html')>('react-native-render-html'),
  useContentWidth: () => 320
}));

type TestNode = {
  attributes: Record<string, string>;
  children: TestNode[];
  parent?: TestNode;
  tagName: string;
};

const styles = {
  htmlTableFrame: {
    borderColor: '#ddd',
    borderRadius: 8,
    borderWidth: 1,
    overflow: 'hidden' as const
  },
  htmlTableScroll: {},
  htmlTableScrollContent: {}
};

function cell(tagName: 'td' | 'th' = 'td', attributes: Record<string, string> = {}): TestNode {
  return { attributes, children: [], tagName };
}

function table(rows: TestNode[][], attributes: Record<string, string> = {}): TestNode {
  const tableNode: TestNode = { attributes, children: [], tagName: 'table' };
  const tbody: TestNode = { attributes: {}, children: [], parent: tableNode, tagName: 'tbody' };
  tbody.children = rows.map((children) => {
    const row: TestNode = { attributes: {}, children, parent: tbody, tagName: 'tr' };
    children.forEach((child) => {
      child.parent = row;
    });
    return row;
  });
  tableNode.children = [tbody];
  return tableNode;
}

function rendererProps(tnode: TestNode, TDefaultRenderer: React.ComponentType<any>, renderIndex = 0, renderLength = 1) {
  return {
    InternalRenderer: TDefaultRenderer,
    TDefaultRenderer,
    TNodeChildrenRenderer: () => null,
    propsFromParent: {},
    renderIndex,
    renderLength,
    sharedProps: {},
    style: {},
    textProps: {},
    tnode,
    type: 'block',
    viewProps: {}
  };
}

function semanticBoundary(
  child: React.ReactNode,
  {
    columns,
    part = 'only',
    semanticId = 'table-0'
  }: { columns: number; part?: 'only' | 'first' | 'middle' | 'last'; semanticId?: string }
) {
  return (
    <TopicTableSemanticBoundary columns={columns} part={part} semanticId={semanticId}>
      {child}
    </TopicTableSemanticBoundary>
  );
}

function TableScope({ scopeKey = 'opening', children }: { scopeKey?: string; children: React.ReactNode }) {
  return (
    <TopicTableScrollProvider>
      <TopicSplitDisclosureScope scopeKey={scopeKey}>{children}</TopicSplitDisclosureScope>
    </TopicTableScrollProvider>
  );
}

function testTableRenderers(minColumnWidth = 96) {
  const renderers = createTopicTableRenderers({ minColumnWidth, styles });
  return {
    Table: renderers.table as React.ComponentType<any>,
    Td: renderers.td as React.ComponentType<any>,
    Th: renderers.th as React.ComponentType<any>
  };
}

async function renderOverflowTable(semanticId: string, testID?: string) {
  const { Table } = testTableRenderers();
  const source = table([[cell(), cell(), cell(), cell(), cell(), cell()]]);
  const TableDefault = ({ style }: { style?: StyleProp<ViewStyle> }) => <View testID={testID} style={style} />;
  const screen = await render(
    <TableScope>
      {semanticBoundary(<Table {...rendererProps(source, TableDefault)} />, { columns: 6, semanticId })}
    </TableScope>
  );
  return screen.getByTestId('topic-html-table-scroll');
}

function touch(absoluteX: number, absoluteY: number) {
  return { allTouches: [{ absoluteX, absoluteY }], numberOfTouches: 1 };
}

function twoTouches(absoluteX: number, absoluteY: number) {
  return {
    allTouches: [
      { absoluteX, absoluteY },
      { absoluteX: 140, absoluteY: 240 }
    ],
    numberOfTouches: 2
  };
}

function beginDrag(scroll: Parameters<typeof fireEvent>[0], start = touch(100, 200)) {
  const owner = { activate: jest.fn(), fail: jest.fn() };
  scroll.props.onTouchesDown?.(start, owner);
  return { ...owner, move: (event: ReturnType<typeof touch>) => scroll.props.onTouchesMove?.(event, owner) };
}

function CompiledContentFixture({
  html,
  selectable,
  source = 'nodeseek'
}: {
  html: string;
  selectable?: boolean;
  source?: 'linuxdo' | 'nodeseek';
}) {
  const store = useTopicSplitDisclosureStore();
  const blocks = compileForumContent({ html, role: 'opening', source })
    .rows.filter((row) => topicSemanticRowVisible(row, 'opening', store))
    .filter((row) => row.type !== 'poll' && row.type !== 'quote')
    .map((row) => <TopicContentBlock key={row.keySuffix} contentWidth={320} row={row} selectable={selectable} />);
  return (
    <TopicSplitDisclosureProvider value={store}>
      <TableScope>
        <TRenderEngineProvider>
          <RenderHTMLConfigProvider>{blocks}</RenderHTMLConfigProvider>
        </TRenderEngineProvider>
      </TableScope>
    </TopicSplitDisclosureProvider>
  );
}

describe('native topic structured rendering', () => {
  it('keeps generated list markers out of the selectable text-owner fingerprint', async () => {
    const screen = await render(<CompiledContentFixture html="<ul><li>正文</li></ul>" />);

    expect(screen.getByText('正文')).toBeTruthy();
    expect(screen.getByText('•').props.selectable).not.toBe(true);
  });

  it('renders route-owned tabs and copies the complete styled terminal owner', async () => {
    const copy = jest.mocked(Clipboard.setStringAsync);
    copy.mockClear();
    const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => undefined);
    const html =
      '<forum-terminal-report>' +
      '<forum-terminal-tab title="Overview"><div class="forum-terminal-code">overview</div></forum-terminal-tab>' +
      '<forum-terminal-tab title="Benchmark"><div class="forum-terminal-code"><span style="color: #22c55e; background-color: #111827">benchmark result</span><br>complete line</div></forum-terminal-tab>' +
      '</forum-terminal-report>';
    const screen = await render(<CompiledContentFixture html={html} />);

    expect(screen.getByText('overview')).toBeTruthy();
    expect(screen.queryByText('benchmark result')).toBeNull();
    await fireEvent.press(screen.getByRole('tab', { name: 'Benchmark' }));
    expect(screen.queryByText('overview')).toBeNull();
    expect(StyleSheet.flatten(screen.getByText('benchmark result').props.style)).toMatchObject({
      backgroundColor: '#111827',
      color: '#22c55e'
    });

    await fireEvent.press(screen.getByRole('button', { name: '复制完整代码' }));
    expect(copy).toHaveBeenCalledWith('benchmark result\ncomplete line');
    expect(toast).toHaveBeenCalledWith('代码已复制', ToastAndroid.SHORT);
    expect(screen.getByRole('button', { name: '复制完整代码' }).props.hitSlop).toEqual(12);
    toast.mockRestore();
  });

  it('exposes one complete code frame and reports copy failure', async () => {
    const copy = jest.mocked(Clipboard.setStringAsync);
    copy.mockClear();
    copy.mockRejectedValueOnce(new Error('clipboard unavailable'));
    const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => undefined);
    const sourceText = Array.from({ length: 180 }, (_, index) => `line-${index + 1}:${'x'.repeat(80)}`).join('\n');
    const screen = await render(<CompiledContentFixture html={`<pre>${sourceText}</pre>`} source="linuxdo" />);

    expect(screen.getAllByTestId('topic-code-frame')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '复制完整代码' })).toHaveLength(1);
    expect(StyleSheet.flatten(screen.getByRole('button', { name: '复制完整代码' }).props.style)).toMatchObject({
      minHeight: 48,
      minWidth: 48
    });
    await fireEvent.press(screen.getByRole('button', { name: '复制完整代码' }));
    expect(copy).toHaveBeenCalledWith(sourceText);
    expect(toast).toHaveBeenCalledWith('复制失败', ToastAndroid.SHORT);
    toast.mockRestore();
  });

  type RendererInput = { tnode: TestNode; style?: StyleProp<ViewStyle> };
  function tableLayout({
    minColumnWidth,
    cellStyle = {},
    renderContent,
    cellId = (node) => 'cell-' + node.attributes.id
  }: {
    minColumnWidth?: number;
    cellStyle?: ViewStyle;
    renderContent?: (node: TestNode) => React.ReactNode;
    cellId?: (node: TestNode) => string;
  } = {}) {
    const { Table, Td, Th } = testTableRenderers(minColumnWidth);
    const CellDefault = ({ style, tnode }: RendererInput) => (
      <View testID={cellId(tnode)} style={style}>
        {renderContent?.(tnode)}
      </View>
    );
    const TableDefault = ({ style, tnode }: RendererInput) => (
      <View testID={tnode.attributes.id ? 'table-' + tnode.attributes.id : 'table'} style={style}>
        {tnode.children[0]?.children.flatMap((row) =>
          row.children.map((node, index, cells) => {
            const Cell = node.tagName === 'th' ? Th : Td;
            const props = rendererProps(node, CellDefault, index, cells.length);
            return <Cell key={node.attributes.id ?? index} {...props} style={cellStyle} />;
          })
        )}
      </View>
    );
    return function renderTable(source: TestNode, layout?: Parameters<typeof semanticBoundary>[1]) {
      const body = <Table {...rendererProps(source, TableDefault)} />;
      return layout ? semanticBoundary(body, layout) : body;
    };
  }

  function styleOf(screen: Awaited<ReturnType<typeof render>>, id: string) {
    return StyleSheet.flatten(screen.getByTestId(id).props.style);
  }

  it('fills narrow NodeSeek tables and honors colspan', async () => {
    const layout = tableLayout();
    const threeColumns = table(
      [[cell('th', { id: 'three-a' }), cell('td', { id: 'three-b' }), cell('td', { id: 'three-c' })]],
      { id: 'three' }
    );
    const twoColumns = table(
      [[cell('td', { id: 'two-a' }), cell('td', { id: 'two-b' })], [cell('td', { colspan: '2', id: 'two-wide' })]],
      { id: 'two' }
    );
    const wide = cell('th', { id: 'inferred-wide', colspan: '3' });
    wide.children.push(table([[cell('td', { colspan: '80' })]]));
    const inferred = table([[wide, cell('td', { id: 'inferred-end' })]], { id: 'inferred' });

    const screen = await render(
      <TableScope>
        {layout(threeColumns, { columns: 3, semanticId: 'three' })}
        {layout(twoColumns, { columns: 2, semanticId: 'two' })}
        {layout(inferred)}
      </TableScope>
    );

    expect(styleOf(screen, 'table-three')).toMatchObject({ width: 320 });
    expect(styleOf(screen, 'cell-three-a')).toMatchObject({
      flexBasis: 320 / 3,
      width: 320 / 3
    });
    expect(styleOf(screen, 'cell-two-a')).toMatchObject({ width: 160 });
    expect(styleOf(screen, 'cell-two-wide')).toMatchObject({ width: 320 });
    expect(styleOf(screen, 'table-inferred')).toMatchObject({ width: 384 });
    expect(styleOf(screen, 'cell-inferred-wide')).toMatchObject({ width: 288 });
    expect(styleOf(screen, 'cell-inferred-end')).toMatchObject({
      borderBottomWidth: 0,
      width: 96
    });
  });

  it('keeps media inside an equally sized table cell', async () => {
    const source = table([[cell('td', { id: 'label' }), cell('td', { id: 'media' })]]);
    const ContentWidthProbe = ({ testID }: { testID: string }) => (
      <View testID={testID} style={{ width: useForumContentWidth() }} />
    );
    const layout = tableLayout({
      cellStyle: { borderRightWidth: 1, paddingHorizontal: 10 },
      renderContent: (node) => node.attributes.id === 'media' && <ContentWidthProbe testID="table-media" />
    });
    const screen = await render(
      <TableScope>
        <ContentWidthProbe testID="outside-table-media" />
        {layout(source, { columns: 2 })}
      </TableScope>
    );

    expect(styleOf(screen, 'table')).toMatchObject({ width: 320 });
    expect(styleOf(screen, 'cell-label')).toMatchObject({ width: 160 });
    expect(styleOf(screen, 'cell-media')).toMatchObject({ width: 160 });
    expect(styleOf(screen, 'table-media')).toMatchObject({ width: 140 });
    expect(styleOf(screen, 'outside-table-media')).toMatchObject({ width: 320 });
  });

  it('gives the table perimeter a single stroke owner', async () => {
    const layout = tableLayout();
    const source = table([
      [cell('td', { id: 'top-left' }), cell('td', { id: 'top-right' })],
      [cell('td', { id: 'bottom-left' }), cell('td', { id: 'bottom-right' })]
    ]);
    const fixture = (part: 'only' | 'first') => (
      <TableScope>{layout(source, { columns: 2, part, semanticId: 'single-stroke' })}</TableScope>
    );

    const screen = await render(fixture('only'));
    expect(styleOf(screen, 'cell-top-left')?.borderBottomWidth).not.toBe(0);
    expect(styleOf(screen, 'cell-bottom-left')).toMatchObject({
      borderBottomWidth: 0
    });
    expect(styleOf(screen, 'cell-bottom-right')).toMatchObject({
      borderBottomWidth: 0,
      borderRightWidth: 0
    });

    await screen.rerender(fixture('first'));
    expect(styleOf(screen, 'cell-bottom-left')?.borderBottomWidth).not.toBe(0);
  });

  it('scales minimum columns and bounds hostile colspan to 80 columns', async () => {
    const first = cell('td', { colspan: '80' });
    const source = table([[first, cell('td', { colspan: '80' })]]);
    const layout = tableLayout({
      minColumnWidth: 120,
      cellId: (node) => (node === first ? 'first-cell' : 'last-cell')
    });
    const fixture = (columns: number) => <TableScope>{layout(source, { columns })}</TableScope>;
    const screen = await render(fixture(80));

    expect(styleOf(screen, 'table')).toMatchObject({ width: 80 * 120 });
    expect(styleOf(screen, 'first-cell')).toMatchObject({ width: 79 * 120 });
    expect(styleOf(screen, 'last-cell')).toMatchObject({ width: 120 });
    expect(screen.getByTestId('topic-html-table-scroll').props).toMatchObject({
      accessibilityHint: '横向滑动查看更多',
      scrollEnabled: false
    });
    await screen.rerender(fixture(3));
    expect(styleOf(screen, 'first-cell')).toMatchObject({ width: 240 });
    expect(styleOf(screen, 'last-cell')).toMatchObject({ width: 120 });
  });

  it.each(['release', 'cancel', 'unmount', 'recycle'] as const)(
    'pauses SVG playback while a wide table drag is held until %s',
    (end) =>
      withFakeMediaTimers(async () => {
        const select = jest.fn();
        function Candidate() {
          const playback = useTopicSvgPlayback();
          React.useLayoutEffect(() => playback?.register({ distance: () => 0, select }), [playback]);
          return null;
        }
        const { Table } = testTableRenderers();
        const source = table([[cell(), cell(), cell(), cell(), cell(), cell()]]);
        const tree = (rowKey?: string) => (
          <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['body']}>
            <Candidate />
            {rowKey && (
              <TableScope>
                <TopicTableRowKeyContext.Provider value={rowKey}>
                  {semanticBoundary(<Table {...rendererProps(source, View)} />, { columns: 6 })}
                </TopicTableRowKeyContext.Provider>
              </TableScope>
            )}
          </TopicBodyMediaCoordinatorProvider>
        );
        const screen = await render(tree('part-1'));
        const scroll = screen.getByTestId('topic-html-table-scroll');
        const settle = () => act(() => jest.advanceTimersByTimeAsync(430));
        await settle();
        expect(select).toHaveBeenLastCalledWith(true);
        const pan = beginDrag(scroll);
        pan.move(touch(80, 200));
        expect(pan.activate).toHaveBeenCalledTimes(1);
        scroll.props.onActivate({ absoluteX: 80 });
        scroll.props.onScroll();
        expect(select).toHaveBeenLastCalledWith(false);
        await settle();
        expect(select).toHaveBeenLastCalledWith(false);
        if (end === 'unmount') await screen.rerender(tree());
        else if (end === 'recycle') {
          const staleActivate = scroll.props.onActivate;
          await screen.rerender(tree('part-2'));
          staleActivate({ absoluteX: 80 });
        } else scroll.props.onDeactivate({ canceled: end === 'cancel', velocityX: 0 });
        await settle();
        expect(select).toHaveBeenLastCalledWith(true);
        await screen.unmount();
      })
  );

  it('gives table overflow one thresholded horizontal pan and a passive scroll owner', async () => {
    const scroll = await renderOverflowTable('gesture-table', 'gesture-table');

    expect(scroll.props.scrollEnabled).toBe(false);
    expect(scroll.props.gestureConfig).toMatchObject({
      enabled: true,
      manualActivation: true,
      maxPointers: 1
    });
    expect(scroll.props.gestureConfig).not.toHaveProperty('activeOffsetX');
    expect(scroll.props.gestureConfig).not.toHaveProperty('failOffsetY');
    expect(scroll.props.accessibilityActions).toEqual([
      { label: '向左滚动', name: 'decrement' },
      { label: '向右滚动', name: 'increment' }
    ]);

    mockAnimatedScrollTo.mockClear();
    await fireEvent(scroll, 'begin', {});
    await fireEvent(scroll, 'update', { absoluteX: -999 });
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(expect.anything(), 256, 0, false);

    await fireEvent(scroll, 'update', { absoluteX: -989 });
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(expect.anything(), 246, 0, false);
    await fireEvent(scroll, 'update', { absoluteX: -999 });

    mockAnimatedScrollTo.mockClear();
    await fireEvent(scroll, 'begin', {});
    await fireEvent(scroll, 'update', { absoluteX: -999, absoluteY: 100 });
    expect(mockAnimatedScrollTo.mock.calls.every(([, x]) => x === 256)).toBe(true);

    await fireEvent(scroll, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 0, false);
    await fireEvent(scroll, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(expect.anything(), 256, 0, false);

    await fireEvent(scroll, 'deactivate', { velocityX: -900 });
    expect(mockWithDecay).toHaveBeenCalledWith({ clamp: [0, 256], velocity: 900 });

    mockWithDecay.mockClear();
    await fireEvent(scroll, 'deactivate', { canceled: true, velocityX: -900 });
    expect(mockWithDecay).not.toHaveBeenCalled();
  });

  it('moves the full distance from touch-down on activation and counts that position only once', async () => {
    const screen = await render(
      <TopicHorizontalScroll
        accessibilityLabel="代码块"
        contentWidth={800}
        semanticId="code"
        testID="code"
        viewportWidth={320}
      >
        <View />
      </TopicHorizontalScroll>
    );
    const scroll = screen.getByTestId('code');
    const stateManager = { activate: jest.fn(), fail: jest.fn() };
    scroll.props.onTouchesDown({ allTouches: [{ absoluteX: 100, absoluteY: 80 }], numberOfTouches: 1 }, stateManager);
    scroll.props.onTouchesMove({ allTouches: [{ absoluteX: 94, absoluteY: 80 }], numberOfTouches: 1 }, stateManager);
    expect(stateManager.activate).toHaveBeenCalledTimes(1);
    await fireEvent(scroll, 'activate', { absoluteX: 94, translationX: 0 });
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(expect.anything(), 6, 0, false);
    await fireEvent(scroll, 'update', { absoluteX: 94, changeX: -6 });
    await fireEvent(scroll, 'update', { absoluteX: 90, changeX: -4 });
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(expect.anything(), 10, 0, false);
  });

  it('updates the horizontal limit when the viewport changes without a new content measurement', async () => {
    const tree = (viewportWidth: number) => (
      <TopicHorizontalScroll
        accessibilityLabel="表格"
        semanticId="wide"
        testID="table-resize"
        viewportWidth={viewportWidth}
      >
        <View />
      </TopicHorizontalScroll>
    );
    const view = await render(tree(320));
    await fireEvent(view.getByTestId('table-resize'), 'contentSizeChange', 640, 60);
    await fireEvent(view.getByTestId('table-resize'), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' }
    });
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(expect.anything(), 256, 0, false);
    await view.rerender(tree(560));
    await fireEvent(view.getByTestId('table-resize'), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' }
    });
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(expect.anything(), 80, 0, false);
  });

  it('resets the horizontal offset when a rich-text cell reuses its native scroll view for another table', async () => {
    const html = ['A', 'B']
      .map(
        (name) =>
          '<table><tbody><tr>' +
          Array.from({ length: 6 }, (_, index) => `<td>${name}${index}</td>`).join('') +
          '</tr><tr><td><forum-discourse-poll name="choice"></forum-discourse-poll></td></tr></tbody></table>'
      )
      .join('');
    const tables = compileForumContent({
      html,
      source: 'linuxdo',
      role: 'opening',
      polls: [{ name: 'choice', options: [{ id: 'a', label: 'A' }] }]
    }).rows.filter(
      (row): row is Extract<CompiledForumContentRow, { type: 'richText' }> =>
        row.type === 'richText' && row.html.includes('<table')
    );
    expect(tables).toHaveLength(2);
    const renderers = createTopicTableRenderers({ minColumnWidth: 112, styles });
    const cell = (row: (typeof tables)[number]) => (
      <TRenderEngineProvider>
        <RenderHTMLConfigProvider renderers={renderers}>
          <TableScope>
            <TopicContentBlock contentWidth={320} row={row} />
          </TableScope>
        </RenderHTMLConfigProvider>
      </TRenderEngineProvider>
    );
    const view = await render(cell(tables[0]!));
    const scroll = view.getByTestId('topic-html-table-scroll');
    await fireEvent(scroll, 'contentSizeChange', 384, 192);
    await fireEvent(scroll, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(expect.anything(), 64, 0, false);
    const ref = mockAnimatedScrollTo.mock.lastCall![0];
    mockAnimatedScrollTo.mockClear();
    await view.rerender(cell(tables[1]!));
    expect(view.getByTestId('topic-html-table-scroll')).toBe(scroll);
    await fireEvent(scroll, 'contentSizeChange', 384, 192);
    expect(mockAnimatedScrollTo).toHaveBeenLastCalledWith(ref, 0, 0, false);
  });

  it('preserves the wide fragment offset when its narrow sibling measures', async () => {
    const tree = (narrow: boolean) => (
      <TableScope scopeKey="same-topic">
        <TopicHorizontalScroll
          semanticId="code"
          testID="wide-fragment"
          accessibilityLabel="宽"
          contentWidth={900}
          viewportWidth={300}
        >
          <View />
        </TopicHorizontalScroll>
        {narrow ? (
          <TopicHorizontalScroll
            semanticId="code"
            testID="narrow-fragment"
            accessibilityLabel="窄"
            contentWidth={320}
            viewportWidth={300}
          >
            <View />
          </TopicHorizontalScroll>
        ) : null}
      </TableScope>
    );
    const view = await render(tree(false));
    await fireEvent(view.getByTestId('wide-fragment'), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' }
    });
    expect(mockAnimatedScrollTo.mock.calls.some((call) => call[1] === 240)).toBe(true);
    mockAnimatedScrollTo.mockClear();
    await view.rerender(tree(true));
    await fireEvent(view.getByTestId('wide-fragment'), 'accessibilityAction', {
      nativeEvent: { actionName: 'increment' }
    });
    expect(mockAnimatedScrollTo.mock.calls.some((call) => call[1] === 480)).toBe(true);
    expect(mockAnimatedScrollTo.mock.calls.some((call) => call[1] === 20)).toBe(true);
  });

  it('routes drag scroll to shared table offsets and rejects finished or stale drags', async () => {
    const row = compileForumContent({ html: '<pre>one two</pre>', role: 'opening', source: 'nodeseek' }).rows[0]!;
    const screen = await render(
      <TopicSelectionSurface
        active
        items={[{ documentId: 'opening', rowKey: 'code', selectionToken: row.selectionToken }]}
        listRef={{ current: null }}
        sessionKey="horizontal-proof"
      >
        <TopicSelectionRowProvider active>
          <TableScope>
            {['first', 'second', 'unrelated'].map((id) => (
              <TopicHorizontalScroll
                key={id}
                accessibilityLabel={id}
                testID={id}
                semanticId={id === 'unrelated' ? 'other-table' : 'shared-table'}
                contentWidth={640}
                viewportWidth={320}
              >
                <View />
              </TopicHorizontalScroll>
            ))}
          </TableScope>
        </TopicSelectionRowProvider>
      </TopicSelectionSurface>
    );
    const surface = screen.getByTestId('topic-selection-surface');
    const targetId = screen.getByTestId('first').props.nativeID;
    expect(new Set(surface.props.horizontalTargets).size).toBe(3);
    const identity = { revision: surface.props.revision, dragId: 1 };
    surface.props.onSelectionDragChange({ nativeEvent: { ...identity, active: true } });
    mockAnimatedScrollTo.mockClear();
    surface.props.onHorizontalAutoScroll({ nativeEvent: { ...identity, targetId, offsetDp: 64 } });
    expect(mockAnimatedScrollTo.mock.calls.filter(([, x]) => x === 64)).toHaveLength(2);
    expect(mockAnimatedScrollTo.mock.calls.filter(([, x]) => x !== 0 && x !== 64)).toHaveLength(0);
    surface.props.onSelectionDragChange({ nativeEvent: { ...identity, active: false } });
    surface.props.onSelectionDragChange({ nativeEvent: { ...identity, active: true } });
    mockAnimatedScrollTo.mockClear();
    surface.props.onHorizontalAutoScroll({ nativeEvent: { ...identity, targetId, offsetDp: 128 } });
    expect(mockAnimatedScrollTo).not.toHaveBeenCalled();
    surface.props.onSelectionDragChange({ nativeEvent: { ...identity, dragId: 2, active: true } });
    mockAnimatedScrollTo.mockClear();
    surface.props.onHorizontalAutoScroll({ nativeEvent: { ...identity, targetId, offsetDp: 128 } });
    surface.props.onHorizontalAutoScroll({
      nativeEvent: { ...identity, dragId: 2, revision: 'old', targetId, offsetDp: 128 }
    });
    expect(mockAnimatedScrollTo).not.toHaveBeenCalled();
    await fireEvent(screen.getByTestId('second'), 'begin', {});
    await fireEvent(screen.getByTestId('second'), 'update', { absoluteX: -16 });
    expect(mockAnimatedScrollTo.mock.calls.filter(([, x]) => x === 80)).toHaveLength(2);
  });

  it('cancels native selection only after the horizontal pan claims the drag', async () => {
    const row = compileForumContent({ html: '<pre>const value = 1;</pre>', role: 'opening', source: 'nodeseek' })
      .rows[0]!;
    const screen = await render(
      <TopicSelectionSurface
        active
        items={[{ documentId: 'opening', rowKey: 'opening:code', selectionToken: row.selectionToken }]}
        listRef={{ current: { getAbsoluteLastScrollOffset: () => 0, scrollToOffset: jest.fn() } }}
        sessionKey="nodeseek:topic-1:320:1:standard"
      >
        <TopicHorizontalScroll
          accessibilityLabel="代码块"
          contentWidth={640}
          semanticId="opening:code"
          testID="selection-owner-code-scroll"
          viewportWidth={320}
        >
          <View />
        </TopicHorizontalScroll>
      </TopicSelectionSurface>
    );

    const scroll = screen.getByTestId('selection-owner-code-scroll');
    mockCancelNativeSelection.mockClear();
    const horizontalState = beginDrag(scroll);
    horizontalState.move(touch(105, 201));

    expectCalledOnce({ activate: horizontalState.activate, mockCancelNativeSelection });
    expect(mockPanGestures[0]?.config.block).toBe(mockNativeGestures[0]);

    const verticalState = beginDrag(scroll);
    verticalState.move(touch(101, 220));

    expectCalledOnce({ fail: verticalState.fail, mockCancelNativeSelection });
  });

  it('claims a deliberate horizontal drag before native text selection can own it', async () => {
    const scroll = await renderOverflowTable('selection-race-table');
    const stateManager = beginDrag(scroll);
    stateManager.move(touch(105, 201));

    expect(scroll.props.gestureConfig).toMatchObject({ manualActivation: true, maxPointers: 1 });
    expect(stateManager.activate).toHaveBeenCalledTimes(1);
    expect(stateManager.fail).not.toHaveBeenCalled();

    stateManager.move(touch(105, 220));
    expect(stateManager.activate).toHaveBeenCalledTimes(1);
    expect(stateManager.fail).not.toHaveBeenCalled();

    const belowLock = beginDrag(scroll);
    belowLock.move(touch(103, 203));
    expectNoCalls({ activate: belowLock.activate, fail: belowLock.fail });

    for (const { x, y } of [
      { x: 102, y: 205 },
      { x: 104, y: 204 }
    ]) {
      const verticalOwner = beginDrag(scroll);
      verticalOwner.move(touch(x, y));
      expect(verticalOwner.activate).not.toHaveBeenCalled();
      expect(verticalOwner.fail).toHaveBeenCalledTimes(1);
    }

    const extraPointer = beginDrag(scroll);
    extraPointer.move(twoTouches(105, 201));
    expect(extraPointer.activate).not.toHaveBeenCalled();
    expect(extraPointer.fail).toHaveBeenCalledTimes(1);

    const missingTouch = { allTouches: [], numberOfTouches: 1 };
    for (const invalidStart of [twoTouches(100, 200), missingTouch]) {
      const invalidStartOwner = beginDrag(scroll, invalidStart);
      expect(invalidStartOwner.activate).not.toHaveBeenCalled();
      expect(invalidStartOwner.fail).toHaveBeenCalledTimes(1);
      invalidStartOwner.move(touch(105, 201));
      expectCalledOnce({ activate: invalidStartOwner.activate, fail: invalidStartOwner.fail });
    }

    const missingMove = beginDrag(scroll);
    missingMove.move(missingTouch);
    expect(missingMove.activate).not.toHaveBeenCalled();
    expect(missingMove.fail).toHaveBeenCalledTimes(1);

    const latePointer = beginDrag(scroll);
    latePointer.move(touch(105, 201));
    latePointer.move(twoTouches(106, 201));
    expectCalledOnce({ activate: latePointer.activate, fail: latePointer.fail });
    latePointer.move(touch(105, 201));
    expect(latePointer.activate).toHaveBeenCalledTimes(2);
    expect(latePointer.fail).toHaveBeenCalledTimes(1);
  });

  it('leaves a non-overflowing horizontal region unowned', async () => {
    const screen = await render(
      <TableScope>
        <TopicHorizontalScroll
          accessibilityLabel="测试区域"
          contentWidth={320}
          semanticId="non-overflow"
          testID="non-overflow-scroll"
          viewportWidth={320}
        >
          <View />
        </TopicHorizontalScroll>
      </TableScope>
    );
    const scroll = screen.getByTestId('non-overflow-scroll');
    const stateManager = beginDrag(scroll);

    expect(stateManager.activate).not.toHaveBeenCalled();
    expect(stateManager.fail).toHaveBeenCalledTimes(1);
  });

  it('keeps split table geometry continuous and shares one horizontal offset', async () => {
    const { Table } = testTableRenderers();
    const source = table([[cell(), cell(), cell(), cell(), cell(), cell()]]);
    const TableDefault = ({ style }: { style?: StyleProp<ViewStyle> }) => <View testID="split-table" style={style} />;
    const pair = (showLast: boolean) => (
      <TableScope>
        {semanticBoundary(<Table {...rendererProps(source, TableDefault)} />, {
          columns: 6,
          part: 'first',
          semanticId: 'v2ex-table'
        })}
        {showLast
          ? semanticBoundary(<Table {...rendererProps(source, TableDefault)} />, {
              columns: 6,
              part: 'last',
              semanticId: 'v2ex-table'
            })
          : null}
      </TableScope>
    );

    const screen = await render(pair(true));
    const scrolls = screen.getAllByTestId('topic-html-table-scroll');
    const frames = screen.getAllByTestId('topic-html-table-frame');
    expect(screen.getAllByTestId('split-table').map((node) => StyleSheet.flatten(node.props.style)?.width)).toEqual([
      576, 576
    ]);
    expect(StyleSheet.flatten(frames[0].props.style)).toMatchObject({
      borderBottomWidth: 0,
      borderTopLeftRadius: 8,
      borderTopWidth: 1
    });
    expect(StyleSheet.flatten(frames[1].props.style)).toMatchObject({
      borderBottomLeftRadius: 8,
      borderBottomWidth: 1,
      borderTopWidth: 0
    });
    expect(scrolls[0].props.showsHorizontalScrollIndicator).toBe(false);
    expect(scrolls[1].props.showsHorizontalScrollIndicator).toBe(true);

    mockAnimatedScrollTo.mockClear();
    await fireEvent(scrolls[0], 'begin', {});
    await fireEvent(scrolls[0], 'update', { absoluteX: -120 });
    expect(mockAnimatedScrollTo.mock.calls.filter(([, x]) => x === 120)).toHaveLength(2);
    await screen.rerender(pair(false));
    mockAnimatedScrollTo.mockClear();
    await screen.rerender(pair(true));
    expect(
      mockAnimatedScrollTo.mock.calls.some(([, x, y, animated]) => x === 120 && y === 0 && animated === false)
    ).toBe(true);
  });

  it('renders 240 selectable code lines with the shared pan policy', async () => {
    const lines = Array.from({ length: 240 }, (_, index) => `line-${index + 1}:${'x'.repeat(90)}\n`);
    const rows = compileForumContent({
      html: `<pre>${lines.join('')}</pre>`,
      role: 'reply',
      source: 'linuxdo'
    }).rows.filter((row): row is Extract<CompiledForumContentRow, { type: 'codeBlock' }> => row.type === 'codeBlock');
    expect(rows).toHaveLength(1);
    const screen = await render(
      <TableScope scopeKey="reply:9:body">
        <TopicContentBlock contentWidth={320} row={rows[0]} />
      </TableScope>
    );

    expect(screen.getAllByTestId('topic-code-frame')).toHaveLength(1);
    const codeScroll = screen.getByTestId('topic-code-scroll');
    expect(within(codeScroll).queryByRole('button', { name: '复制完整代码' })).toBeNull();
    expect(codeScroll.props.scrollEnabled).toBe(false);
    expect(codeScroll.props.gestureConfig).toMatchObject({
      enabled: true,
      manualActivation: true,
      maxPointers: 1
    });
    expect(mockNativeGestures).toHaveLength(1);
    expect(mockPanGestures[0]?.config.block).toBe(mockNativeGestures[0]);
    const nativeBinding = mockGestureDetectorBindings.find(({ gesture }) => gesture === mockNativeGestures[0]);
    expect(nativeBinding?.child.type).toBe(View);
    expect(nativeBinding?.child.props.collapsable).toBe(false);
    expect(nativeBinding?.child.props.children).toMatchObject({ props: { testID: 'topic-code-frame' } });
    await fireEvent(codeScroll, 'contentSizeChange', 960, 21);
    const stateManager = beginDrag(codeScroll);
    stateManager.move(touch(105, 201));
    expect(stateManager.activate).toHaveBeenCalledTimes(1);
    expect(stateManager.fail).not.toHaveBeenCalled();
    expect(screen.getAllByRole('button', { name: '复制完整代码' })).toHaveLength(1);
    expect(rows[0]).toMatchObject({ copyText: lines.join(''), part: 'only', segmentIndex: 0, text: lines.join('') });
    expect(JSON.stringify(screen.toJSON())).toContain('line-1:');
    expect(JSON.stringify(screen.toJSON())).toContain('line-240:');
    expect(JSON.stringify(screen.toJSON())).toContain('"selectable":true');
  });

  it('keeps the LinuxDo 52-line decorated pre in one native code frame', async () => {
    const html = `<pre>${Array.from(
      { length: 52 },
      (_, index) => `<span data-line="${index + 1}">line-${String(index + 1).padStart(2, '0')}</span>\n`
    ).join('')}</pre>`;
    const rows = compileForumContent({ html, role: 'reply', source: 'linuxdo' }).rows;
    const code = rows[0];
    if (!code || code.type !== 'codeBlock') throw new Error('Expected one semantic code block.');

    const screen = await render(
      <TableScope scopeKey="reply:9:body">
        <TopicContentBlock contentWidth={320} query="line-52" row={code} />
      </TableScope>
    );

    expect(screen.getAllByTestId('topic-code-frame')).toHaveLength(1);
    expect(JSON.stringify(screen.toJSON())).toContain('line-01');
    expect(JSON.stringify(screen.toJSON())).toContain('line-52');
    expect(StyleSheet.flatten(screen.getByText('line-52').props.style)?.backgroundColor).toBeTruthy();
    expect(JSON.stringify(screen.toJSON())).toContain('"selectable":true');
  });

  it('shares one literal search pattern across the styled runs of a code frame', async () => {
    const lines = Array.from(
      { length: 52 },
      (_, index) => `line-[${index + 1}]${index === 0 || index === 51 ? ' код' : ''}`
    );
    const html = `<pre>${lines
      .map((line, index) => `<span style="color: ${index % 2 ? '#ef4444' : '#22c55e'}">${line}</span>\n`)
      .join('')}</pre>`;
    const code = compileForumContent({ html, role: 'reply', source: 'linuxdo' }).rows[0];
    if (!code || code.type !== 'codeBlock') throw new Error('Expected one styled semantic code block.');
    expect(code.runs.length).toBeGreaterThan(52);
    const NativeRegExp = globalThis.RegExp;
    const patterns = jest
      .spyOn(globalThis, 'RegExp')
      .mockImplementation((pattern, flags) => new NativeRegExp(pattern, flags));
    const content = (query: string) => (
      <TableScope scopeKey="reply:9:body">
        <TopicContentBlock contentWidth={320} query={query} row={code} />
      </TableScope>
    );
    try {
      const screen = await render(content('LINE-[52]'));

      expect(
        patterns.mock.calls.filter(([pattern, flags]) => pattern === '(LINE-\\[52\\])' && flags === 'gi')
      ).toHaveLength(1);
      expect(screen.getAllByTestId('topic-code-frame')).toHaveLength(1);
      expect(StyleSheet.flatten(screen.getByText('line-[52]').props.style)).toMatchObject({ color: '#ef4444' });
      expect(StyleSheet.flatten(screen.getByText('line-[52]').props.style)?.backgroundColor).toBeTruthy();
      expect(StyleSheet.flatten(screen.getByText('line-[1] код').props.style)).toMatchObject({ color: '#22c55e' });
      expect(code.copyText).toBe(`${lines.join('\n')}\n`);
      await fireEvent.press(screen.getByRole('button', { name: '复制完整代码' }));
      expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(`${lines.join('\n')}\n`);

      await screen.rerender(content('LINE-[1]'));
      expect(StyleSheet.flatten(screen.getByText('line-[1]').props.style)?.backgroundColor).toBeTruthy();
      expect(StyleSheet.flatten(screen.getByText('line-[52] код').props.style)?.backgroundColor).toBeUndefined();
      expect(
        patterns.mock.calls.filter(([pattern, flags]) => pattern === '(LINE-\\[1\\])' && flags === 'gi')
      ).toHaveLength(1);

      await screen.rerender(content('КОД'));
      const highlightedUnicode = screen.getAllByText('код');
      expect(highlightedUnicode).toHaveLength(2);
      expect(highlightedUnicode.every((node) => StyleSheet.flatten(node.props.style)?.backgroundColor)).toBe(true);
      expect(patterns.mock.calls.filter(([pattern, flags]) => pattern === '(КОД)' && flags === 'gi')).toHaveLength(1);

      await screen.rerender(content(''));
      expect(screen.queryByText('код')).toBeNull();
      expect(code.copyText).toBe(`${lines.join('\n')}\n`);
    } finally {
      patterns.mockRestore();
    }
  });

  it('lets reply ownership disable native selection for code and disclosure text', async () => {
    const screen = await render(
      <CompiledContentFixture
        html="<details><summary>Summary</summary><p>body</p></details><pre>code</pre>"
        selectable={false}
        source="linuxdo"
      />
    );

    const tree = JSON.stringify(screen.toJSON());
    expect(tree).toContain('"selectable":false');
    expect(tree).not.toContain('"selectable":true');
  });
});
