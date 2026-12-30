import { describe, expect, it } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';
import { compiledForumContent } from '../../helpers/forumContent';
import {
  TopicSplitDisclosureProvider,
  TopicSplitDisclosureScope,
  useTopicSplitDisclosureStore,
  useTopicTerminalReport
} from '@/features/topic/rendering/TopicSplitDisclosure';

describe('topic disclosure ownership', () => {
  it('keeps the current disclosure and tab when a callback from a retired topic arrives', async () => {
    const hook = await renderHook(({ topic }: { topic: string }) => useTopicSplitDisclosureStore(topic), {
      initialProps: { topic: 'first' }
    });
    const retired = hook.result.current;
    for (const topic of ['second', 'first']) {
      await hook.rerender({ topic });
      expect(hook.result.current.activeTabByKey.report).toBeUndefined();
      expect(hook.result.current.expandedByKey.details).toBeUndefined();
      await act(() => {
        hook.result.current.selectTab('report', 'second');
        hook.result.current.toggle('details', false);
      });
      await act(() => {
        retired.selectTab('report', 'first');
        retired.toggle('details', false);
      });
      expect(hook.result.current.activeTabByKey.report).toBe('second');
      expect(hook.result.current.expandedByKey.details).toBe(true);
    }
  });

  it('shows the last tab tapped before the first selection has rendered', async () => {
    const hook = await renderHook(() => useTopicTerminalReport({ defaultTabId: 'basic', semanticId: 'report' }), {
      wrapper: function ReportScope({ children }) {
        const store = useTopicSplitDisclosureStore('topic');
        return (
          <TopicSplitDisclosureProvider value={store}>
            <TopicSplitDisclosureScope scopeKey="opening">{children}</TopicSplitDisclosureScope>
          </TopicSplitDisclosureProvider>
        );
      }
    });
    await act(() => {
      hook.result.current.select('ip');
      hook.result.current.select('basic');
    });
    expect(hook.result.current.activeTabId).toBe('basic');
  });

  it('leaves the displayed report in place if Android has already received a newer tap', async () => {
    const hook = await renderHook(() => useTopicSplitDisclosureStore('topic'));
    const tap = (id: string, accepted: boolean) =>
      act(() => hook.result.current.selectTab('report', id, { defaultTabId: 'basic', confirm: async () => accepted }));
    await tap('ip', true);
    await tap('basic', false);
    expect(hook.result.current.activeTabByKey.report).toBe('ip');
    await tap('ip', true);
    expect(hook.result.current.activeTabByKey.report).toBe('ip');
    await tap('basic', true);
    expect(hook.result.current.activeTabByKey.report).toBe('basic');
  });

  it('does not send a prepared tab to Android after its report was replaced (TOPIC-01)', async () => {
    const { promise: ready, resolve: finish } = Promise.withResolvers<void>();
    let confirmed = false;
    const report = (title: string) =>
      compiledForumContent({
        html: `<forum-terminal-report><forum-terminal-tab title="${title}"><p>body</p></forum-terminal-tab></forum-terminal-report>`,
        role: 'opening',
        source: 'nodeseek'
      }).rows;
    const blocks = (title: string) =>
      new Map([
        ['report', report(title)],
        ['other', report('Other')]
      ]);
    const hook = await renderHook(
      ({ current }: { current: ReturnType<typeof blocks> }) =>
        useTopicSplitDisclosureStore('topic', undefined, undefined, current),
      { initialProps: { current: blocks('First') } }
    );
    await act(() =>
      hook.result.current.selectTab('report', 'node-0-tab-0', {
        ready,
        confirm: async () => {
          confirmed = true;
          return true;
        }
      })
    );
    await act(() => hook.result.current.selectTab('other', 'node-0-tab-0', { ready }));
    await hook.rerender({ current: blocks('Replacement') });
    await hook.rerender({ current: blocks('First') });
    await act(async () => {
      finish();
      await ready;
    });
    expect(confirmed).toBe(false);
    expect(hook.result.current.activeTabByKey.report).toBeUndefined();
    expect(hook.result.current.activeTabByKey.other).toBe('node-0-tab-0');
  });
});
