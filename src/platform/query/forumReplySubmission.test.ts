import { describe, expect, it } from 'vitest';
import { prepareForumReplySubmission } from './forumReplySubmission';
import { createAppQueryClient, forumQueryKeys, linuxDoPrivateConversationTarget } from './serverState';

describe('forum reply submission receipts', () => {
  const scope = { identityKey: 'linuxdo:reader', sessionEpoch: 3, targetKey: linuxDoPrivateConversationTarget('42') };
  const body = '同一条私信';

  it('keeps an uncertain receipt across read-cache cleanup, scoped to its account, target and content', () => {
    const client = createAppQueryClient();
    const submit = () => prepareForumReplySubmission(client, 'linuxdo', scope, body);
    const finish = submit().begin()!;
    expect(submit().phase).toBe('sending');
    expect(submit().begin()).toBeUndefined();
    finish('uncertain');
    client.removeQueries({ queryKey: forumQueryKeys.source('linuxdo') });
    expect(submit().phase).toBe('uncertain');
    for (const different of [{ identityKey: 'linuxdo:other' }, { sessionEpoch: 4 }, { targetKey: 'linuxdo-pm:43' }]) {
      expect(prepareForumReplySubmission(client, 'linuxdo', { ...scope, ...different }, body).phase).toBe('ready');
    }
    expect(prepareForumReplySubmission(client, 'linuxdo', scope, body + '。').phase).toBe('ready');
    expect(prepareForumReplySubmission(client, 'linuxdo', scope, body, [2]).phase).toBe('ready');
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => [q.queryKey, q.state.data])
      )
    ).not.toContain(body);
    submit().begin()!('confirmed');
    expect(submit().phase).toBe('ready');
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });

  it('invalidates stale confirmations and preserves an earlier uncertainty when a subsequent retry fails', () => {
    const client = createAppQueryClient();
    const submit = () => prepareForumReplySubmission(client, 'linuxdo', scope, body);
    submit().begin()!('uncertain');
    const firstScreen = submit();
    const secondScreen = submit();
    const finishRetry = firstScreen.begin()!;
    expect(secondScreen.begin()).toBeUndefined();
    finishRetry('failed');
    expect(submit().phase).toBe('uncertain');
    expect(secondScreen.begin()).toBeUndefined();
    const finishLast = submit().begin()!;
    finishRetry('confirmed');
    expect(submit().phase).toBe('sending');
    finishLast('confirmed');
    expect(submit().phase).toBe('ready');
    submit().begin()!('failed');
    expect(submit().phase).toBe('ready');
  });
});
