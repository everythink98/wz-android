import { prepareReplyContent } from '@/domain/forum/topicContentSplit';
import { expect, it, jest } from '@jest/globals';
import { fireEvent, render } from '../render';
import { createTestReply } from '../../helpers/topicFixtures';
import { compiledForumContent } from '../../helpers/forumContent';
import { TopicContentBlock } from '@/features/topic/components/TopicContentBlock';
import { topicListContentScope, type TopicListItem } from '@/features/topic/model/topicListModel';
import { buildAcceptedAnswerContentItems } from '@/features/topic/model/topicOpeningPresentation';
import {
  createTerminalTabPreparer,
  TopicSplitDisclosureProvider,
  TopicSplitDisclosureScope,
  topicDisclosureBlocks,
  topicSemanticRowVisible,
  useTopicSplitDisclosureStore
} from '@/features/topic/rendering/TopicSplitDisclosure';
import { prepareTerminalText, TerminalText } from '@/features/topic/rendering/TerminalText';

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));

jest.mock('expo-modules-core', () => {
  const actual = jest.requireActual<typeof import('expo-modules-core')>('expo-modules-core');
  const { createElement } = require('react') as typeof import('react');
  const { View } = require('react-native') as typeof import('react-native');
  class Document {
    readonly text: string;
    readonly styles: unknown;
    readonly width = 180;
    readonly height: number;
    constructor(text: string, styles: string, _fontSize: number, lineHeight: number) {
      this.text = text;
      this.styles = JSON.parse(styles);
      this.height = text.split('\n').length * lineHeight;
    }
  }
  return {
    ...actual,
    requireOptionalNativeModule: (name: string) =>
      name === 'ForumTerminalText'
        ? {
            configurationKey: () => 1,
            Document,
            Report: class {
              choose = async () => true;
            },
            prepareAsync: async (...args: ConstructorParameters<typeof Document>) => new Document(...args)
          }
        : actual.requireOptionalNativeModule(name),
    requireNativeViewManager: (name: string, viewName?: string) => {
      if (name !== 'ForumTerminalText') return actual.requireNativeViewManager(name, viewName);
      if (viewName === 'ReportHeader')
        return (props: React.ComponentProps<typeof View>) => createElement(View, { ...props, testID: 'report-tabs' });
      return ({ document, ...props }: React.ComponentProps<typeof View> & { document: { text: string } }) =>
        createElement(View, { ...props, accessibilityLabel: document.text });
    }
  };
});

it('prepares only the tapped report across replies, opening reports and the accepted answer (TOPIC-01)', async () => {
  const report = (label: string) =>
    '<forum-terminal-report>' +
    '<forum-terminal-tab title="Basic"><div class="forum-terminal-code">Basic</div></forum-terminal-tab>' +
    `<forum-terminal-tab title="IP"><div class="forum-terminal-code">${label} result</div></forum-terminal-tab>` +
    '</forum-terminal-report>';
  const rows = (html: string) =>
    compiledForumContent({ html, role: 'opening', source: 'nodeseek' }).rows.map((row) => {
      if (row.type !== 'terminalReportHeader' && row.type !== 'codeBlock') throw new Error('Expected terminal row');
      return row;
    });
  const openingRows = rows(report('first') + report('second'));
  const opening: TopicListItem[] = openingRows.map((row) => ({
    type: 'topicContent',
    key: row.keySuffix,
    content: { type: 'content', key: row.keySuffix, row }
  }));
  const quote = rows(report('quote')).map<TopicListItem>((row) => ({
    type: 'topicQuoteContent',
    instanceKey: 'quote-1',
    source: 'nodeseek',
    key: 'quote-' + row.keySuffix,
    content: { type: 'content', key: row.keySuffix, row }
  }));
  const answer = buildAcceptedAnswerContentItems({
    floor: 2,
    source: 'linuxdo',
    reply: prepareReplyContent(createTestReply(2, 'answer', report('accepted')), 'linuxdo')
  });
  let unrelatedReads = 0;
  const replies: TopicListItem[] = [];
  for (let floor = 3; floor < 53; floor++) {
    const html = report('reply-' + floor);
    const reply = createTestReply(floor, 'reader', html);
    const parts = rows(html);
    parts.forEach((row, index) => {
      const content =
        floor === 3
          ? row
          : new Proxy(row, {
              get(target, field) {
                unrelatedReads++;
                return Reflect.get(target, field);
              }
            });
      replies.push({
        type: 'replyContent',
        key: floor + ':' + row.keySuffix,
        content,
        reply,
        replyFloor: floor,
        first: index === 0,
        last: index === parts.length - 1
      });
    });
  }
  const blocks = topicDisclosureBlocks([...opening, ...quote], replies, answer.previewItems);
  expect(unrelatedReads).toBeGreaterThan(0);
  unrelatedReads = 0;
  const prepare = createTerminalTabPreparer(blocks, {
    fontScale: 1,
    highlightColor: '#ffee33',
    replyHighlightQuery: 'reply-3 result -other'
  });
  const headers = openingRows.filter((row) => row.type === 'terminalReportHeader');
  const open = async (scope: string, index: number, expected: string, highlights: [number, number][] = []) => {
    const header = headers[index];
    const publish = jest.fn();
    await prepare?.(scope, header.semanticId, header.tabs[1].id, publish);
    expect(publish).toHaveBeenCalledTimes(1);
    const styles = highlights.map(([start, end]) =>
      expect.objectContaining({ start, end, background: expect.any(Number) })
    );
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ text: expected, styles }));
  };
  await open(topicListContentScope(replies[0]), 0, 'reply-3 result', [
    [0, 7],
    [8, 14]
  ]);
  await open('opening', 1, 'second result');
  await open('accepted-answer', 0, 'accepted result', [[9, 15]]);
  await open(topicListContentScope(quote[0]), 0, 'quote result', [[6, 12]]);
  await open('opening', 0, 'first result');
  expect(unrelatedReads).toBe(0);
});

