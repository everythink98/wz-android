import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { forumQueryKeys } from '@/platform/query/serverState';
import { forumWrites } from '@/forum/forumWrites';
import { prepareForumReplySubmission } from '@/forum/forumReplySubmission';
import { removeUnconfirmedForumSourceQueries, resetForumSourceQueries } from './sessionQueryOwnership';
import { feedKey, sources } from '../../../tests/helpers/contentSourceQueries';
import { queryPlan } from '../../../tests/helpers/readPlans';

function submission(client: QueryClient, source: 'nodeseek' | 'linuxdo') {
  return prepareForumReplySubmission(
    forumWrites(client, { source, identityKey: source + ':7', sessionEpoch: 2 }),
    'topic-11',
    '回复'
  );
}

describe('session query ownership', () => {
  it('removes unconfirmed source data while keeping the aggregate, other sites and pending writes', () => {
    const client = new QueryClient();
    const sourceFeed = forumQueryKeys.feed(queryPlan('nodeseek', 'feed'));
    const aggregate = feedKey(sources);
    const otherSource = forumQueryKeys.feed(queryPlan('linuxdo', 'feed'));
    const reply = () => submission(client, 'nodeseek');
    client.setQueryData(sourceFeed, 'untrusted');
    client.setQueryData(aggregate, 'safe');
    client.setQueryData(otherSource, 'other');
    reply().begin()!.settle('uncertain');

    removeUnconfirmedForumSourceQueries('nodeseek', client);

    expect(client.getQueryData(sourceFeed)).toBeUndefined();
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
