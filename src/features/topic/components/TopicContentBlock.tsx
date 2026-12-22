import { centered, flexBody } from '@/ui/theme/layout';
import { memo, type ReactNode, useMemo } from 'react';
import * as Clipboard from 'expo-clipboard';
import {
  Pressable,
  processColor,
  ScrollView,
  StyleSheet,
  Text,
  ToastAndroid,
  View,
  type ViewStyle,
  type ViewProps
} from 'react-native';
import { Copy } from 'lucide-react-native';
import { RenderHTMLSource } from 'react-native-render-html';
import type {
  CompiledForumContentRow,
  ForumContentAncestorFrame,
  ForumContentPart
} from '@/domain/forum/topicContentSplit';
import { highlightHtml } from '@/ui/text/highlight';
import { ForumCallout, forumCalloutPalette } from '@/ui/content/ForumCallout';
import { fontFamilyValue, lineHeightMultiplier, readerRadii, textSizeStyle } from '@/ui/theme/tokens';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createTopicStyles } from '../styles';
import { TopicContentPresentationProvider } from '../rendering/TopicContentPresentation';
import { TerminalImagePanel } from '../rendering/TerminalImagePanel';
import {
  useTerminalReportPresentation,
  useTopicSplitDisclosureScopeKey,
  useTopicSplitDisclosure,
  useTopicTerminalReport
} from '../rendering/TopicSplitDisclosure';
import {
  TopicHorizontalScroll,
  TopicTableRowKeyContext,
  TopicTableSemanticBoundary
} from '../rendering/topicTableRenderers';
import { useTopicSelectionRowActive } from '../selection/TopicSelectionSurface';
import { ForumContentWidthBoundary, useForumContentWidth } from '@/ui/content/ForumContentWidth';
import { DisclosureChevron } from '@/ui/controls/ExpandableControls';
import { TopicImageGallery } from './TopicImageGallery';
import { highlightedCodeRuns, NativeTerminalReportHeader, TerminalText } from '../rendering/TerminalText';
import { isMediaGroupRow, terminalImagePanelFrame } from '../model/topicListModel';
import type { TopicRenderableContentRow } from '../model/topicOpeningPresentation';

type TopicContentBlockProps = {
  contentWidth: number;
  query?: string;
  row: TopicRenderableContentRow;
  selectable?: boolean;
  trimTrailingBlockSpacing?: boolean;
};

function frameLayout(part: ForumContentPart) {
  const first = part === 'only' || part === 'first';
  const last = part === 'only' || part === 'last';
  const borders = (radius: number): ViewStyle => ({
    borderBottomLeftRadius: last ? radius : 0,
    borderBottomRightRadius: last ? radius : 0,
    borderBottomWidth: last ? StyleSheet.hairlineWidth : 0,
    borderTopLeftRadius: first ? radius : 0,
    borderTopRightRadius: first ? radius : 0,
    borderTopWidth: first ? StyleSheet.hairlineWidth : 0,
    ...(part === 'only' ? {} : { marginBottom: last ? undefined : 0, marginTop: first ? undefined : 0 })
  });
  return { first, last, code: borders(readerRadii.content), panel: borders(8) };
}

const frameLayouts = {
  only: frameLayout('only'),
  first: frameLayout('first'),
  middle: frameLayout('middle'),
  last: frameLayout('last')
};

