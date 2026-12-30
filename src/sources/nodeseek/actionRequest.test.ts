import { describe, expect, it } from 'vitest';
import {
  type NodeSeekActionRequest,
  buildNodeSeekCollectionRequest,
  buildNodeSeekEditReplyRequest,
  buildNodeSeekInteractionRequest,
  buildNodeSeekPollLockRequest,
  buildNodeSeekPollCreateRequest,
  buildNodeSeekReplyRequest,
  buildNodeSeekStardustPrepareRequest,
  buildNodeSeekStardustSendRequest,
  buildNodeSeekVoteRequest,
  nodeSeekActionErrorMessage,
  nodeSeekCreatedReplyTarget
} from './actionRequest';

function jsonRequest({ body, ...request }: NodeSeekActionRequest) {
  return { ...request, body: JSON.parse(body || '') as unknown };
}

describe('NodeSeek action request builders', () => {
  it.each(['/post-856117-4', 'https://www.nodeseek.com/post-856117-4'])(
    'uses the server redirect to identify a created reply: %s',
    (redirect) => {
      expect(nodeSeekCreatedReplyTarget({ success: true, redirect, redirectHash: '#32' }, '856117')).toEqual({
        floor: 32,
        pageHint: 4
      });
    }
  );

  it.each([
    null,
    { success: true },
    { success: false, redirect: '/post-856117-4', redirectHash: '#32' },
    { success: true, redirect: '/post-999-4', redirectHash: '#32' },
    { success: true, redirect: 'https://example.com/post-856117-4', redirectHash: '#32' },
    { success: true, redirect: '/post-856117-4', redirectHash: '#0' },
    { success: true, redirect: '/post-856117-4', redirectHash: '#9007199254740992' },
    { success: true, redirect: '/post-856117-4', redirectHash: '32' },
    { success: true, redirect: '/post-856117-4#19', redirectHash: '#32' },
    { success: true, redirect: '/post-856117-0', redirectHash: '#32' },
    { success: true, redirect: '/post-856117-2', redirectHash: '#32' }
  ])('does not guess a created reply from an invalid redirect: %j', (response) => {
    expect(nodeSeekCreatedReplyTarget(response, '856117')).toBeUndefined();
  });

  it('rejects empty reply content', () => {
    expect(() =>
      buildNodeSeekReplyRequest({
        postId: '723704',
        content: '   ',
        csrfToken: 'fixed-csrf-token'
      })
    ).toThrow('请输入回复内容');
  });

  it('generates a NodeSeek content request token when none is saved', () => {
    const replyRequest = buildNodeSeekReplyRequest({
      postId: '723704',
      content: '谢谢分享',
      csrfToken: ' '
    });

    const editRequest = buildNodeSeekEditReplyRequest({
      commentId: '812345',
      content: '更新后的内容',
      csrfToken: ''
    });

    expect(replyRequest.headers['csrf-token']).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(editRequest.headers['csrf-token']).toMatch(/^[A-Za-z0-9]{16}$/);
  });

  it.each([
    [1, 1],
    [10, 1],
    [11, 2],
    [18, 2]
  ])('prefixes NodeSeek floor #%i with its page and exact anchor', (floor, page) => {
    const request = buildNodeSeekReplyRequest({
      postId: '856117',
      content: '  谢谢分享  ',
      csrfToken: 'fixed-csrf-token',
      replyTarget: {
        floor,
        author: 'bob'
      }
    });

    expect(JSON.parse(request.body || '{}')).toMatchObject({
      content: `@bob [#${floor}](https://www.nodeseek.com/post-856117-${page}#${floor})\n\n  谢谢分享  `
    });
  });

  const jsonPost = { method: 'POST', headers: { 'content-type': 'application/json' } };
  const signedPost = { method: 'POST', headers: { ...jsonPost.headers, 'x-dynamic-sign': 'a'.repeat(40) } };
  const addReaction = { ...jsonPost, body: { commentId: 812345, action: 'add' } };

  it.each([
    ['upvote', 812345],
    ['like', 812345],
    ['dislike', '812345']
  ] as const)('builds the %s interaction for a comment', (type, commentId) => {
    expect(jsonRequest(buildNodeSeekInteractionRequest({ type, commentId }))).toEqual({
      ...addReaction,
      path: '/api/statistics/' + type
    });
  });

  it('builds an edit request for an own NodeSeek comment', () => {
    expect(
      jsonRequest(
        buildNodeSeekEditReplyRequest({
          commentId: '812345',
          content: '  更新后的内容  ',
          csrfToken: 'fixed-csrf-token'
        })
      )
    ).toEqual({
      path: '/api/content/edit-comment',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'csrf-token': 'fixed-csrf-token'
      },
      body: {
        commentId: 812345,
        content: '  更新后的内容  ',
        mode: 'edit-comment'
      }
    });
  });

  it('rejects unsupported NodeSeek reaction removal requests', () => {
    const remove = (type: 'dislike' | 'like' | 'upvote') =>
      buildNodeSeekInteractionRequest({ type, commentId: '812345', active: true });
    expect(() => remove('dislike')).toThrow('NodeSeek 原站不支持取消反对');
    expect(() => remove('like')).toThrow('NodeSeek 原站不支持取消鸡腿');
    expect(() => remove('upvote')).toThrow('NodeSeek 原站不支持取消点赞');
  });

  it('builds NodeSeek original collection toggle requests', () => {
    expect(jsonRequest(buildNodeSeekCollectionRequest({ postId: '723704', collected: true }))).toEqual({
      ...jsonPost,
      path: '/api/statistics/collection',
      body: { postId: 723704, action: 'remove' }
    });
  });

  it('builds a vote request with selected NodeSeek vote item ids', () => {
    expect(jsonRequest(buildNodeSeekVoteRequest({ optionIds: ['71', 72] }))).toEqual({
      path: '/api/vote/voteforitem',
      ...signedPost,
      body: {
        ids: [71, 72]
      }
    });
  });

  it('posts poll settings and options under the NodeSeek field names', () => {
    expect(
      jsonRequest(
        buildNodeSeekPollCreateRequest({
          poll: { title: '选择', multiple: true, isPublic: false, options: ['A', 'B'] }
        })
      )
    ).toMatchObject({
      path: '/api/vote/info',
      method: 'POST',
      headers: signedPost.headers,
      body: { title: '选择', multiple: true, isPublic: false, items: ['A', 'B'] }
    });
  });

  it('builds the owner-only NodeSeek poll lock request', () => {
    expect(jsonRequest(buildNodeSeekPollLockRequest({ pollId: '3037' }))).toEqual({
      path: '/api/vote/lock/3037',
      ...signedPost,
      body: { locked: true },
      fallbackErrorMessage: '投票锁定失败'
    });
  });

  it.each([42, Number.MAX_SAFE_INTEGER])('preserves Stardust receiver %i and payment fields in both requests', (id) => {
    expect(jsonRequest(buildNodeSeekStardustPrepareRequest({ receiverId: String(id) }))).toEqual({
      path: '/api/stardust/payment-prepare',
      ...signedPost,
      body: { receiver_id: id, origin: 'https://www.nodeseek.com' },
      fallbackErrorMessage: '获取支付基础信息失败'
    });
    expect(
      jsonRequest(
        buildNodeSeekStardustSendRequest({
          receive: { receiverMemberId: String(id), amount: 5, refId: 100, description: 'Pay', oneTime: true }
        })
      )
    ).toEqual({
      path: '/api/stardust/send',
      ...signedPost,
      body: { member_id: id, diff: 5, ref_id: 100, onetime: true },
      fallbackErrorMessage: '转账失败'
    });
  });

  it.each(['9007199254740993', '1e4', '0x10'])(
    'rejects receiver %s before preparing or sending Stardust',
    (receiverMemberId) => {
      const receive = { receiverMemberId, amount: 5, refId: 100, description: 'Pay', oneTime: true };
      expect(() => buildNodeSeekStardustPrepareRequest({ receiverId: receiverMemberId })).toThrow('收款人');
      expect(() => buildNodeSeekStardustSendRequest({ receive })).toThrow('收款人');
    }
  );

  it('rejects old Stardust reference IDs', () => {
    expect(() =>
      buildNodeSeekStardustSendRequest({
        receive: { receiverMemberId: '42', amount: 5, refId: 99, description: '旧卡片', oneTime: false }
      })
    ).toThrow('Ref ID 必须为大于等于 100 的安全整数');
  });

  it('rejects empty NodeSeek vote selections', () => {
    expect(() => buildNodeSeekVoteRequest({ optionIds: [] })).toThrow('请选择投票选项');
  });

  it('extracts a useful action error message without exposing raw internals', () => {
    expect(
      nodeSeekActionErrorMessage(
        {
          success: false,
          message: 'ALREADY CHECKED IN'
        },
        400
      )
    ).toBe('ALREADY CHECKED IN');

    expect(nodeSeekActionErrorMessage(null, 403)).toBe('NodeSeek 拒绝了请求，请稍后重试');
  });
});
