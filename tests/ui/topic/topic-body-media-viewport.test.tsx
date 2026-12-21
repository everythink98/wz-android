import { describe, expect, it, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';
import { useEffect } from 'react';
import { prepareReplyContent } from '@/domain/forum/topicContentSplit';
import type { TopicListItem } from '@/features/topic/model/topicListModel';
import { buildAcceptedAnswerContentItems } from '@/features/topic/model/topicOpeningPresentation';
import { sameMediaSequence } from '@/features/topic/media/mediaSequence';
import { useTopicBodyMediaViewport } from '@/features/topic/media/useTopicBodyMediaViewport';

describe('Topic body media viewport', () => {
  it('skips member reads for an unchanged media sequence', () => {
    const read = jest.fn(() => 'answer:0');
    const keys = ['answer:0'];
    Object.defineProperty(keys, 0, { get: read });

    expect(sameMediaSequence(keys, keys)).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(sameMediaSequence(keys, ['replacement'])).toBe(false);
  });

  it('keeps the viewport stable without revisiting offscreen rows on repeated observations', async () => {
    let renders = 0;
    const items: TopicListItem[] = Array.from({ length: 128 }, (_, index) => ({
      key: `answer:${index}`,
      type: 'topicAcceptedAnswer',
      content: [],
      preview: true
    }));
    const first = items[0];
    const readOffscreen = jest.fn(() => first);
    Object.defineProperty(items, 0, { get: readOffscreen });
    const hook = await renderHook(() => {
      useEffect(() => {
        renders++;
      });
      return useTopicBodyMediaViewport({ items, sessionIdentity: 'topic:1' });
    });
    const target = items[64];
    const observe = () =>
      act(() =>
        hook.result.current.observeViewableItems({ viewableItems: [{ index: 64, isViewable: true, item: target }] })
      );

    await observe();
    expect(hook.result.current.visibleRowKeys).toEqual([target.key]);
    const viewport = hook.result.current.viewportRowKeys;
    expect(viewport).toContain(target.key);
    const initialRenders = renders;
    readOffscreen.mockClear();

    await observe();

    expect(hook.result.current.viewportRowKeys).toEqual(viewport);
    expect(hook.result.current.visibleRowKeys).toEqual([target.key]);
    expect(readOffscreen).not.toHaveBeenCalled();
    expect(renders).toBe(initialRenders);
  });

  it('preserves upward media prefetch through prepend and follows a later downward move', async () => {
    let renderCount = 0;
    const items: TopicListItem[] = Array.from({ length: 1_000 }, (_, index) => ({
      key: `row:${index}`,
      type: 'topicPostlude'
    }));
    const hook = await renderHook(
      ({ currentItems, identity }: { currentItems: TopicListItem[]; identity: string }) => {
        useEffect(() => {
          renderCount += 1;
        });
        return useTopicBodyMediaViewport({ items: currentItems, sessionIdentity: identity });
      },
      { initialProps: { currentItems: items, identity: 'topic:prepend' } }
    );
    const observe = async (item: TopicListItem, index: number) =>
      act(() => hook.result.current.observeViewableItems({ viewableItems: [{ item, index, isViewable: true }] }));
    await observe(items[600], 600);
    await observe(items[599], 599);
    const upwardWindow = hook.result.current.viewportRowKeys;
    expect(upwardWindow).toEqual(['row:599', 'row:598', 'row:597', 'row:600']);

    const earlierItems: TopicListItem[] = Array.from({ length: 30 }, (_, index) => ({
      key: `earlier:${index}`,
      type: 'topicPostlude'
    }));
    await hook.rerender({ currentItems: [...earlierItems, ...items], identity: 'topic:prepend' });
    const rendersAfterPrepend = renderCount;
    await observe(items[599], 629);
    expect(hook.result.current.visibleRowKeys).toEqual(['row:599']);
    expect(hook.result.current.viewportRowKeys).toBe(upwardWindow);
    expect(hook.result.current.viewportRowKeys).toEqual(['row:599', 'row:598', 'row:597', 'row:600']);
    expect(renderCount).toBe(rendersAfterPrepend);

    await observe(items[600], 630);
    expect(hook.result.current.visibleRowKeys).toEqual(['row:600']);
    expect(hook.result.current.viewportRowKeys).toEqual(['row:600', 'row:601', 'row:602', 'row:599']);
    const downwardWindow = hook.result.current.viewportRowKeys;
    const rendersAfterDownwardMove = renderCount;
    await observe(items[600], 630);
    expect(hook.result.current.viewportRowKeys).toBe(downwardWindow);
    expect(renderCount).toBe(rendersAfterDownwardMove);

    const withoutPrevious = [...earlierItems, ...items].filter((item) => item.key !== 'row:600');
    await hook.rerender({ currentItems: withoutPrevious, identity: 'topic:prepend' });
    await observe(items[599], 629);
    expect(hook.result.current.viewportRowKeys).toEqual(['row:599', 'row:598', 'row:597', 'row:601']);
    const retired = hook.result.current.observeViewableItems;
    await hook.rerender({ currentItems: withoutPrevious, identity: 'topic:new-session' });
    await observe(items[599], 629);
    expect(hook.result.current.viewportRowKeys).toEqual(['row:599', 'row:601', 'row:602', 'row:598']);
    const newWindow = hook.result.current.viewportRowKeys;
    await act(() => retired({ viewableItems: [{ item: items[595], index: 625, isViewable: true }] }));
    expect(hook.result.current.viewportRowKeys).toBe(newWindow);
    expect(hook.result.current.visibleRowKeys).toEqual(['row:599']);
  });

  it('keeps the accepted-answer viewport key through preview and full-content changes', async () => {
    const { fullItems, previewItems } = buildAcceptedAnswerContentItems({
      floor: 2,
      reply: prepareReplyContent(
        {
          author: 'alice',
          contentHtml: Array.from(
            { length: 5 },
            (_, index) => `<p><img src="https://img.example/${index}.jpg"></p>`
          ).join(''),
          createdAt: '2026-08-09T00:00:00.000Z',
          floor: 2
        },
        'linuxdo',
        'accepted-answer'
      ),
      source: 'linuxdo'
    });
    expect(fullItems.length).toBeGreaterThan(previewItems.length);
    const accepted: TopicListItem = {
      key: 'accepted-answer:topic:1:2',
      type: 'topicAcceptedAnswer',
      content: previewItems,
      preview: true
    };
    const items: TopicListItem[] = [{ key: 'before', type: 'topicPostlude' }, accepted];
    const hook = await renderHook(
      ({ currentItems }: { currentItems: TopicListItem[] }) =>
        useTopicBodyMediaViewport({ items: currentItems, sessionIdentity: 'topic:1' }),
      { initialProps: { currentItems: items } }
    );
    await act(() =>
      hook.result.current.observeViewableItems({ viewableItems: [{ item: accepted, index: 1, isViewable: true }] })
    );

    const full: TopicListItem = { ...accepted, content: fullItems, preview: false };
    await hook.rerender({ currentItems: [items[0], full] });
    expect(hook.result.current.visibleRowKeys).toEqual([accepted.key]);
    expect(hook.result.current.viewportRowKeys).toContain(accepted.key);

    await hook.rerender({ currentItems: items });
    expect(hook.result.current.visibleRowKeys).toEqual([accepted.key]);
    expect(hook.result.current.viewportRowKeys).toContain(accepted.key);
  });
});
