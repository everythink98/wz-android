import {
  createContext,
  type ComponentRef,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useRef
} from 'react';
import { StyleSheet, View, type AccessibilityActionEvent, type StyleProp, type ViewStyle } from 'react-native';
import { GestureDetector, GestureStateManager, useNativeGesture, usePanGesture } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  makeMutable,
  scrollTo,
  useAnimatedReaction,
  useAnimatedRef,
  useSharedValue,
  withDecay,
  type SharedValue
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { TChildrenRenderer, type CustomBlockRenderer } from 'react-native-render-html';
import { MAX_TABLE_COLUMNS, planForumTableSection, type ForumTableGrid } from '@/domain/forum/forumTableGrid';
import type { ForumContentPart } from '@/domain/forum/topicContentSplit';
import { ForumContentWidthBoundary, useForumContentWidth } from '@/ui/content/ForumContentWidth';
import { useTopicBodyMediaScroll, useTopicHorizontalMediaDrag } from '../media/TopicBodyMediaCoordinator';
import { TopicSvgViewport } from '../media/TopicSvgOverlay';
import { useTopicSelectionCancel, useTopicSelectionHorizontalTarget } from '../selection/TopicSelectionSurface';
import { useTopicSplitDisclosureScopeKey } from './TopicSplitDisclosure';

const HORIZONTAL_INTENT_LOCK_DISTANCE = 4;

type TopicTableNode = {
  attributes?: Readonly<Record<string, string | undefined>>;
  children?: readonly TopicTableNode[];
  parent?: TopicTableNode | null;
  tagName?: string | null;
};
type TopicTableScrollStore = {
  offsets: Map<string, SharedValue<number>>;
};
type TopicTableRendererStyles = {
  htmlTableFrame: StyleProp<ViewStyle>;
  htmlTableScroll: StyleProp<ViewStyle>;
  htmlTableScrollContent: StyleProp<ViewStyle>;
};
type TopicTableSemanticIdentity = {
  cellPositions?: ForumTableGrid;
  columns: number;
  part: ForumContentPart;
  semanticId: string;
};

const TopicTableLayoutContext = createContext<{
  cells: ReadonlyMap<TopicTableNode, { gap: number; fill: number; span: number; rightEdge: boolean }>;
  terminalRow: TopicTableNode | null;
  unitWidth: number;
  wrap: boolean;
} | null>(null);
const TopicTableSemanticContext = createContext<TopicTableSemanticIdentity | null>(null);
const TopicTableScrollContext = createContext<TopicTableScrollStore | null>(null);
export const TopicTableRowKeyContext = createContext('');

export function TopicTableScrollProvider({ children }: { children: ReactNode }) {
  const store = useMemo<TopicTableScrollStore>(() => ({ offsets: new Map() }), []);
  return <TopicTableScrollContext.Provider value={store}>{children}</TopicTableScrollContext.Provider>;
}

export function TopicTableSemanticBoundary({
  cellPositions,
  children,
  columns,
  part,
  semanticId
}: TopicTableSemanticIdentity & { children: ReactNode }) {
  const value = useMemo(
    () => ({ cellPositions, columns, part, semanticId }),
    [cellPositions, columns, part, semanticId]
  );
  return <TopicTableSemanticContext.Provider value={value}>{children}</TopicTableSemanticContext.Provider>;
}

function tableCells(row: TopicTableNode) {
  return (row.children || []).filter((child) => {
    const name = String(child.tagName || '').toLowerCase();
    return name === 'td' || name === 'th';
  });
}

