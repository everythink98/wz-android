import type { ReplyWriteReceipt } from '@/domain/forum/replyReceipt';
import { isRecord } from '@/domain/shared/record';
import { discoursePostId } from '@/sources/discourse/model';
import {
  discourseActionResponseMessage,
  discourseCreatedReplyId,
  discourseCreatedReplyTarget,
  discourseWriteEvidence
} from '@/sources/discourse/actionRequest';

export function discourseReplyChangeReceipt(
  result: unknown,
  target: { topicId: string; postId: string | number; action: 'edit-post' | 'delete-post' }
): ReplyWriteReceipt {
  const unconfirmed = { kind: 'unconfirmed', message: '原站未确认回复操作结果，请刷新核对。' } as const;
  if (!isRecord(result)) return unconfirmed;
  const post = target.action === 'edit-post' ? result.post : undefined;
  const postId = discoursePostId(target.postId);
  const matches =
    postId !== undefined &&
    isRecord(post) &&
    discoursePostId(post.id) === postId &&
    String(discoursePostId(post.topic_id)) === target.topicId &&
    (discoursePostId(post.post_number) ?? 0) > 1;
  const evidence = discourseWriteEvidence(result, matches ? 'applied' : undefined);
  if (evidence === 'rejected') {
    return { kind: 'rejected', message: discourseActionResponseMessage(result, 'linux.do 拒绝了回复操作') };
  }
  return evidence === 'success' && (post === undefined || matches) ? { kind: 'confirmed' } : unconfirmed;
}

export function discourseReplyReceipt(data: unknown, topicId: string): ReplyWriteReceipt {
  const unconfirmed = { kind: 'unconfirmed', message: '原站未确认发送成功，请刷新核对。' } as const;
  if (!isRecord(data)) return unconfirmed;
  const postId = discourseCreatedReplyId(data, topicId);
  const evidence = discourseWriteEvidence(data, postId ? 'applied' : undefined);
  if (evidence === 'rejected') {
    return { kind: 'rejected', message: discourseActionResponseMessage(data, 'linux.do 拒绝了回复请求') };
  }
  if (evidence !== 'success') return unconfirmed;
  if (data.action === 'enqueued') {
    return data.success === true && !postId ? { kind: 'enqueued', message: '回复已提交，正在等待审核' } : unconfirmed;
  }
  return postId ? { kind: 'confirmed', postId, target: discourseCreatedReplyTarget(data, topicId) } : unconfirmed;
}

export function discourseChatReplyReceipt(data: unknown): ReplyWriteReceipt {
  if (isRecord(data)) {
    // A message id conflicts with a rejection, but cannot confirm delivery on its own.
    const messageId = discoursePostId(data.message_id);
    const evidence = discourseWriteEvidence(data);
    if (evidence === 'rejected' && !messageId) {
      return { kind: 'rejected', message: discourseActionResponseMessage(data, 'linux.do 拒绝了聊天回复') };
    }
    if (evidence === 'success' && messageId) return { kind: 'confirmed' };
  }
  return { kind: 'unconfirmed', message: '原站未确认发送成功，请刷新会话后核对。' };
}
