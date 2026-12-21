import type { RequestOptions } from '@/platform/network/request';
import { buildDiscourseActionRequest, type DiscourseAction } from '@/sources/discourse/actionRequest';
import { discourseReplyReceipt } from '@/sources/replyReceipt';
import { runLinuxDoAction } from './actionClient';
import { readLinuxDoReplyTarget } from './reader';

type ReplyAccess = RequestOptions & { identityKey: string; userAgent?: string };
type Audience =
  | { expectPrivateMessage: true }
  | {
      expectPrivateMessage: false | undefined;
      validatePublicReply: (target: Awaited<ReturnType<typeof readLinuxDoReplyTarget>>) => void;
    };

// Both topic and notification replies must recheck the audience before sending the same payload.
export async function submitLinuxDoReply(
  action: Extract<DiscourseAction, { type: 'reply' }>,
  { identityKey, userAgent, fetcher, signal, timeoutMs }: ReplyAccess,
  audience: Audience
) {
  const topicId = String(action.topicId);
  if (!/^\d+$/.test(topicId)) throw new Error(audience.expectPrivateMessage ? '私信会话标识不正确' : '主题标识不正确');
  if (!action.content.trim()) throw new Error('请输入回复内容');
  const request = buildDiscourseActionRequest(action);
  const target = await readLinuxDoReplyTarget(topicId, {
    fetcher,
    signal,
    timeoutMs,
    linuxDoAccess: { authenticated: true, userAgent, identityKey },
    expectPrivateMessage: audience.expectPrivateMessage
  });
  if (!audience.expectPrivateMessage) audience.validatePublicReply(target);
  const result = await runLinuxDoAction({ request, fetcher, signal, timeoutMs, userAgent });
  return discourseReplyReceipt(result, topicId);
}
