import { isRecord } from '@/domain/forum/html';
import { positiveInteger } from '@/domain/forum/numericValues';
import {
  discourseActionRejected,
  discourseActionResponseMessage,
  discourseCreatedReplyId,
  discourseCreatedReplyTarget,
  discourseWriteEvidence
} from '@/sources/discourse/actionRequest';
import { isConfirmedNodeSeekAction } from '@/sources/nodeseek/actionClient';
import { nodeSeekActionErrorMessage, nodeSeekCreatedReplyTarget } from '@/sources/nodeseek/actionRequest';

export type ReplyWriteReceipt =
  | {
      kind: 'confirmed';
      postId?: number;
      target?: { floor: number; commentId?: number; pageHint?: number };
      message?: string;
    }
  | { kind: 'enqueued'; message: string }
  | { kind: 'rejected'; message: string }
  | { kind: 'unconfirmed'; message: string };

export function nodeSeekReplyReceipt(data: unknown, topicId?: string): ReplyWriteReceipt {
  if (isConfirmedNodeSeekAction(data)) {
    const message = typeof data.message === 'string' ? data.message.trim() : '';
    return { kind: 'confirmed', target: topicId ? nodeSeekCreatedReplyTarget(data, topicId) : undefined, message };
  }
  if (isRecord(data) && data.success === false)
    return { kind: 'rejected', message: nodeSeekActionErrorMessage(data, 200, 'NodeSeek 拒绝了回复请求') };
  return { kind: 'unconfirmed', message: 'NodeSeek 未确认回复已发送' };
}

function replyInteger(value: unknown) {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const integer = positiveInteger(value);
  return Number.isSafeInteger(integer) ? integer : undefined;
}

export function discourseReplyChangeReceipt(
  result: unknown,
  target: { topicId: string; postId: string | number; action: 'edit-post' | 'delete-post' }
): ReplyWriteReceipt {
  const unconfirmed = { kind: 'unconfirmed', message: '原站未确认回复操作结果，请刷新核对。' } as const;
  if (!isRecord(result)) return unconfirmed;
  if (discourseActionRejected(result)) {
    return { kind: 'rejected', message: discourseActionResponseMessage(result, 'linux.do 拒绝了回复操作') };
  }
  if (target.action === 'edit-post' && result.post !== undefined) {
    if (
      !isRecord(result.post) ||
      replyInteger(result.post.id) !== replyInteger(target.postId) ||
      String(result.post.topic_id) !== target.topicId ||
      (replyInteger(result.post.post_number) ?? 0) <= 1
    )
      return unconfirmed;
    return { kind: 'confirmed' };
  }
  return result.success === true || result.success === 'OK' ? { kind: 'confirmed' } : unconfirmed;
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
    if (discourseActionRejected(data)) {
      return { kind: 'rejected', message: discourseActionResponseMessage(data, 'linux.do 拒绝了聊天回复') };
    }
    if ((data.success === true || data.success === 'OK') && replyInteger(data.message_id)) {
      return { kind: 'confirmed' };
    }
  }
  return { kind: 'unconfirmed', message: '原站未确认发送成功，请刷新会话后核对。' };
}
