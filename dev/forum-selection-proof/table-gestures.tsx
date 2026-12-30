import { registerRootComponent } from 'expo';
import { useCallback, useMemo, useRef, useState, type RefObject } from 'react';
import { Button, PixelRatio, Pressable, Text, View, useWindowDimensions, type ViewInstance } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { RenderHTMLConfigProvider, TRenderEngineProvider, type CustomBlockRenderer } from 'react-native-render-html';
import { compiledForumContent } from '../../tests/helpers/forumContent';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { TopicContentBlock } from '@/features/topic/components/TopicContentBlock';
import { TopicCopySurface } from '@/features/topic/components/TopicCopySurface';
import { createHtmlCustomElementModels } from '@/features/topic/rendering/htmlElementModels';
import { TopicSplitDisclosureScope } from '@/features/topic/rendering/TopicSplitDisclosure';
import { createTopicTableRenderers, TopicTableScrollProvider } from '@/features/topic/rendering/topicTableRenderers';
import {
  TopicSelectionRowProvider,
  TopicSelectionSurface,
  useTopicSelectionRowRef
} from '@/features/topic/selection/TopicSelectionSurface';
import { createTopicTableStyles } from '@/features/topic/styles';
import { TopicSelectionBackProvider } from '@/features/topic/useTopicRouteBeforeRemove';
import { buildHtmlRenderingStyles } from '@/ui/content/forumHtmlStyles';
import { TOPIC_DETAIL_LIST_PERFORMANCE_PROPS } from '@/ui/list/performance';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createTheme, resolveReaderStyleSettings } from '@/ui/theme/tokens';

const settings = resolveReaderStyleSettings(createEmptyReaderData().settings);
const theme = createTheme(settings);
const htmlStyles = buildHtmlRenderingStyles({ settings, theme });
const models = createHtmlCustomElementModels(settings.lineHeight);
const tableRenderers = createTopicTableRenderers({ minColumnWidth: 104, styles: createTopicTableStyles(theme) });
const listItems = ['intro', 'table', 'end'] as const;
const intro = compiledForumContent({ html: '<p>Intro</p>', role: 'opening', source: 'nodeseek' }).rows[0]!;

function Intro() {
  const marker = useTopicSelectionRowRef('intro');
  return (
    <View ref={marker.ref} nativeID={marker.nativeID} collapsable={false} style={{ height: 270 }}>
      <Text>Intro</Text>
    </View>
  );
}

function TableRow({
  opening,
  width,
  row,
  copy,
  rowRef
}: {
  opening: boolean;
  width: number;
  row: Extract<ReturnType<typeof compiledForumContent>['rows'][number], { type: 'table' | 'codeBlock' }>;
  copy: () => void;
  rowRef: RefObject<ViewInstance | null>;
}) {
  const marker = useTopicSelectionRowRef(opening ? 'table' : undefined);
  const content = <TopicContentBlock contentWidth={width} row={row} selectable={false} />;
  return (
    <TopicSelectionRowProvider active={opening}>
      <View ref={rowRef} nativeID={marker.nativeID} collapsable={false}>
        {opening ? (
          content
        ) : (
          <TopicCopySurface ownerKey={row.semanticId} onCopy={copy}>
            {content}
          </TopicCopySurface>
        )}
      </View>
    </TopicSelectionRowProvider>
  );
}

type NativeElement = NonNullable<ViewInstance['firstElementChild']>;

function codeScroller(root: NativeElement): NativeElement | undefined {
  if (root.tagName.toLowerCase().includes('scrollview')) return root;
  for (const child of Array.from(root.children)) {
    const scroll = codeScroller(child);
    if (scroll) return scroll;
  }
}