function tableDimensions(table: TopicTableNode, semantic: TopicTableSemanticIdentity | null) {
  const rows: { node: TopicTableNode; cells: TopicTableNode[] }[] = [];
  const pending = [...(table.children || [])].reverse();
  while (pending.length) {
    const current = pending.pop()!;
    const tagName = String(current.tagName || '').toLowerCase();
    if (tagName === 'table') continue;
    if (tagName === 'tr') rows.push({ node: current, cells: tableCells(current) });
    else if (current.children) {
      for (let index = current.children.length - 1; index >= 0; index--) pending.push(current.children[index]);
    }
  }
  const planned = semantic?.cellPositions;
  const limit = Math.min(MAX_TABLE_COLUMNS, Math.max(1, semantic?.columns || MAX_TABLE_COLUMNS));
  if (planned && planned.length === rows.length && rows.every((row, i) => planned[i].length === row.cells.length))
    return { columns: limit, rows, grid: planned };

  // Nested tables and uncompiled HTML have their own row groups and no outer table coordinates.
  const grid: ForumTableGrid[number][] = [];
  let columns = semantic ? limit : 1;
  for (let start = 0; start < rows.length;) {
    let end = start + 1;
    while (end < rows.length && rows[end].node.parent === rows[start].node.parent) end++;
    const section = planForumTableSection(
      rows.slice(start, end).map((row) => row.cells),
      (cell, name) => cell.attributes?.[name],
      limit
    );
    for (const row of section) {
      grid.push(row.positions);
      columns = Math.max(columns, row.columns);
    }
    start = end;
  }
  return { columns, rows, grid };
}

function projectTableCells({ rows, grid }: ReturnType<typeof tableDimensions>, lineColumns: number) {
  const cells = new Map<TopicTableNode, { gap: number; fill: number; span: number; rightEdge: boolean }>();
  rows.forEach((row, index) => {
    let cursor = 0;
    row.cells.forEach((cell, i) => {
      const position = grid[index][i];
      const start = position.column % lineColumns;
      const span = Math.min(position.span, lineColumns - start);
      const skipped = position.column - cursor;
      // If a gap crosses a printed line boundary, finish the previous flex line before indenting.
      const fill = skipped > start && cursor % lineColumns ? lineColumns - (cursor % lineColumns) : 0;
      cells.set(cell, { gap: Math.min(start, skipped), fill, span, rightEdge: start + span === lineColumns });
      cursor = position.column + span;
    });
  });
  return cells;
}

function frameContinuationStyle(part: ForumContentPart, style: ViewStyle): ViewStyle {
  if (part === 'only') return {};
  const border = style.borderWidth ?? StyleSheet.hairlineWidth;
  const radius = style.borderRadius ?? 0;
  return {
    borderBottomLeftRadius: part === 'last' ? radius : 0,
    borderBottomRightRadius: part === 'last' ? radius : 0,
    borderBottomWidth: part === 'last' ? border : 0,
    borderLeftWidth: style.borderLeftWidth ?? border,
    borderRadius: 0,
    borderRightWidth: style.borderRightWidth ?? border,
    borderTopLeftRadius: part === 'first' ? radius : 0,
    borderTopRightRadius: part === 'first' ? radius : 0,
    borderTopWidth: part === 'first' ? border : 0,
    borderWidth: 0
  };
}

function useTopicHorizontalOffset(semanticId: string) {
  const scopeKey = useTopicSplitDisclosureScopeKey();
  const rowKey = useContext(TopicTableRowKeyContext);
  const store = useContext(TopicTableScrollContext);
  const localOffset = useSharedValue(0);
  const syncKey = store && scopeKey && semanticId ? `${scopeKey}\u0000${semanticId}` : '';
  useLayoutEffect(() => {
    if (syncKey) return;
    cancelAnimation(localOffset);
    localOffset.set(0);
  }, [localOffset, scopeKey, rowKey, syncKey, semanticId]);
  const offset = useMemo(() => {
    if (!store || !syncKey) return localOffset;
    const current = store.offsets.get(syncKey) || makeMutable(0);
    store.offsets.set(syncKey, current);
    return current;
  }, [localOffset, store, syncKey]);
  // Split rows share their scroll offset but may be recycled independently.
  return { offset, dragKey: `${scopeKey}\u0000${rowKey}\u0000${semanticId}` };
}

