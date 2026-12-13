import { expect, it, jest } from '@jest/globals';
import { fireEvent, render } from '../render';
import { compileForumContent } from '@/domain/forum/topicContentSplit';
import { TopicContentBlock } from '@/features/topic/components/TopicContentBlock';
import {
  TopicSplitDisclosureProvider,
  TopicSplitDisclosureScope,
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
    readonly width = 180;
    readonly height: number;
    constructor(text: string, _styles: string, _fontSize: number, lineHeight: number) {
      this.text = text;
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

it('binds the selected terminal body to the same native report as the tapped tab across list row replacements', async () => {
  const [sample, ...rows] = compileForumContent({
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
  function Fixture() {
    const store = useTopicSplitDisclosureStore('topic');
    return (
      <TopicSplitDisclosureProvider value={store}>
        <TopicSplitDisclosureScope scopeKey="opening">
          {code}
          {rows.map(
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
  const runs = screen.getByText('unchanged').props.children;
  expect(runs).toHaveLength(3);
  await fireEvent.press(screen.getByRole('tab', { name: 'IP' }));
  expect(screen.getByText('unchanged').props.children === runs).toBe(true);
  expect(screen.getByLabelText('IP text').props.report).toBe(report);
  expect(screen.getByRole('tab', { name: 'IP', selected: true })).toBeTruthy();
});

it('supplies a drawable report and its final dimensions together on the first render of each panel', async () => {
  const Renderer = TerminalText;
  if (!Renderer) throw new Error('Expected the Android terminal renderer');
  const props = (text: string) => {
    const [row] = compileForumContent({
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