function TableScene({ opening, wide, code }: { opening: boolean; wide: boolean; code: boolean }) {
  const { width, height } = useWindowDimensions();
  const list = useRef<FlashListRef<string>>(null);
  const anchor = useRef<ViewInstance>(null);
  const rowRef = useRef<ViewInstance>(null);
  const counts = useRef({ selects: 0, copies: 0, childTaps: 0, childHolds: 0, active: false, samples: 0 });
  const [reading, setReading] = useState('waiting');
  const row = useMemo(() => {
    const cells = (
      wide ? ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'] : ['Alpha', 'Bravo']
    ).map((label, i) => (i === 0 ? '<td><p>Alpha</p></td>' : `<td>${label}</td>`));
    const compiled = compiledForumContent({
      html: code
        ? `<pre><code>${'const result = read(value); '.repeat(wide ? 12 : 1)}</code></pre>`
        : `<table><tbody><tr>${cells.join('')}</tr></tbody></table>`,
      role: opening ? 'opening' : 'reply',
      source: 'nodeseek'
    });
    const table = compiled.rows[0];
    if (table?.type !== 'table' && table?.type !== 'codeBlock') throw new Error('Expected a table or code block');
    return table;
  }, [opening, wide, code]);
  const items = useMemo(
    () => [
      { documentId: 'opening' as const, rowKey: 'intro', selectionToken: intro.selectionToken },
      ...(opening ? [{ documentId: 'opening' as const, rowKey: 'table', selectionToken: row.selectionToken }] : [])
    ],
    [opening, row]
  );
  const renderers = useMemo(() => {
    // Measure the first cell's actual Fabric position independently of the scroll handler.
    const paragraph: CustomBlockRenderer = ({ TDefaultRenderer, ...props }) => (
      <View ref={anchor} collapsable={false}>
        <TDefaultRenderer {...props} />
        <Pressable
          testID="table-cell-action"
          accessibilityRole="button"
          accessibilityLabel="Cell action"
          onPress={() => {
            counts.current.childTaps++;
          }}
          onLongPress={() => {
            counts.current.childHolds++;
          }}
        >
          <Text>Cell action</Text>
        </Pressable>
      </View>
    );
    return { ...tableRenderers, p: paragraph };
  }, []);
  const reportSelection = useCallback((cancel: (() => void) | null) => {
    if (cancel && !counts.current.active) counts.current.selects++;
    counts.current.active = !!cancel;
  }, []);
  const copy = useCallback(() => {
    counts.current.copies++;
  }, []);
  function sample() {
    function report(x: number, y: number) {
      const { selects, copies, childTaps, childHolds, active } = counts.current;
      setReading(
        JSON.stringify({
          sample: ++counts.current.samples,
          opening,
          wide,
          code,
          x,
          y,
          selects,
          copies,
          childTaps,
          childHolds,
          active,
          density: PixelRatio.get()
        })
      );
    }
    if (code && rowRef.current) {
      const scroll = codeScroller(rowRef.current);
      if (scroll) {
        const rect = scroll.getBoundingClientRect();
        report(rect.x - scroll.scrollLeft, rect.y);
      }
    } else anchor.current?.measureInWindow(report);
  }
  return (
    <>
      <Button title="Measure" onPress={sample} />
      <View style={{ height: 24, overflow: 'hidden' }}>
        <Text testID="table-gesture-reading">{reading}</Text>
      </View>
      <TopicSelectionBackProvider value={reportSelection}>
        <TopicTableScrollProvider>
          <TopicSplitDisclosureScope scopeKey={opening ? 'opening' : 'reply'}>
            <TopicSelectionSurface active items={items} listRef={list} sessionKey="table-gestures">
              <TRenderEngineProvider
                customHTMLElementModels={models}
                tagsStyles={htmlStyles.htmlTagsStyles}
                baseStyle={htmlStyles.htmlBaseStyle}
              >
                <RenderHTMLConfigProvider renderers={renderers} defaultTextProps={{ selectable: false }}>
                  <FlashList<string>
                    {...TOPIC_DETAIL_LIST_PERFORMANCE_PROPS}
                    keyboardShouldPersistTaps="handled"
                    ref={list}
                    data={listItems}
                    keyExtractor={(item) => item}
                    getItemType={(item) => item}
                    onLoad={() => list.current?.scrollToOffset({ offset: 130, animated: false })}
                    renderItem={({ item }) =>
                      item === 'intro' ? (
                        <Intro />
                      ) : item === 'table' ? (
                        <TableRow opening={opening} width={width - 32} row={row} copy={copy} rowRef={rowRef} />
                      ) : (
                        <View style={{ height: height * 2 }} />
                      )
                    }
                    contentContainerStyle={{ paddingHorizontal: 16 }}
                  />
                </RenderHTMLConfigProvider>
              </TRenderEngineProvider>
            </TopicSelectionSurface>
          </TopicSplitDisclosureScope>
        </TopicTableScrollProvider>
      </TopicSelectionBackProvider>
    </>
  );
}

function TableGestureProof() {
  const [opening, setOpening] = useState(true);
  const [wide, setWide] = useState(true);
  const [code, setCode] = useState(false);
  const [generation, setGeneration] = useState(0);
  return (
    <GestureHandlerRootView style={{ flex: 1, paddingTop: 50, backgroundColor: 'white' }}>
      <View style={{ flexDirection: 'row' }}>
        <Button title={opening ? 'Opening' : 'Reply'} onPress={() => setOpening(!opening)} />
        <Button title={wide ? 'Wide' : 'Narrow'} onPress={() => setWide(!wide)} />
        <Button title={code ? 'Code' : 'Table'} onPress={() => setCode(!code)} />
        <Button title="Reset" onPress={() => setGeneration(generation + 1)} />
      </View>
      <ReaderStyleProvider value={{ settings, theme }}>
        <TableScene key={`${opening}:${wide}:${code}:${generation}`} opening={opening} wide={wide} code={code} />
      </ReaderStyleProvider>
    </GestureHandlerRootView>
  );
}

registerRootComponent(TableGestureProof);