it('binds the selected terminal body to the same native report as the tapped tab across list row replacements', async () => {
  const [sample, ...rows] = compiledForumContent({
    html:
      '<pre><code>unchanged</code></pre><forum-terminal-report>' +
      ['Basic', 'IP']
        .map(
          (tab) =>
            `<forum-terminal-tab title="${tab}"><div class="forum-terminal-code">${tab} text</div></forum-terminal-tab>`
        )
        .join('') +
      '</forum-terminal-report>',
    role: 'opening',
    source: 'nodeseek'
  }).rows;
  if (sample?.type !== 'codeBlock') throw new Error('Expected a code block');
  const code = <TopicContentBlock row={sample} query="change" contentWidth={320} />;
  function Fixture({ mounted = true, topic = 'topic' }: { mounted?: boolean; topic?: string }) {
    const store = useTopicSplitDisclosureStore(topic);
    return (
      <TopicSplitDisclosureProvider value={store}>
        <TopicSplitDisclosureScope scopeKey="opening">
          {code}
          {mounted &&
            rows.map(
              (row) =>
                (row.type === 'terminalReportHeader' || row.type === 'codeBlock') &&
                topicSemanticRowVisible(row, 'opening', store) && (
                  <TopicContentBlock key={row.keySuffix} row={row} contentWidth={320} />
                )
            )}
        </TopicSplitDisclosureScope>
      </TopicSplitDisclosureProvider>
    );
  }
  const screen = await render(<Fixture />);
  const report = screen.getByTestId('report-tabs').props.report;
  expect(report).toBeDefined();
  expect(screen.getByLabelText('Basic text').props.report).toBe(report);
  await fireEvent.press(screen.getByRole('tab', { name: 'IP' }));
  expect(screen.getByLabelText('IP text').props.report).toBe(report);
  await screen.rerender(<Fixture mounted={false} />);
  expect(screen.queryByLabelText('IP text')).toBeNull();
  await screen.rerender(<Fixture />);
  expect(screen.getByRole('tab', { name: 'IP', selected: true })).toBeTruthy();
  expect(screen.getByLabelText('IP text').props.report).toBe(screen.getByTestId('report-tabs').props.report);
  await screen.rerender(<Fixture topic="next" />);
  expect(screen.getByRole('tab', { name: 'Basic', selected: true })).toBeTruthy();
  expect(screen.queryByLabelText('IP text')).toBeNull();
});

it('supplies a drawable report and its final dimensions together on the first render of each panel', async () => {
  const Renderer = TerminalText;
  if (!Renderer) throw new Error('Expected the Android terminal renderer');
  const props = (text: string) => {
    const [row] = compiledForumContent({
      html: `<div class="forum-terminal-code">${text}</div>`,
      role: 'opening',
      source: 'nodeseek'
    }).rows;
    if (row?.type !== 'codeBlock') throw new Error('Expected a terminal code block');
    return { row, query: '', highlightColor: '#ffee33', fontScale: 1, insetLeft: 14, insetTop: 12, selectable: true };
  };
  const basic = props('basic'),
    ip = props('IP<br><br>AS');
  const screen = await render(<Renderer {...basic} />);
  expect(screen.getByLabelText('basic')).toHaveStyle({ height: 19, minWidth: 180 });
  await prepareTerminalText(ip);
  await screen.rerender(<Renderer {...ip} />);
  expect(screen.getByLabelText('IP\n\nAS')).toHaveStyle({ height: 57, minWidth: 180 });
});
