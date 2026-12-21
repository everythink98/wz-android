// @vitest-environment jsdom
import { QueryObserver } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { prepareImagePreviewCatalog, projectImagePreviewCatalog } from '@/platform/media/imagePreviewCatalog';
import { createAppQueryClient } from '@/platform/query/serverState';
import { imageTopicKey, prepareImageTopic, topicCount } from '../../../dev/media-pressure-proof/image-cache-workload';

it('retains fifteen distinct compiled topics while warm and drops every inactive query after the client cache interval', async () => {
  vi.useFakeTimers();
  const client = createAppQueryClient();
  const expectedKeys = Array.from({ length: 15 }, (_, index) => imageTopicKey(index + 1));
  const cachedKeys = () =>
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey);
  let release = () => {};
  try {
    for (let number = 1; number <= topicCount; number++) {
      const samples = {
        animation: `https://example.invalid/${number}/animated.gif`,
        photos: Array.from({ length: 7 }, (_, index) => `https://example.invalid/${number}/photo-${index}.jpg`)
      };
      const key = imageTopicKey(number);
      const topic = await client.fetchQuery({ queryKey: key, queryFn: () => prepareImageTopic(number, samples) });
      const previews = topic.preparedContent.contentPlan.previewImages;
      expect(previews).toHaveLength(256);
      expect(new Set(previews.map((image) => image.source)).size).toBe(256);
      expect([
        previews[0].source,
        previews.at(-1)?.source,
        ...previews.slice(1, samples.photos.length).map((image) => image.source)
      ]).toEqual([samples.animation, ...samples.photos]);
      const catalog = projectImagePreviewCatalog(prepareImagePreviewCatalog(previews, 320, 3), {
        contentSource: 'nodeseek',
        readLane: 'authenticated' as const,
        sessionIdentity: 'fixture'
      });
      expect(catalog.items).toHaveLength(256);
      expect(catalog.indexForUrl(samples.photos[0])).toBe(255);
      release();
      release = new QueryObserver(client, { queryKey: key }).subscribe(() => {});
    }
    const warmKeys = cachedKeys();
    expect(warmKeys).toHaveLength(15);
    expect(warmKeys).toEqual(expect.arrayContaining(expectedKeys));
    // The observer models staying inside the last topic while the previous details expire.
    await vi.advanceTimersByTimeAsync(300_001);
    expect(cachedKeys()).toEqual([imageTopicKey(15)]);
    release();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(cachedKeys()).toEqual([imageTopicKey(15)]);
    await vi.advanceTimersByTimeAsync(1);
    expect(cachedKeys()).toEqual([]);
  } finally {
    release();
    client.clear();
    vi.useRealTimers();
  }
});
