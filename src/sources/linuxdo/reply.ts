import { authenticatedReadScope } from '@/domain/forum/readPlan';
import type { Fetcher, RequestOptions } from '@/platform/network/request';
import { buildDiscourseActionRequest, type DiscourseAction } from '@/sources/discourse/actionRequest';
import { discourseReplyReceipt } from './replyReceipt';
import { runLinuxDoAction } from './actionClient';
import { categoryMapFromData, readLinuxDoCategoryMinPostLength } from './reader';
import { readLinuxDoReplyTarget } from './topic';

type ReplyAccess = RequestOptions & { fetcher: Fetcher; identityKey: string; userAgent?: string };
type Audience =
  | { expectPrivateMessage: true }
  | {
      expectPrivateMessage: false | undefined;
      categoryId?: string;
      sessionEpoch: number;
      isCurrent: () => boolean;
      onTooShort: (minimum: number) => never;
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
  const options = {
    fetcher,
    signal,
    timeoutMs,
    linuxDoAccess: { authenticated: true, userAgent, identityKey },
    expectPrivateMessage: audience.expectPrivateMessage
  };
  const target = await readLinuxDoReplyTarget(topicId, options);
  if (!audience.expectPrivateMessage) {
    const categoryId = String(target.category_id ?? audience.categoryId ?? '');
    const minimum =
      categoryMapFromData(target).get(categoryId)?.minPostLength ??
      (await readLinuxDoCategoryMinPostLength(categoryId, {
        ...options,
        linuxDoAccess: {
          ...options.linuxDoAccess,
          categoryCacheScope: authenticatedReadScope(audience.sessionEpoch),
          isCurrent: audience.isCurrent
        }
      }));
    if (minimum && action.content.trim().length < minimum) audience.onTooShort(minimum);
  }
  const result = await runLinuxDoAction({ request, fetcher, signal, timeoutMs, userAgent });
  return discourseReplyReceipt(result, topicId);
}
