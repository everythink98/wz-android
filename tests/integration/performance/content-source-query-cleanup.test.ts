import { describe, expect, it } from 'vitest';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { accountQueryKeys, forumQueryKeys } from '@/platform/query/serverState';
import { cleanupContentSourceQueries } from '@/app/useContentSourceQueryCleanup';
import { sources, sourceSelection, topicKey, feedKey } from '../../helpers/contentSourceQueries';
import { createQueryScope } from '../../helpers/pendingQueries';
import { expectCalledOnce, expectNoCalls } from '../../unit/checks';

describe('content source query cleanup', () => {
  it('bounds cached queries and pending reads across repeated source disable and enable cycles', async () => {
    const { client, start, cancelAll } = createQueryScope();
    const allSources = sourceSelection();
    const siteCaches = sources.map((source) => ({
      source,
      accountKey: accountQueryKeys.snapshot(source),
      entries: Array.from({ length: 100 }, (_, index) => ({
        key: topicKey(source, `pressure-${index}`),
        data: `${source} cached topic ${index}`
      }))
    }));
    const aggregateKeys = (enabledSourcesKey: string) => [
      feedKey(enabledSourcesKey),
      forumQueryKeys.categories('all', initialForumSessionEpochs, enabledSourcesKey)
    ];
    const fullAggregate = aggregateKeys(allSources.enabledSourcesKey);
    for (let round = 0; round < 20; round++) {
      const disabled = siteCaches[round % sources.length];
      const nextSources = sourceSelection(disabled.source);
      const nextAggregate = aggregateKeys(nextSources.enabledSourcesKey);
      siteCaches.forEach(({ source, accountKey, entries }) => {
        client.setQueryData(accountKey, `${source} canonical account`);
        entries.forEach(({ key, data }) => client.setQueryData(key, data));
      });
      fullAggregate.forEach((key) => client.setQueryData(key, 'all sources'));
      nextAggregate.forEach((key) => client.setQueryData(key, 'next sources'));
      const sourceReads = siteCaches.flatMap(({ source, entries }) =>
        entries.slice(0, 2).map(({ key }) => ({ source, key, abort: start(key, 0) }))
      );
      const previousAggregateAbort = start(fullAggregate[0], 0);
      const nextAggregateAbort = start(nextAggregate[0], 0);
      const reads = [...sourceReads.map(({ abort }) => abort), previousAggregateAbort, nextAggregateAbort];
      await Promise.resolve();
      expect(client.isFetching()).toBe(10);
      expect(client.getQueryCache().getAll()).toHaveLength(408);

      const beforeReorder = client.getQueryCache().getAll();
      cleanupContentSourceQueries(client, allSources, {
        ...allSources,
        enabledSources: [...sources].reverse()
      });
      expect(client.getQueryCache().getAll()).toEqual(beforeReorder);
      reads.forEach((abort) => expect(abort).not.toHaveBeenCalled());

      cleanupContentSourceQueries(client, allSources, nextSources);
      await Promise.resolve();
      siteCaches.forEach(({ source, accountKey, entries }) => {
        expect(client.getQueryData(accountKey)).toBe(`${source} canonical account`);
        entries.forEach(({ key, data }) => {
          expect(client.getQueryData(key)).toBe(source === disabled.source ? undefined : data);
        });
      });
      sourceReads.forEach(({ source, key, abort }) => {
        expect(abort).toHaveBeenCalledTimes(source === disabled.source ? 1 : 0);
        if (source !== disabled.source) expect(client.getQueryState(key)?.fetchStatus).toBe('fetching');
      });
      fullAggregate.forEach((key) => expect(client.getQueryData(key)).toBeUndefined());
      nextAggregate.forEach((key) => expect(client.getQueryData(key)).toBe('next sources'));
      expect(previousAggregateAbort).toHaveBeenCalledTimes(1);
      expect(nextAggregateAbort).not.toHaveBeenCalled();
      expect(client.getQueryCache().getAll()).toHaveLength(306);

      cleanupContentSourceQueries(client, nextSources, allSources);
      await Promise.resolve();
      expect(nextAggregateAbort).toHaveBeenCalledTimes(1);
      nextAggregate.forEach((key) => expect(client.getQueryData(key)).toBeUndefined());
      sourceReads.forEach(({ source, abort }) => {
        expect(abort).toHaveBeenCalledTimes(source === disabled.source ? 1 : 0);
      });
      expect(client.isFetching()).toBe(6);
      expect(client.getQueryCache().getAll()).toHaveLength(304);
      disabled.entries.forEach(({ key, data }) => client.setQueryData(key, data));
      fullAggregate.forEach((key) => client.setQueryData(key, 'all sources'));
      await cancelAll();
      reads.forEach((abort) => expect(abort).toHaveBeenCalledTimes(1));
      siteCaches.forEach(({ source, accountKey, entries }) => {
        expect(client.getQueryData(accountKey)).toBe(`${source} canonical account`);
        entries.forEach(({ key, data }) => expect(client.getQueryData(key)).toBe(data));
      });
      expect(client.isFetching()).toBe(0);
      expect(client.getQueryCache().getAll()).toHaveLength(406);
    }
  });

  it('removes only disabled business queries and the previous aggregate snapshot', async () => {
    const { client, start } = createQueryScope();
    const disabledTopic = topicKey('nodeseek', 'disabled');
    const disabledNotifications = forumQueryKeys.notifications('nodeseek');
    const enabledTopic = topicKey('v2ex', 'enabled');
    const oldAllFeed = feedKey('v2ex,nodeseek');
    const oldAllCategories = forumQueryKeys.categories('all', initialForumSessionEpochs, 'v2ex,nodeseek');
    const newAllFeed = feedKey('v2ex');
    const accountStatus = accountQueryKeys.snapshot('nodeseek');
    const disabledAbort = start(disabledTopic);
    const enabledAbort = start(enabledTopic);
    const oldAllAbort = start(oldAllFeed);
    const newAllAbort = start(newAllFeed);
    client.setQueryData(disabledNotifications, 'disabled notifications');
    client.setQueryData(oldAllCategories, 'old categories');
    client.setQueryData(accountStatus, 'canonical account');
    await Promise.resolve();

    cleanupContentSourceQueries(
      client,
      { enabledSources: ['v2ex', 'nodeseek'], enabledSourcesKey: 'v2ex,nodeseek' },
      { enabledSources: ['v2ex'], enabledSourcesKey: 'v2ex' }
    );
    await Promise.resolve();

    expectCalledOnce({ disabledAbort, oldAllAbort });
    expectNoCalls({ enabledAbort, newAllAbort });
    expect(client.getQueryData(disabledTopic)).toBeUndefined();
    expect(client.getQueryData(disabledNotifications)).toBeUndefined();
    expect(client.getQueryData(oldAllFeed)).toBeUndefined();
    expect(client.getQueryData(oldAllCategories)).toBeUndefined();
    expect(client.getQueryState(enabledTopic)?.fetchStatus).toBe('fetching');
    expect(client.getQueryState(newAllFeed)?.fetchStatus).toBe('fetching');
    expect(client.getQueryData(accountStatus)).toBe('canonical account');
  });

  it('leaves queries untouched when only source order changes', async () => {
    const { client, start } = createQueryScope();
    const sourceKey = topicKey('v2ex', 'ordered');
    const abort = start(sourceKey);
    await Promise.resolve();

    cleanupContentSourceQueries(
      client,
      { enabledSources: ['v2ex', 'nodeseek'], enabledSourcesKey: 'v2ex,nodeseek' },
      { enabledSources: ['nodeseek', 'v2ex'], enabledSourcesKey: 'v2ex,nodeseek' }
    );
    await Promise.resolve();

    expect(abort).not.toHaveBeenCalled();
    expect(client.getQueryState(sourceKey)?.fetchStatus).toBe('fetching');
  });

  it('enabling a source removes only the previous aggregate snapshot', async () => {
    const { client, start } = createQueryScope();
    const v2exTopic = topicKey('v2ex', 'warm-v2ex');
    const nodeSeekTopic = topicKey('nodeseek', 'warm-nodeseek');
    const oldAllFeed = feedKey('v2ex');
    const newAllFeed = feedKey('v2ex,nodeseek');
    const accountStatus = accountQueryKeys.snapshot('nodeseek');
    client.setQueryData(v2exTopic, 'warm v2ex');
    client.setQueryData(nodeSeekTopic, 'warm nodeseek');
    client.setQueryData(oldAllFeed, 'old all');
    client.setQueryData(newAllFeed, 'new all');
    client.setQueryData(accountStatus, 'canonical account');
    const v2exAbort = start(v2exTopic, 0);
    const nodeSeekAbort = start(nodeSeekTopic, 0);
    const oldAllAbort = start(oldAllFeed, 0);
    const newAllAbort = start(newAllFeed, 0);
    await Promise.resolve();

    cleanupContentSourceQueries(
      client,
      { enabledSources: ['v2ex'], enabledSourcesKey: 'v2ex' },
      { enabledSources: ['v2ex', 'nodeseek'], enabledSourcesKey: 'v2ex,nodeseek' }
    );
    await Promise.resolve();

    expect(oldAllAbort).toHaveBeenCalledTimes(1);
    expectNoCalls({ v2exAbort, nodeSeekAbort, newAllAbort });
    expect(client.getQueryData(oldAllFeed)).toBeUndefined();
    expect(client.getQueryData(v2exTopic)).toBe('warm v2ex');
    expect(client.getQueryData(nodeSeekTopic)).toBe('warm nodeseek');
    expect(client.getQueryData(newAllFeed)).toBe('new all');
    expect(client.getQueryData(accountStatus)).toBe('canonical account');
  });
});
