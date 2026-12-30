import { expect, it } from 'vitest';
import { createNotificationConversationHistory, type ConversationHistoryView } from './notificationConversationHistory';

function conversation() {
  let view: ConversationHistoryView;
  const flow = createNotificationConversationHistory((next) => {
    view = next;
  });
  return { flow, commit: () => flow.observedCommit(view.history) };
}

function mergeDisjointPages(count: number) {
  const { flow, commit } = conversation();
  let reads = 0;
  const page = (index: number) =>
    Array.from({ length: 30 }, (_, offset) => ({
      get id() {
        reads++;
        return String(index * 30 + offset);
      },
      author: 'member',
      createdAt: null
    }));
  flow.latest(1, page(count - 1), String(count - 1));
  commit();
  const original = flow.committed!.messages;
  for (let index = count - 2; index >= 0; index--) {
    const earlier = flow.beginPage('earlier', 1)!;
    flow.receivedEarlier(earlier.controller, { messages: page(index), olderCursor: index ? String(index) : null });
    commit();
  }
  return { messages: flow.committed!.messages, reads, original };
}
it('prepends disjoint pages in order without mutating prior snapshots or reindexing every message', () => {
  const small = mergeDisjointPages(25);
  const large = mergeDisjointPages(100);
  expect(Array.from(large.messages, ({ id }) => id)).toEqual(Array.from({ length: 3000 }, (_, id) => String(id)));
  // Four times the input allows linear indexing with some headroom, not a full rescan per page.
  expect(large.reads).toBeLessThanOrEqual(small.reads * 5);
  expect(large.original.map(({ id }) => id)).toEqual(Array.from({ length: 30 }, (_, id) => String(2970 + id)));
});

it('deduplicates against a refreshed window of the same size and within the next page', () => {
  const { flow, commit } = conversation();
  const message = (id: string, contentText = id) => ({ id, contentText, author: 'member', createdAt: null });
  flow.latest(1, [message('2'), message('3')], '2', '3');
  commit();
  const earlier = flow.beginPage('earlier', 1)!;
  flow.receivedEarlier(earlier.controller, { messages: [message('1')], olderCursor: null });
  commit();
  flow.latest(1, [message('2'), message('4')], '2', '4');
  commit();
  const later = flow.beginPage('later', 1)!;
  const updated = message('4', 'edited');
  flow.receivedLater(later.controller, { messages: [updated, message('5')], newerCursor: '5' });
  commit();
  expect(flow.committed?.messages).toEqual([message('1'), message('2'), updated, message('5')]);
  const last = flow.beginPage('later', 1)!;
  const latest = message('6', 'edited');
  flow.receivedLater(last.controller, { messages: [message('6'), latest], newerCursor: null });
  commit();
  expect(flow.committed?.messages).toEqual([message('1'), message('2'), updated, message('5'), latest]);
});

it('preserves both loaded sides around the original message after an anchored refresh', () => {
  const { flow, commit } = conversation();
  const message = (id: string) => ({ id, author: '系统', createdAt: null });
  const window = [message('2'), message('3'), message('4')];
  flow.latest(0, window, 'earlier', 'later');
  commit();
  const earlier = flow.beginPage('earlier', 0)!;
  flow.receivedEarlier(earlier.controller, { messages: [message('1')], olderCursor: null });
  commit();
  const later = flow.beginPage('later', 0)!;
  expect(flow.beginPage('later', 0)).toBeNull();
  flow.receivedLater(later.controller, { messages: [message('4'), message('5')], newerCursor: 'next' });
  flow.latest(0, window, 'earlier', 'later');
  commit();
  expect(flow.committed?.messages.map(({ id }) => id)).toEqual(['1', '2', '3', '4', '5']);
  expect(flow.committed?.earlier.cursor).toBeNull();
  expect(flow.beginPage('later', 0)?.cursor).toBe('next');
});

it.each(['earlier', 'later'] as const)(
  'retires an obsolete %s request when the latest window replaces its cursors',
  (side) => {
    const { flow, commit } = conversation();
    const message = (id: string) => ({ id, author: 'member', createdAt: null });
    const window = [message('2'), message('3')];
    flow.latest(0, window, 'old-earlier', 'old-later');
    commit();
    const stale = flow.beginPage(side, 0)!;
    flow.latest(0, [...window, message('4')], 'new-earlier');
    commit();
    expect(stale.controller.signal.aborted).toBe(true);
    if (side === 'earlier') flow.receivedEarlier(stale.controller, { messages: [message('stale')], olderCursor: null });
    else flow.receivedLater(stale.controller, { messages: [message('stale')], newerCursor: null });
    expect(flow.committed?.messages.map(({ id }) => id)).toEqual(['2', '3', '4']);
    expect(flow.beginPage('later', 0)).toBeNull();
    expect(flow.beginPage('earlier', 0)?.cursor).toBe('new-earlier');
  }
);

it('waits for the new window to render before accepting a tap from the previous window', () => {
  const { flow, commit } = conversation();
  const message = { id: '2', author: 'member', createdAt: null };
  flow.latest(0, [message], 'old-earlier', 'old-later');
  commit();
  flow.latest(0, [message], 'new-earlier');
  expect(flow.beginPage('later', 0)).toBeNull();
  expect(flow.beginPage('earlier', 0)).toBeNull();
  commit();
  expect(flow.beginPage('earlier', 0)?.cursor).toBe('new-earlier');
  flow.resetScope();
  expect(flow.beginPage('earlier', 0)).toBeNull();
});

it('keeps the newer copy of each message when adjacent pages overlap', () => {
  const { flow, commit } = conversation();
  const message = (id: string, contentText: string) => ({ id, contentText, author: 'member', createdAt: null });
  const second = message('2', 'edited');
  const third = message('3', 'updated');
  flow.latest(0, [second, message('3', 'original')], 'left', 'right');
  commit();
  const earlier = flow.beginPage('earlier', 0)!;
  flow.receivedEarlier(earlier.controller, {
    messages: [message('1', 'first'), message('2', 'original')],
    olderCursor: null
  });
  commit();
  const later = flow.beginPage('later', 0)!;
  flow.receivedLater(later.controller, { messages: [third, message('4', 'last')], newerCursor: null });
  commit();
  expect(flow.committed?.messages).toEqual([message('1', 'first'), second, third, message('4', 'last')]);
});