export function TopicHorizontalScroll({
  accessibilityHint = '横向滑动查看更多',
  accessibilityLabel,
  children,
  contentContainerStyle,
  contentWidth,
  enabled = true,
  semanticId,
  showsHorizontalScrollIndicator = true,
  style,
  testID,
  viewportWidth
}: {
  accessibilityHint?: string;
  accessibilityLabel: string;
  children: ReactNode;
  contentContainerStyle?: StyleProp<ViewStyle>;
  contentWidth?: number;
  enabled?: boolean;
  semanticId: string;
  showsHorizontalScrollIndicator?: boolean;
  style?: StyleProp<ViewStyle>;
  testID: string;
  viewportWidth: number;
}) {
  const { offset, dragKey } = useTopicHorizontalOffset(semanticId);
  const initialMaximum = contentWidth === undefined ? 0 : Math.max(0, contentWidth - viewportWidth);
  const maximumOffset = useSharedValue(initialMaximum);
  const measuredWidth = useRef<number | null>(null);
  const selectionNativeId = useTopicSelectionHorizontalTarget(offset, maximumOffset);
  const claimed = useSharedValue(false);
  const lastTouchX = useSharedValue(0);
  const startTouchY = useSharedValue(0);
  const scrollViewRef = useAnimatedRef<ComponentRef<typeof Animated.ScrollView>>();
  const viewport = useCallback(
    () => scrollViewRef.current?.getNativeScrollRef?.()?.getBoundingClientRect?.(),
    [scrollViewRef]
  );
  const observeScroll = useTopicBodyMediaScroll();
  const { begin, end } = useTopicHorizontalMediaDrag(dragKey, enabled);
  const nativeContentGesture = useNativeGesture();
  const cancelNativeSelection = useTopicSelectionCancel();

  useAnimatedReaction(
    () => Math.min(maximumOffset.value, offset.value),
    (currentOffset, previousOffset) => {
      if (currentOffset !== 0 || previousOffset !== null) scrollTo(scrollViewRef, currentOffset, 0, false);
    },
    [maximumOffset, offset, scrollViewRef]
  );

  const followTouch = (event: { absoluteX: number }) => {
    'worklet';
    // Native pan translation can restart at zero when manual activation succeeds.
    const delta = lastTouchX.value - event.absoluteX;
    lastTouchX.value = event.absoluteX;
    offset.value = Math.max(0, Math.min(maximumOffset.value, Math.min(maximumOffset.value, offset.value) + delta));
  };
  const horizontalPan = usePanGesture({
    enabled,
    manualActivation: true,
    maxPointers: 1,
    block: nativeContentGesture,
    onTouchesDown: (event) => {
      'worklet';
      claimed.value = false;
      const touch = event.allTouches[0];
      if (event.numberOfTouches !== 1 || maximumOffset.value <= 0 || !touch) {
        GestureStateManager.fail(event.handlerTag);
        return;
      }
      lastTouchX.value = touch.absoluteX;
      startTouchY.value = touch.absoluteY;
    },
    onTouchesMove: (event) => {
      'worklet';
      if (event.numberOfTouches !== 1 || maximumOffset.value <= 0) {
        claimed.value = false;
        GestureStateManager.fail(event.handlerTag);
        return;
      }
      if (claimed.value) return;
      const touch = event.allTouches[0];
      if (!touch) {
        GestureStateManager.fail(event.handlerTag);
        return;
      }
      const deltaX = touch.absoluteX - lastTouchX.value;
      const deltaY = touch.absoluteY - startTouchY.value;
      if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) < HORIZONTAL_INTENT_LOCK_DISTANCE) return;
      if (Math.abs(deltaX) > Math.abs(deltaY)) {
        claimed.value = true;
        if (cancelNativeSelection) scheduleOnRN(cancelNativeSelection);
        GestureStateManager.activate(event.handlerTag);
        return;
      }
      GestureStateManager.fail(event.handlerTag);
    },
    onBegin: () => {
      'worklet';
      cancelAnimation(offset);
    },
    onActivate: (event) => {
      'worklet';
      scheduleOnRN(begin);
      followTouch(event);
    },
    onUpdate: followTouch,
    onDeactivate: (event) => {
      'worklet';
      scheduleOnRN(end);
      if (event.canceled) return;
      offset.value = withDecay({ clamp: [0, maximumOffset.value], velocity: -event.velocityX });
    }
  });
  const handleContentSizeChange = useCallback(
    (width: number) => {
      measuredWidth.current = width;
      const maximum = Number.isFinite(width) ? Math.max(0, width - viewportWidth) : 0;
      maximumOffset.value = maximum;
    },
    [maximumOffset, viewportWidth]
  );
  useLayoutEffect(() => {
    const width = contentWidth ?? measuredWidth.current;
    if (width !== null) handleContentSizeChange(width);
  }, [contentWidth, handleContentSizeChange]);
  const handleAccessibilityAction = useCallback(
    ({ nativeEvent }: AccessibilityActionEvent) => {
      const direction = nativeEvent.actionName === 'increment' ? 1 : nativeEvent.actionName === 'decrement' ? -1 : 0;
      if (!direction) return;
      const step = Math.max(48, viewportWidth * 0.8);
      const visible = Math.min(maximumOffset.value, offset.value);
      offset.value = Math.max(0, Math.min(maximumOffset.value, visible + direction * step));
    },
    [maximumOffset, offset, viewportWidth]
  );
  return (
    <GestureDetector gesture={horizontalPan}>
      <Animated.ScrollView
        nativeID={selectionNativeId}
        ref={scrollViewRef}
        accessibilityActions={
          enabled
            ? [
                { label: '向左滚动', name: 'decrement' },
                { label: '向右滚动', name: 'increment' }
              ]
            : undefined
        }
        accessibilityHint={enabled ? accessibilityHint : undefined}
        accessibilityLabel={accessibilityLabel}
        accessibilityRole={enabled ? 'adjustable' : undefined}
        contentContainerStyle={contentContainerStyle}
        horizontal
        scrollEnabled={false}
        showsHorizontalScrollIndicator={enabled && showsHorizontalScrollIndicator}
        style={style}
        testID={testID}
        onAccessibilityAction={handleAccessibilityAction}
        onContentSizeChange={handleContentSizeChange}
        onScroll={enabled ? observeScroll : undefined}
      >
        <TopicSvgViewport.Provider value={viewport}>
          <GestureDetector gesture={nativeContentGesture}>
            <View collapsable={false}>{children}</View>
          </GestureDetector>
        </TopicSvgViewport.Provider>
      </Animated.ScrollView>
    </GestureDetector>
  );
}