function CodeBlock({
  contentWidth,
  query,
  row,
  selectable
}: {
  contentWidth: number;
  query: string;
  row: Extract<CompiledForumContentRow, { type: 'codeBlock' }>;
  selectable: boolean;
}) {
  const { settings, styles, theme } = useReaderThemeStyles(createTopicStyles);
  const terminal = row.variant === 'terminal';
  const tab = terminal
    ? row.ancestorFrames.find((frame) => frame.kind === 'terminalTab' && frame.singleTerminalBlock)
    : undefined;
  const presentation = useTerminalReportPresentation(tab?.kind === 'terminalTab' ? tab.reportSemanticId : undefined);
  const runs = useMemo(
    () => (terminal && TerminalText ? row.runs : highlightedCodeRuns(row.runs, query, theme.primarySoft)),
    [terminal, row.runs, query, theme.primarySoft]
  );
  const fontSize = Math.round((terminal ? 13 : 14) * settings.fontScale);
  const lineHeight = Math.round((terminal ? 19 : 21) * settings.fontScale);
  const { first, last, code } = frameLayouts[row.part];
  const paddingHorizontal = terminal ? 14 : 12;
  const paddingTop = first ? 12 : 0;
  const copy = () => {
    if (row.copyText === undefined) return;
    void Clipboard.setStringAsync(presentation?.copyText ?? row.copyText)
      .then(() => ToastAndroid.show('代码已复制', ToastAndroid.SHORT))
      .catch(() => ToastAndroid.show('复制失败', ToastAndroid.SHORT));
  };
  return (
    <View
      style={[
        {
          backgroundColor: terminal ? '#111827' : theme.surface2,
          borderColor: terminal ? 'rgba(255,255,255,0.16)' : theme.line,
          borderRadius: readerRadii.content,
          borderWidth: StyleSheet.hairlineWidth,
          marginBottom: terminal ? 12 : 10,
          marginTop: terminal ? 12 : 10,
          overflow: 'hidden'
        },
        code
      ]}
    >
      {row.copyText !== undefined ? (
        <View
          style={{
            alignItems: 'center',
            borderBottomColor: terminal ? 'rgba(255,255,255,0.16)' : theme.line,
            borderBottomWidth: StyleSheet.hairlineWidth,
            flexDirection: 'row',
            justifyContent: 'space-between',
            paddingLeft: 12
          }}
        >
          <Text
            style={{
              color: terminal ? '#9ca3af' : theme.muted,
              fontFamily: fontFamilyValue(settings.fontFamily),
              ...textSizeStyle(Math.round(12 * settings.fontScale), Math.round(18 * settings.fontScale))
            }}
          >
            {terminal ? '终端' : '代码'}
          </Text>
          <Pressable
            accessibilityLabel="复制完整代码"
            accessibilityRole="button"
            hitSlop={12}
            style={styles.codeCopyButton}
            onPress={copy}
          >
            <Copy color={terminal ? '#e5e7eb' : theme.muted} size={17} strokeWidth={1.8} />
          </Pressable>
        </View>
      ) : null}
      <TopicHorizontalScroll
        accessibilityHint="横向滑动查看完整代码"
        accessibilityLabel="代码块"
        contentContainerStyle={{ minWidth: contentWidth }}
        semanticId={row.semanticId}
        showsHorizontalScrollIndicator={last}
        testID="topic-code-scroll"
        viewportWidth={contentWidth}
      >
        <View
          style={{
            minWidth: contentWidth,
            paddingHorizontal,
            paddingTop,
            paddingBottom: last ? 12 : 0
          }}
          testID="topic-code-frame"
        >
          {terminal && TerminalText ? (
            <TerminalText
              fontScale={settings.fontScale}
              highlightColor={theme.primarySoft}
              insetLeft={paddingHorizontal}
              insetTop={paddingTop}
              query={query}
              row={row}
              report={presentation}
              tabId={tab?.kind === 'terminalTab' ? tab.tabId : undefined}
              selectable={selectable}
            />
          ) : (
            <Text
              selectable={selectable}
              style={{
                color: terminal ? '#d1d5db' : theme.ink,
                fontFamily: 'monospace',
                fontSize,
                lineHeight
              }}
            >
              {runs.map((run, index) => (
                <Text key={index} style={run.style}>
                  {run.text}
                </Text>
              ))}
            </Text>
          )}
        </View>
      </TopicHorizontalScroll>
    </View>
  );
}

