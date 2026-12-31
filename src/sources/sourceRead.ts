import {
  getNodeSeekCurrentUserIdentity,
  getNodeSeekLinkedPolls,
  getNodeSeekReplies,
  getNodeSeekTopic,
  getNodeSeekUserDetails,
  getNodeSeekUserTopics,
  getNodeSeekUserReplies,
  type NodeSeekOptions,
  type NodeSeekTopicReplyPage
} from '@/sources/nodeseek/reader';
import { getV2exReplies, getV2exTopic } from '@/sources/v2ex/reader';
import {
  checkYaohuoLoginDirect,
  getYaohuoTopicFavorite,
  getYaohuoTopicDirect,
  getYaohuoRepliesDirect
} from '@/sources/yaohuo/reader';
import { annotateSourceDiagnosticSummary } from '@/platform/diagnostics/sourceDiagnosticSummary';
import { getLinuxDoReplies, getLinuxDoReply, getLinuxDoTopic } from '@/sources/linuxdo/topic';
import { isDiscourseSource, supportsRemoteReply } from '@/domain/forum/sourceCatalog';
import type {
  Reply,
  RepliesResponse,
  ReplyOrder,
  ReplyWindowPosition,
  Source,
  Topic,
  TopicDetail,
  TopicExtrasTarget,
  UserIdentity,
  UserDetails,
  UserActivityTab,
  UserTopicsPage,
  UserRepliesPage
} from '@/domain/forum/models';
import type { ReadRequest, SiteReadAccess } from './readSession';
import type { BrowserFetchIntent } from '@/platform/network/browserFetchIntent';
import type { DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { unsupportedSourceRead } from './readAggregation';
import type { TopicRecovery } from './readContract';

type TopicTarget = ReadRequest & { source: Source; id: string; pendingReplyDeletions?: number[] };
type TopicAccess = SiteReadAccess & { nodeSeekVerifiedTarget?: NodeSeekOptions['verification'] };
export type TopicRequest = TopicTarget & {
  topic?: Topic;
  deferTopicExtras?: boolean;
  trackVisit?: boolean;
};

export function getTopic(
  input: TopicRequest & TopicAccess & { topicRecovery?: TopicRecovery; diagnosticTrace?: DiagnosticTrace }
): Promise<TopicDetail> {
  const { source, id, topic, fetcher, signal, timeoutMs } = input;
  if (source === 'yaohuo') {
    if (!topic) throw new Error('妖火详情需要主题上下文');
    return getYaohuoTopicDirect({
      topic,
      yaohuoFetcher: fetcher,
      signal,
      timeoutMs,
      deferFavorite: input.deferTopicExtras
    });
  }
  if (isDiscourseSource(source)) {
    const privateMessage = topic?.isPrivateMessage === true;
    const trackVisit = input.trackVisit && !privateMessage;
    return getLinuxDoTopic(id, {
      pendingReplyDeletions: input.pendingReplyDeletions,
      linuxDoAccess: input.discourseAuth,
      expectPrivateMessage: privateMessage,
      trackVisit,
      trackView: trackVisit,
      fetcher,
      signal,
      timeoutMs
    });
  }
  if (source === 'v2ex') return getV2exTopic(id, { fetcher, signal, timeoutMs, topicRecovery: input.topicRecovery });
  if (source === 'nodeseek')
    return getNodeSeekTopic(
      id,
      {
        fetcher,
        signal,
        timeoutMs,
        authenticated: input.nodeSeekAuthenticated,
        nodeSeekUserAgent: input.nodeSeekUserAgent,
        deferPolls: input.deferTopicExtras,
        verification: input.nodeSeekVerifiedTarget
      },
      input.diagnosticTrace
    );
  return unsupportedSourceRead(source);
}

export async function getTopicExtras(
  pending: TopicExtrasTarget,
  { fetcher, signal, nodeSeekAuthenticated, nodeSeekUserAgent }: ReadRequest & SiteReadAccess
) {
  if (pending.source === 'yaohuo') {
    const favorite = await getYaohuoTopicFavorite({ ...pending, yaohuoFetcher: fetcher, signal });
    return annotateSourceDiagnosticSummary(
      { source: pending.source, favorite },
      {
        parserVariant: 'html-topic',
        validCount: favorite ? 1 : 0,
        partialErrorCount: favorite ? 0 : 1
      }
    );
  }
  const { polls, partialErrorCount } = await getNodeSeekLinkedPolls(pending.pollIds, {
    authenticated: nodeSeekAuthenticated,
    fetcher,
    nodeSeekUserAgent,
    signal
  });
  return annotateSourceDiagnosticSummary(
    { source: pending.source, polls },
    {
      parserVariant: 'html-topic',
      validCount: polls?.length,
      partialErrorCount
    }
  );
}

export type RepliesRequest = TopicTarget & {
  categoryId?: string;
  order: ReplyOrder;
  position: ReplyWindowPosition;
  limit?: number;
  isPrivateMessage?: boolean;
  fillPages?: boolean;
  nodeSeekTopicPage?: NodeSeekTopicReplyPage;
  replyCount?: number;
};
export function getReplies(input: RepliesRequest & TopicAccess): Promise<RepliesResponse> {
  const {
    source,
    id,
    order,
    position,
    limit = source === 'yaohuo' ? 30 : 20,
    fetcher,
    replyCount,
    signal,
    timeoutMs
  } = input;
  if (isDiscourseSource(source)) {
    return getLinuxDoReplies(id, {
      pendingReplyDeletions: input.pendingReplyDeletions,
      linuxDoAccess: input.discourseAuth,
      expectPrivateMessage: input.isPrivateMessage,
      fetcher,
      limit,
      order,
      position,
      signal,
      timeoutMs
    });
  }
  if (source === 'yaohuo')
    return getYaohuoRepliesDirect({
      id,
      categoryId: input.categoryId,
      order,
      position,
      limit,
      replyCount,
      yaohuoFetcher: fetcher,
      signal,
      timeoutMs
    });
  const page = { order, position, fetcher, replyCount, signal, timeoutMs };
  if (source === 'v2ex') return getV2exReplies(id, page);
  if (source === 'nodeseek')
    return getNodeSeekReplies(id, {
      ...page,
      limit,
      fillPages: input.fillPages,
      authenticated: input.nodeSeekAuthenticated,
      nodeSeekUserAgent: input.nodeSeekUserAgent,
      topicPage: input.nodeSeekTopicPage,
      verification: input.nodeSeekVerifiedTarget
    });
  return unsupportedSourceRead(source);
}

export type ReplyRequest = TopicTarget & { floor: number };
export function getReply({
  source,
  id,
  floor,
  fetcher,
  discourseAuth,
  signal,
  timeoutMs
}: ReplyRequest & Pick<SiteReadAccess, 'fetcher' | 'discourseAuth'>): Promise<Reply> {
  if (!supportsRemoteReply(source)) throw new Error('该来源不支持按楼层读取引用');
  return getLinuxDoReply(id, floor, { linuxDoAccess: discourseAuth, fetcher, signal, timeoutMs });
}

type UserRequest = ReadRequest & { source: Source };
export type UserDetailsRequest = UserRequest & { id: string; username?: string; linuxDoUserId?: number | null };
export type UserActivityRequest = UserRequest & {
  profile: UserDetails;
  cursor?: string | null;
};

type UserAccess = UserRequest & SiteReadAccess & { browserFetchIntent?: BrowserFetchIntent };
type UserActivityReadOptions = UserActivityRequest & SiteReadAccess;

const loadLinuxDoAccount = () => import('@/sources/linuxdo/account');
const loadV2exAccount = () => import('@/sources/v2ex/account');
const loadYaohuoUser = () => import('@/sources/yaohuo/user');

export async function getUserDetails(options: UserDetailsRequest & SiteReadAccess): Promise<UserDetails> {
  const { source, id, username, fetcher, signal, timeoutMs } = options;
  const request = { fetcher, signal, timeoutMs };
  if (source === 'linuxdo')
    return (await loadLinuxDoAccount()).getLinuxDoUserDetails(id, username || id, {
      ...request,
      linuxDoUserId: options.linuxDoUserId,
      linuxDoAccess: options.discourseAuth
    });
  if (source === 'nodeseek')
    return getNodeSeekUserDetails(id, {
      ...request,
      authenticated: options.nodeSeekAuthenticated,
      nodeSeekUserAgent: options.nodeSeekUserAgent
    });
  if (source === 'v2ex') return (await loadV2exAccount()).getV2exUserDetails(id, username || id, request);
  if (source === 'yaohuo') return (await loadYaohuoUser()).getYaohuoUserDetails(id, username, request);
  return unsupportedSourceRead(source);
}

function getUserActivity(tab: 'topics', options: UserActivityReadOptions): Promise<UserTopicsPage>;
function getUserActivity(tab: 'replies', options: UserActivityReadOptions): Promise<UserRepliesPage>;
async function getUserActivity(tab: UserActivityTab, options: UserActivityReadOptions) {
  const { source, profile, cursor, fetcher, signal, timeoutMs } = options;
  const request = { cursor, fetcher, signal, timeoutMs };
  if (profile.source !== source) throw new Error('用户活动来源不匹配');
  if (source === 'linuxdo') {
    const site = await loadLinuxDoAccount();
    const read = tab === 'topics' ? site.getLinuxDoUserTopics : site.getLinuxDoUserReplies;
    return read(profile, { ...request, linuxDoAccess: options.discourseAuth });
  }
  if (source === 'nodeseek') {
    const read = tab === 'topics' ? getNodeSeekUserTopics : getNodeSeekUserReplies;
    return read(profile, {
      ...request,
      authenticated: options.nodeSeekAuthenticated,
      nodeSeekUserAgent: options.nodeSeekUserAgent
    });
  }
  if (source === 'v2ex') {
    const site = await loadV2exAccount();
    const read = tab === 'topics' ? site.getV2exUserTopics : site.getV2exUserReplies;
    return read(profile, request);
  }
  if (source === 'yaohuo') {
    const site = await loadYaohuoUser();
    const read = tab === 'topics' ? site.getYaohuoUserTopics : site.getYaohuoUserReplies;
    return read(profile, request);
  }
  return unsupportedSourceRead(source);
}

export const getUserTopics = (options: UserActivityReadOptions) => getUserActivity('topics', options);
export const getUserReplies = (options: UserActivityReadOptions) => getUserActivity('replies', options);

export function getCurrentUserIdentity(input: UserAccess): Promise<UserIdentity> {
  const { source, browserFetchIntent, fetcher, signal, timeoutMs } = input;
  if (isDiscourseSource(source)) {
    return loadLinuxDoAccount().then(({ getLinuxDoCurrentUserIdentity }) =>
      getLinuxDoCurrentUserIdentity({
        browserFetchIntent,
        linuxDoUserAgent: input.discourseAuth?.userAgent,
        fetcher,
        signal,
        timeoutMs
      })
    );
  }
  if (source === 'nodeseek')
    return getNodeSeekCurrentUserIdentity({
      browserFetchIntent,
      authenticated: input.nodeSeekAuthenticated,
      fetcher,
      nodeSeekUserAgent: input.nodeSeekUserAgent,
      signal,
      timeoutMs
    });
  if (source === 'v2ex') throw new Error('V2EX 不支持当前登录身份读取');
  if (source === 'yaohuo') return readYaohuoIdentity(input);
  return unsupportedSourceRead(source);
}

async function readYaohuoIdentity({ fetcher, signal, timeoutMs }: UserAccess): Promise<UserIdentity> {
  const check = await checkYaohuoLoginDirect({ yaohuoFetcher: fetcher, signal, timeoutMs });
  if (check.currentUser) return check.currentUser;
  if (check.loginRequired) {
    throw Object.assign(new Error(check.message || '妖火登录已失效，请重新登录。'), {
      source: 'yaohuo',
      loginRequired: true,
      reason: check.reason,
      loginUrl: check.loginUrl
    });
  }
  throw new Error('无法读取当前妖火用户身份，请重新检测妖火登录状态。');
}
