import { describe, expect, it } from 'vitest';
import {
  linuxDoPrivateConversationTarget,
  prepareForumReplySubmission,
  prepareReplyChange,
  settleReplyFailure
} from './forumReplySubmission';
import { endForumWrites, forumWrites } from './forumWrites';
import { createAppQueryClient } from '@/platform/query/serverState';

describe('forum reply submission receipts', () => {
  const scope = { identityKey: 'linuxdo:reader', sessionEpoch: 3, targetKey: linuxDoPrivateConversationTarget('42') };
  const body = '同一条私信';

  it('keeps an uncertain receipt across read-cache cleanup, scoped to its account, target and content', () => {
    const client = createAppQueryClient();
    const session = forumWrites(client, { ...scope, source: 'linuxdo' });
    const submit = () => prepareForumReplySubmission(session, scope.targetKey, body);
    const finish = submit().begin()!;
    expect(submit().phase).toBe('sending');
    expect(submit().begin()).toBeUndefined();
    finish.settle('uncertain');
    client.clear();
    expect(submit().phase).toBe('uncertain');
    for (const different of [{ identityKey: 'linuxdo:other' }, { sessionEpoch: 4 }, { targetKey: 'linuxdo-pm:43' }]) {
      const owner = { ...scope, ...different };
      expect(
        prepareForumReplySubmission(forumWrites(client, { ...owner, source: 'linuxdo' }), owner.targetKey, body).phase
      ).toBe('ready');
    }
    expect(prepareForumReplySubmission(session, scope.targetKey, body + '。').phase).toBe('ready');
    expect(prepareForumReplySubmission(session, scope.targetKey, body, [2]).phase).toBe('ready');
    expect(JSON.stringify([...session.replies])).not.toContain(body);
    const otherApp = forumWrites(createAppQueryClient(), { ...scope, source: 'linuxdo' });
    expect(prepareForumReplySubmission(otherApp, scope.targetKey, body).phase).toBe('ready');
    submit().begin('retry-confirmed')!.settle('confirmed');
    expect(submit().phase).toBe('ready');
    expect(client.getQueryCache().getAll()).toHaveLength(0);
  });

  it('invalidates stale confirmations and preserves an earlier uncertainty when a subsequent retry fails', () => {
    const client = createAppQueryClient();
    const session = forumWrites(client, { ...scope, source: 'linuxdo' });
    const submit = () => prepareForumReplySubmission(session, scope.targetKey, body);
    submit().begin()!.settle('uncertain');
    const firstScreen = submit();
    const secondScreen = submit();
    expect(firstScreen.begin()).toBeUndefined();
    const finishRetry = firstScreen.begin('retry-confirmed')!;
    expect(secondScreen.begin('retry-confirmed')).toBeUndefined();
    finishRetry.settle('rejected');
    expect(submit().phase).toBe('uncertain');
    expect(secondScreen.begin('retry-confirmed')).toBeUndefined();
    const finishLast = submit().begin('retry-confirmed')!;
    finishRetry.settle('confirmed');
    expect(submit().phase).toBe('sending');
    finishLast.settle('confirmed');
    expect(submit().phase).toBe('ready');
    const another = submit();
    another.begin()!.settle('not-sent');
    expect(another.begin()).toBeUndefined();
    expect(submit().phase).toBe('ready');
  });

  it('requires review on cancellation only after dispatch, retaining any previous uncertainty', () => {
    const client = createAppQueryClient();
    const writes = forumWrites(client, { ...scope, source: 'linuxdo' });
    const prepare = () => prepareForumReplySubmission(writes, scope.targetKey, body);
    settleReplyFailure(prepare().begin()!, new Error('aborted'));
    expect(prepare().phase).toBe('ready');
    const sent = prepare().begin()!;
    sent.dispatchState.mayHaveSent = true;
    settleReplyFailure(sent, new Error('aborted'));
    expect(prepare().phase).toBe('uncertain');
    settleReplyFailure(prepare().begin('retry-confirmed')!, new Error('aborted'));
    sent.settle('confirmed');
    expect(prepare().phase).toBe('uncertain');
  });

  it.each([
    [false, undefined, undefined, 'not-sent', 'ready'],
    [true, 403, undefined, 'rejected', 'ready'],
    [true, 429, undefined, 'rejected', 'ready'],
    [true, 403, 'verification-required', 'uncertain', 'uncertain'],
    [true, 503, undefined, 'uncertain', 'uncertain'],
    [true, undefined, 'confirmed', 'confirmed', 'ready']
  ] as const)(
    'shares dispatch %s, HTTP %s and evidence %s across entry points',
    (mayHaveSent, status, evidence, receipt, phase) => {
      const session = forumWrites(createAppQueryClient(), { ...scope, source: 'linuxdo' });
      const prepare = () => prepareForumReplySubmission(session, scope.targetKey, body);
      const attempt = prepare().begin()!;
      attempt.dispatchState.mayHaveSent = mayHaveSent;
      attempt.status = status;
      expect(settleReplyFailure(attempt, new Error('offline'), evidence)).toBe(receipt);
      expect(prepare().phase).toBe(phase);
    }
  );

  it('does not let a revoked edit or its confirmation settle the next session', () => {
    const client = createAppQueryClient();
    const prepare = () => prepareReplyChange(forumWrites(client, { ...scope, source: 'linuxdo' }), 'edit:123');
    const finish = prepare().begin()!;
    finish.settle('uncertain');
    const dialog = prepare();
    const finishRetry = prepare().begin('retry-confirmed')!;
    endForumWrites(client, 'linuxdo');
    const next = prepare().begin()!;
    expect(dialog.begin('retry-confirmed')).toBeUndefined();
    finishRetry.settle('uncertain');
    expect(prepare().phase).toBe('sending');
    next.settle('confirmed');
    expect(prepare().phase).toBe('ready');
  });
});
