import { queryPlan } from '../../helpers/readPlans';
import { describe, expect, it } from 'vitest';
import { isNotificationSource } from '@/domain/forum/sourceCatalog';
import { readerLibraryQueryKeys, forumQueryKeys } from '@/platform/query/serverState';
import { cleanupContentSourceQueries } from '@/app/useContentSourceQueryCleanup';
import { discourseEmojiQuery, titleEmojiQuery } from '@/forum/emojiCatalog';
import { getLinuxDoEmojiUrls } from '@/sources/linuxdo/reader';
import { sources, sourceSelection, topicKey, feedKey } from '../../helpers/contentSourceQueries';
import { createQueryScope } from '../../helpers/pendingQueries';
import { expectNoCalls } from '../../unit/checks';

describe('content source query cleanup', () => {
  it('releases a successful empty title catalog when linux.do is disabled (MORE-05, TOPIC-01)', async () => {
    const { client } = createQueryScope();
    let reads = 0;
    const fetcher = async () =>
      Response.json(++reads === 1 ? {} : { standard: [{ name: 'heart', url: '/heart.png' }] });
    const read = ({ signal }: { signal?: AbortSignal }) => getLinuxDoEmojiUrls({ fetcher, signal });
    try {
      await client.fetchQuery(titleEmojiQuery(read, true).request);
      expect(client.getQueryData(forumQueryKeys.emojiUrls('linuxdo'))).toEqual({});
      cleanupContentSourceQueries(client, ['linuxdo', 'v2ex'], ['v2ex']);
      expect(client.getQueryCache().findAll({ queryKey: forumQueryKeys.emojiUrls('linuxdo') })).toHaveLength(0);
      cleanupContentSourceQueries(client, ['v2ex'], ['linuxdo', 'v2ex']);
      await client.fetchQuery(discourseEmojiQuery('linuxdo', read).request);
      expect(client.getQueryData(forumQueryKeys.emojiUrls('linuxdo'))).toEqual({
        heart: 'https://linux.do/heart.png'
      });
      expect(reads).toBe(2);
    } finally {
      client.clear();
    }
  });

  it('bounds cached queries and pending reads across repeated source disable and enable cycles', async () => {
    const { client, start, cancelAll } = createQueryScope();
    const allSources = sourceSelection();
    const siteCaches = sources.map((source) => ({
      source,
      libraryKey: readerLibraryQueryKeys.categories('history', [source]),
      entries: [
        { key: forumQueryKeys.categories(queryPlan(source, 'categories')), data: `${source} categories` },
        ...(isNotificationSource(source)
          ? [{ key: forumQueryKeys.notifications(source), data: `${source} notifications` }]
          : []),
        ...Array.from({ length: 100 }, (_, index) => ({
          key: topicKey(source, `pressure-${index}`),
          data: `${source} cached topic ${index}`
        }))
      ]
    }));
    const cacheSize = siteCaches.reduce((size, site) => size + site.entries.length + 1, 0);
    const fullAggregate = feedKey(allSources.enabledSources);
    for (let round = 0; round < 20; round++) {
      const disabled = siteCaches[round % sources.length];
      const nextSources = sourceSelection(disabled.source);
      const nextAggregate = feedKey(nextSources.enabledSources);
      siteCaches.forEach(({ source, libraryKey, entries }) => {
        client.setQueryData(libraryKey, `${source} history`);
        entries.forEach(({ key, data }) => client.setQueryData(key, data));
      });
      client.setQueryData(fullAggregate, 'all sources');
      client.setQueryData(nextAggregate, 'next sources');
      const sourceReads = siteCaches.flatMap(({ source, entries }) =>
        [entries[0], entries.at(-1)!].map(({ key }) => ({ source, key, abort: start(key, 0) }))
      );
      const coldTopic = topicKey(disabled.source, 'not-cached');
      const coldAbort = start(coldTopic);
      const previousAggregateAbort = start(fullAggregate, 0);
      const nextAggregateAbort = start(nextAggregate, 0);
      const reads = [...sourceReads.map(({ abort }) => abort), coldAbort, previousAggregateAbort, nextAggregateAbort];
      await Promise.resolve();
      expect(client.isFetching()).toBe(reads.length);
      expect(client.getQueryCache().getAll()).toHaveLength(cacheSize + 3);

      const cachedKeys = () =>
        new Set(
          client
            .getQueryCache()
            .getAll()
            .map((query) => query.queryHash)
        );
      const beforeReorder = cachedKeys();
      cleanupContentSourceQueries(client, allSources.enabledSources, [...sources].reverse());
      await Promise.resolve();
      expect(cachedKeys()).toEqual(beforeReorder);
      expect(client.isFetching()).toBe(reads.length);
      reads.forEach((abort) => expect(abort).not.toHaveBeenCalled());

      cleanupContentSourceQueries(client, allSources.enabledSources, nextSources.enabledSources);
      await Promise.resolve();
      siteCaches.forEach(({ source, libraryKey, entries }) => {
        expect(client.getQueryData(libraryKey)).toBe(`${source} history`);
        entries.forEach(({ key, data }) => {
          expect(client.getQueryData(key)).toBe(source === disabled.source ? undefined : data);
        });
      });
      sourceReads.forEach(({ source, key, abort }) => {
        expect(abort).toHaveBeenCalledTimes(source === disabled.source ? 1 : 0);
        if (source !== disabled.source) expect(client.getQueryState(key)?.fetchStatus).toBe('fetching');
      });
      expect(coldAbort).toHaveBeenCalledOnce();
      expect(client.getQueryState(coldTopic)).toBeUndefined();
      expect(client.getQueryData(fullAggregate)).toBeUndefined();
      expect(client.getQueryData(nextAggregate)).toBe('next sources');
      expect(previousAggregateAbort).toHaveBeenCalledTimes(1);
      expect(nextAggregateAbort).not.toHaveBeenCalled();
      expect(client.getQueryCache().getAll()).toHaveLength(cacheSize - disabled.entries.length + 1);

      cleanupContentSourceQueries(client, nextSources.enabledSources, allSources.enabledSources);
      await Promise.resolve();
      expect(nextAggregateAbort).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(nextAggregate)).toBeUndefined();
      sourceReads.forEach(({ source, abort }) => {
        expect(abort).toHaveBeenCalledTimes(source === disabled.source ? 1 : 0);
      });
      expect(client.isFetching()).toBe(sourceReads.filter(({ source }) => source !== disabled.source).length);
      expect(client.getQueryCache().getAll()).toHaveLength(cacheSize - disabled.entries.length);
      disabled.entries.forEach(({ key, data }) => client.setQueryData(key, data));
      client.setQueryData(fullAggregate, 'all sources');
      await cancelAll();
      reads.forEach((abort) => expect(abort).toHaveBeenCalledTimes(1));
      siteCaches.forEach(({ source, libraryKey, entries }) => {
        expect(client.getQueryData(libraryKey)).toBe(`${source} history`);
        entries.forEach(({ key, data }) => expect(client.getQueryData(key)).toBe(data));
      });
      expect(client.isFetching()).toBe(0);
      expect(client.getQueryCache().getAll()).toHaveLength(cacheSize + 1);
    }
  });

  it('enabling a source removes only the previous aggregate snapshot', async () => {
    const { client, start } = createQueryScope();
    const v2exTopic = topicKey('v2ex', 'warm-v2ex');
    const nodeSeekTopic = topicKey('nodeseek', 'warm-nodeseek');
    const oldAllFeed = feedKey(['v2ex']);
    const newAllFeed = feedKey(['v2ex', 'nodeseek']);
    client.setQueryData(v2exTopic, 'warm v2ex');
    client.setQueryData(nodeSeekTopic, 'warm nodeseek');
    client.setQueryData(oldAllFeed, 'old all');
    client.setQueryData(newAllFeed, 'new all');
    const v2exAbort = start(v2exTopic, 0);
    const nodeSeekAbort = start(nodeSeekTopic, 0);
    const oldAllAbort = start(oldAllFeed, 0);
    const newAllAbort = start(newAllFeed, 0);
    await Promise.resolve();

    cleanupContentSourceQueries(client, ['v2ex'], ['v2ex', 'nodeseek']);
    await Promise.resolve();

    expect(oldAllAbort).toHaveBeenCalledTimes(1);
    expectNoCalls({ v2exAbort, nodeSeekAbort, newAllAbort });
    expect(client.getQueryData(oldAllFeed)).toBeUndefined();
    expect(client.getQueryData(v2exTopic)).toBe('warm v2ex');
    expect(client.getQueryData(nodeSeekTopic)).toBe('warm nodeseek');
    expect(client.getQueryData(newAllFeed)).toBe('new all');
  });
});