function TerminalReportHeader({ row }: { row: Extract<CompiledForumContentRow, { type: 'terminalReportHeader' }> }) {
  const { settings, theme } = useReaderThemeStyles(createTopicStyles);
  const report = useTopicTerminalReport({ defaultTabId: row.defaultTabId, semanticId: row.semanticId });
  const palette = useMemo(
    () => [theme.surface, theme.surface2].map((color) => Number(processColor(color))),
    [theme.surface, theme.surface2]
  );
  const labelStyle = {
    fontFamily: fontFamilyValue(settings.fontFamily),
    ...textSizeStyle(Math.round(14 * settings.fontScale)),
    fontWeight: '700'
  } as const;
  const tabs = (
    <ScrollView overScrollMode="never" horizontal showsHorizontalScrollIndicator={false}>
      {row.tabs.map((tab, index) => {
        const active = report.activeTabId === tab.id;
        return (
          <Pressable
            key={tab.id}
            nativeID={NativeTerminalReportHeader ? tab.id : undefined}
            accessibilityLabel={tab.title}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            style={{
              alignItems: 'center',
              backgroundColor: report.presentation ? undefined : active ? theme.surface : theme.surface2,
              borderColor: theme.line,
              borderTopLeftRadius: index === 0 ? readerRadii.content : 0,
              borderTopRightRadius: index === row.tabs.length - 1 ? readerRadii.content : 0,
              borderWidth: StyleSheet.hairlineWidth,
              justifyContent: 'center',
              marginRight: index === row.tabs.length - 1 ? 0 : -StyleSheet.hairlineWidth,
              minHeight: 48,
              paddingHorizontal: 12,
              zIndex: active ? 2 : 1
            }}
            onPress={(event) => {
              const touch = event?.nativeEvent;
              report.select(tab.id, touch?.identifier != null ? touch.timestamp : undefined);
            }}
          >
            <Text
              numberOfLines={1}
              importantForAccessibility={report.presentation ? 'no' : undefined}
              style={[labelStyle, { color: active && !report.presentation ? theme.primaryStrong : theme.ink }]}
            >
              {tab.title}
            </Text>
            {report.presentation ? (
              <View
                collapsable={false}
                importantForAccessibility="no-hide-descendants"
                pointerEvents="none"
                style={[StyleSheet.absoluteFill, centered]}
              >
                <Text numberOfLines={1} style={[labelStyle, { color: theme.primaryStrong }]}>
                  {tab.title}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
  const style = { alignSelf: 'stretch', marginTop: 8 } as const;
  return NativeTerminalReportHeader && report.presentation ? (
    <NativeTerminalReportHeader report={report.presentation} palette={palette} style={style} tabId={report.activeTabId}>
      {tabs}
    </NativeTerminalReportHeader>
  ) : (
    <View style={style}>{tabs}</View>
  );
}

function DisclosureHeader({
  row,
  selectable
}: {
  row: Extract<CompiledForumContentRow, { type: 'disclosureHeader' }>;
  selectable: boolean;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicStyles);
  const disclosure = useTopicSplitDisclosure({
    defaultExpanded: row.defaultExpanded,
    kind: row.disclosureKind,
    semanticId: row.semanticId
  });
  const visualPart = row.hasBody && disclosure.expanded ? row.part : 'only';
  const { panel } = frameLayouts[visualPart];
  const contentWidth = useForumContentWidth();
  const source = useMemo(() => row.titleHtml && { html: row.titleHtml }, [row.titleHtml]);
  const title = source ? (
    <RenderHTMLSource contentWidth={contentWidth} source={source} />
  ) : (
    <Text selectable={selectable} style={styles.detailsPanelSummaryText}>
      {row.titleLabel}
    </Text>
  );
  if (row.calloutType) {
    return (
      <ForumCallout
        boundarySpacing={[
          panel,
          { marginBottom: visualPart === 'first' ? 0 : 12, paddingBottom: visualPart === 'first' ? 0 : 12 }
        ]}
        expanded={disclosure.expanded}
        foldable={row.hasBody}
        onExpandedChange={disclosure.toggle}
        theme={theme}
        title={title}
        titleLabel={row.titleLabel}
        type={row.calloutType}
      />
    );
  }
  return (
    <View style={[styles.detailsPanel, panel]}>
      <Pressable
        accessibilityLabel={row.titleLabel}
        accessibilityRole="button"
        accessibilityState={{ expanded: disclosure.expanded }}
        style={styles.detailsPanelHeader}
        onPress={disclosure.toggle}
      >
        <View style={styles.detailsPanelIcon}>
          <DisclosureChevron expanded={disclosure.expanded} color={theme.muted} />
        </View>
        <View style={styles.detailsPanelSummary}>{title}</View>
      </Pressable>
    </View>
  );
}

function ContentFrame({ children, style, ...props }: ViewProps) {
  const width = useForumContentWidth();
  const box = StyleSheet.flatten(style) || {};
  const left =
    Number(box.paddingLeft ?? box.paddingHorizontal ?? box.padding ?? 0) +
    Number(box.borderLeftWidth ?? box.borderWidth ?? 0);
  const right =
    Number(box.paddingRight ?? box.paddingHorizontal ?? box.padding ?? 0) +
    Number(box.borderRightWidth ?? box.borderWidth ?? 0);
  return (
    <View {...props} style={style}>
      <ForumContentWidthBoundary width={Math.max(1, width - left - right)}>{children}</ForumContentWidthBoundary>
    </View>
  );
}

function AncestorFrame({ children, frame }: { children: ReactNode; frame: ForumContentAncestorFrame }) {
  const { settings, styles, theme } = useReaderThemeStyles(createTopicStyles);
  const contentWidth = useForumContentWidth();
  const { first, last, panel } = frameLayouts[frame.part];
  if (frame.kind === 'terminalTab') {
    return (
      <ContentFrame
        style={[
          {
            alignSelf: 'stretch',
            backgroundColor: theme.surface,
            borderColor: theme.line,
            borderRadius: readerRadii.content,
            borderWidth: StyleSheet.hairlineWidth,
            marginBottom: last ? 12 : 0,
            padding: 8
          },
          panel
        ]}
        testID="topic-terminal-tab-panel"
      >
        {children}
      </ContentFrame>
    );
  }
  if (frame.kind === 'list') {
    return <View style={{ marginBottom: last ? 10 : 0, marginTop: first ? 6 : 0 }}>{children}</View>;
  }
  if (frame.kind === 'listItem') {
    const marker = frame.marker === undefined ? '•' : `${frame.marker}.`;
    const markerWidth = Math.round(28 * settings.fontScale);
    return (
      <View style={{ flexDirection: 'row', marginBottom: last ? 2 : 0 }}>
        <Text
          style={{
            color: theme.ink,
            fontFamily: fontFamilyValue(settings.fontFamily),
            ...textSizeStyle(
              Math.round(16 * settings.fontScale),
              Math.round(16 * settings.fontScale * lineHeightMultiplier(settings.lineHeight))
            ),
            width: markerWidth
          }}
        >
          {first ? marker : ''}
        </Text>
        <View style={flexBody}>
          <ForumContentWidthBoundary width={Math.max(1, contentWidth - markerWidth)}>
            {children}
          </ForumContentWidthBoundary>
        </View>
      </View>
    );
  }
  if (frame.kind === 'callout') {
    const palette = forumCalloutPalette(frame.calloutType, theme);
    return (
      <ContentFrame
        style={[
          {
            backgroundColor: palette.backgroundColor,
            borderColor: palette.borderColor,
            borderRadius: readerRadii.content,
            borderWidth: StyleSheet.hairlineWidth,
            marginBottom: last ? 12 : 0,
            marginTop: 0,
            overflow: 'hidden',
            paddingBottom: last ? 12 : 0,
            paddingLeft: 12,
            paddingRight: 12,
            paddingTop: 0
          },
          panel
        ]}
        testID="forum-callout-body"
      >
        {children}
      </ContentFrame>
    );
  }
  if (frame.kind === 'details') {
    return (
      <ContentFrame style={[styles.detailsPanel, panel]}>
        <ContentFrame style={[styles.detailsPanelBody, { paddingBottom: last ? 10 : 0 }]}>{children}</ContentFrame>
      </ContentFrame>
    );
  }
  return (
    <ContentFrame
      style={{
        borderLeftColor: theme.lineStrong,
        borderLeftWidth: 2,
        marginBottom: last ? 10 : 0,
        marginTop: first ? 10 : 0,
        paddingBottom: last ? 2 : 0,
        paddingLeft: 12,
        paddingRight: 4,
        paddingTop: first ? 2 : 0
      }}
      testID="topic-blockquote-frame"
    >
      {children}
    </ContentFrame>
  );
}

function wrapAncestorFrames(children: ReactNode, frames: readonly ForumContentAncestorFrame[]) {
  return frames.reduceRight<ReactNode>(
    (content, frame) => (
      <AncestorFrame
        key={`${frame.kind}:${frame.kind === 'terminalTab' && frame.imagePanel ? frame.reportSemanticId : frame.semanticId}`}
        frame={frame}
      >
        {content}
      </AncestorFrame>
    ),
    children
  );
}

function ContentLeaf({
  query = '',
  row,
  selectable,
  trimTrailingBlockSpacing = false
}: Omit<TopicContentBlockProps, 'contentWidth'>) {
  const contentWidth = useForumContentWidth();
  const topicSelectionActive = useTopicSelectionRowActive();
  const textSelectable = selectable ?? !topicSelectionActive;
  const markup = 'html' in row ? row.html : '';
  const html = useMemo(() => (markup && query ? highlightHtml(markup, query) : markup), [markup, query]);
  const source = useMemo(() => ({ html }), [html]);
  if (row.type === 'codeBlock') {
    return <CodeBlock contentWidth={contentWidth} query={query} row={row} selectable={textSelectable} />;
  }
  if (row.type === 'imageGallery') return <TopicImageGallery contentWidth={contentWidth} row={row} />;
  if (row.type === 'disclosureHeader') return <DisclosureHeader row={row} selectable={textSelectable} />;
  if (row.type === 'terminalReportHeader') return <TerminalReportHeader row={row} />;

  const rendered = (
    <TopicContentPresentationProvider
      mediaGroup={isMediaGroupRow(row)}
      continuation={row.type === 'richText' && row.prosePart ? row.prosePart : 'only'}
      previousSiblingTag={row.type === 'richText' ? row.previousSiblingTag : undefined}
      trimTrailing={trimTrailingBlockSpacing}
    >
      <RenderHTMLSource contentWidth={contentWidth} source={source} />
    </TopicContentPresentationProvider>
  );
  return row.type === 'table' ? (
    <TopicTableSemanticBoundary columns={row.columns} part={row.part} semanticId={row.semanticId}>
      {rendered}
    </TopicTableSemanticBoundary>
  ) : (
    <TopicTableRowKeyContext.Provider value={row.keySuffix}>{rendered}</TopicTableRowKeyContext.Provider>
  );
}

const MemoizedPanelLeaf = memo(ContentLeaf);

export function TopicContentBlock({ contentWidth, ...props }: TopicContentBlockProps) {
  const scope = useTopicSplitDisclosureScopeKey();
  const frame = terminalImagePanelFrame(props.row);
  const leaf = frame ? (
    <TerminalImagePanel
      key={`${scope}:${frame.reportSemanticId}`}
      row={props.row}
      render={(row) => <MemoizedPanelLeaf {...props} row={row} />}
    />
  ) : (
    <ContentLeaf {...props} />
  );
  return (
    <ForumContentWidthBoundary width={contentWidth}>
      {wrapAncestorFrames(leaf, props.row.ancestorFrames)}
    </ForumContentWidthBoundary>
  );
}

export const MemoizedTopicContentBlock = memo(TopicContentBlock);
