import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { accountQueryKeys } from '@/platform/query/serverState';
import { forumWrites } from '@/platform/query/forumWrites';
import { prepareForumReplySubmission } from '@/platform/query/forumReplySubmission';
import {
  cancelForumSourceQueries,
  forumSessionEpochsAfterSourceChange,
  removeUnconfirmedForumSourceQueries,
  resetForumSourceQueries
} from './sessionQueryOwnership';
import { createQueryScope } from '../../../tests/helpers/pendingQueries';

function submission(client: QueryClient, source: 'nodeseek' | 'linuxdo') {
  return prepareForumReplySubmission(
    forumWrites(client, { source, identityKey: source + ':7', sessionEpoch: 2 }),
    'topic-11',
    '回复'
  );
}

describe('session query ownership', () => {
  it('increments only the changed source epoch', () => {
    expect(
      forumSessionEpochsAfterSourceChange({ ...initialForumSessionEpochs, linuxdo: 2, nodeseek: 3 }, 'linuxdo')
    ).toEqual({
      ...initialForumSessionEpochs,
      linuxdo: 3,
      nodeseek: 3
    });
  });

  it('cancels dirty-source and aggregate reads without evicting their last trusted data', async () => {
    const { client, start } = createQueryScope();
    const records = [
      [['forum', 'nodeseek', 'topic', { topicId: '1' }], 'trusted NodeSeek topic', 1],
      [['forum', 'all', 'feed', { page: 1 }], 'trusted aggregate', 1],
      [['forum', 'linuxdo', 'topic', { topicId: '2' }], 'trusted linux.do topic', 0]
    ] as const;
    for (const [key, value] of records) client.setQueryData(key, value);
    const reads = records.map(([key, value, count]) => ({ key, value, count, abort: start(key, 0) }));
    await Promise.resolve();
    await cancelForumSourceQueries('nodeseek', client);
    for (const { key, value, count, abort } of reads) {
      expect(abort, value).toHaveBeenCalledTimes(count);
      expect(client.getQueryData(key), value).toBe(value);
    }
  });
  it('cancels only the disabled source when aggregate ownership has already changed', async () => {
    const { client, start } = createQueryScope();
    const sourceKey = ['forum', 'nodeseek', 'feed'] as const;
    const aggregateKey = ['forum', 'all', 'feed'] as const;
    const sourceAbort = start(sourceKey);
    const aggregateAbort = start(aggregateKey);
    await Promise.resolve();

    await cancelForumSourceQueries('nodeseek', client, false);

    expect(sourceAbort).toHaveBeenCalledOnce();
    expect(aggregateAbort).not.toHaveBeenCalled();
  });
  it('removes unconfirmed source data while keeping the account, aggregate, and pending writes', () => {
    const client = new QueryClient();
    const sourceFeed = ['forum', 'nodeseek', 'feed'] as const;
    const account = accountQueryKeys.snapshot('nodeseek');
    const aggregate = ['forum', 'all', 'feed'] as const;
    const otherSource = ['forum', 'linuxdo', 'feed'] as const;
    const reply = () => submission(client, 'nodeseek');
    client.setQueryData(sourceFeed, 'untrusted');
    client.setQueryData(account, 'canonical');
    client.setQueryData(aggregate, 'safe');
    client.setQueryData(otherSource, 'other');
    reply().begin()!.settle('uncertain');

    removeUnconfirmedForumSourceQueries('nodeseek', client);

    expect(client.getQueryData(sourceFeed)).toBeUndefined();
    expect(client.getQueryData(account)).toBe('canonical');
    expect(client.getQueryData(aggregate)).toBe('safe');
    expect(client.getQueryData(otherSource)).toBe('other');
    expect(reply().phase).toBe('uncertain');
  });

  it('keeps NodeSeek verification with its account, and rejects a late read after another unknown write', () => {
    const client = new QueryClient();
    const owner = { source: 'nodeseek', identityKey: 'nodeseek:7', sessionEpoch: 1 } as const;
    const key = 'topic:11:reply:5:like';
    const checks = forumWrites(client, owner).interactions;
    checks.mark(key);
    const first = checks.snapshot().get(key);
    resetForumSourceQueries('nodeseek', client);

    const returned = forumWrites(client, { ...owner, sessionEpoch: 2 }).interactions;
    const other = forumWrites(client, { ...owner, identityKey: 'nodeseek:8' }).interactions;
    expect(returned.snapshot().has(key)).toBe(true);
    expect(other.snapshot().has(key)).toBe(false);
    expect(forumWrites(new QueryClient(), owner).interactions.snapshot().has(key)).toBe(false);
    returned.mark(key);
    returned.confirm(key, first);
    expect(returned.snapshot().has(key)).toBe(true);
    returned.confirm(key, returned.snapshot().get(key));
    expect(returned.snapshot().has(key)).toBe(false);
  });

  it('clears receipts only for the source whose session was reset', () => {
    const client = new QueryClient();
    submission(client, 'nodeseek').begin()!.settle('uncertain');
    submission(client, 'linuxdo').begin()!.settle('uncertain');

    resetForumSourceQueries('nodeseek', client);

    expect(submission(client, 'nodeseek').phase).toBe('ready');
    expect(submission(client, 'linuxdo').phase).toBe('uncertain');

    resetForumSourceQueries('linuxdo', client);

    expect(submission(client, 'linuxdo').phase).toBe('ready');
  });
});