function FittedCellContent({ children }: { children: ReactNode }) {
  const [measured, setMeasured] = useState(0);
  const planned = useForumContentWidth();
  return (
    <View testID="topic-share-cell-content" onLayout={({ nativeEvent }) => setMeasured(nativeEvent.layout.width)}>
      <ForumContentWidthBoundary width={measured || planned}>{children}</ForumContentWidthBoundary>
    </View>
  );
}

export function createTopicTableRenderers({
  minColumnWidth,
  tableLayout = 'scroll',
  styles
}: {
  minColumnWidth: number;
  tableLayout?: 'scroll' | 'fit';
  styles: TopicTableRendererStyles;
}) {
  const CellRenderer: CustomBlockRenderer = ({ TDefaultRenderer, ...props }) => {
    const layout = useContext(TopicTableLayoutContext);
    if (!layout) return <TDefaultRenderer {...props} />;
    const node = props.tnode as TopicTableNode;
    const cell = layout.cells.get(node);
    const width = layout.unitWidth * (cell?.span ?? 1);
    const cellStyle = [
      props.style,
      { flexBasis: width, flexGrow: 0, flexShrink: 0, width },
      cell?.gap ? { marginLeft: layout.unitWidth * cell.gap, borderLeftWidth: 1 } : undefined,
      node.parent === layout.terminalRow ? { borderBottomWidth: 0 } : undefined,
      cell?.rightEdge ? { borderRightWidth: 0 } : undefined
    ];
    return (
      <>
        {cell?.fill ? <View pointerEvents="none" style={{ width: layout.unitWidth * cell.fill }} /> : null}
        <ForumContentWidthBoundary width={width} frameStyle={cellStyle}>
          <TDefaultRenderer {...props} style={cellStyle}>
            {tableLayout === 'fit' ? (
              <FittedCellContent>
                <TChildrenRenderer tchildren={props.tnode.children} />
              </FittedCellContent>
            ) : undefined}
          </TDefaultRenderer>
        </ForumContentWidthBoundary>
      </>
    );
  };

  const TableRenderer: CustomBlockRenderer = ({ TDefaultRenderer, ...props }) => {
    const contentWidth = useForumContentWidth();
    const planned = useContext(TopicTableSemanticContext);
    const semantic = useContext(TopicTableLayoutContext) ? null : planned;
    const part = semantic?.part || 'only';
    const tableNode = props.tnode as TopicTableNode;
    const dimensions = useMemo(() => tableDimensions(tableNode, semantic), [tableNode, semantic]);
    const { columns, rows } = dimensions;
    const terminalRow = part === 'only' || part === 'last' ? (rows.at(-1)?.node ?? null) : null;
    const safeContentWidth = Number.isFinite(contentWidth) && contentWidth > 0 ? contentWidth : minColumnWidth;
    const tableWidth =
      tableLayout === 'fit' ? safeContentWidth : Math.max(safeContentWidth, columns * Math.max(1, minColumnWidth));
    // A printed row can shrink to half the reading width (3 em per cell including padding), then must wrap.
    const lineColumns = Math.min(columns, Math.max(1, Math.floor(tableWidth / (minColumnWidth / 2))));
    const cells = useMemo(() => projectTableCells(dimensions, lineColumns), [dimensions, lineColumns]);
    const overflow = tableWidth > safeContentWidth + StyleSheet.hairlineWidth;
    const frameStyle = StyleSheet.flatten(styles.htmlTableFrame) as ViewStyle;

    const table = (
      <View
        style={[styles.htmlTableFrame, frameContinuationStyle(part, frameStyle), { width: tableWidth }]}
        testID="topic-html-table-frame"
      >
        <TopicTableLayoutContext.Provider
          value={{
            cells,
            terminalRow,
            unitWidth: tableWidth / lineColumns,
            wrap: lineColumns < columns
          }}
        >
          <TDefaultRenderer {...props} style={[props.style, { width: tableWidth }]} />
        </TopicTableLayoutContext.Provider>
      </View>
    );
    if (tableLayout === 'fit') return table;
    return (
      <TopicHorizontalScroll
        accessibilityLabel="表格"
        contentContainerStyle={[styles.htmlTableScrollContent, { width: tableWidth }]}
        contentWidth={tableWidth}
        enabled={overflow}
        semanticId={semantic?.semanticId || ''}
        showsHorizontalScrollIndicator={overflow && (part === 'only' || part === 'last')}
        style={styles.htmlTableScroll}
        testID="topic-html-table-scroll"
        viewportWidth={safeContentWidth}
      >
        {table}
      </TopicHorizontalScroll>
    );
  };

  const renderers = { table: TableRenderer, td: CellRenderer, th: CellRenderer };
  if (tableLayout === 'scroll') return renderers;
  const RowRenderer: CustomBlockRenderer = ({ TDefaultRenderer, ...props }) => {
    const wrap = useContext(TopicTableLayoutContext)?.wrap;
    return <TDefaultRenderer {...props} style={wrap ? [props.style, { flexWrap: 'wrap' }] : props.style} />;
  };
  return { ...renderers, tr: RowRenderer };
}
