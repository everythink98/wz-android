import { YAOHUO_URL } from '@/domain/forum/sourceUrls';
import type { YaohuoTopicOperation } from '@/domain/forum/yaohuoTopicManagement';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { withRequestBeforeSend, type Fetcher } from '@/platform/network/request';
import { submitYaohuoTopicOperation } from '@/sources/yaohuo/topicManagement';
import { runNodeSeekAction } from '@/sources/nodeseek/actionClient';
import {
  buildNodeSeekCollectionRequest,
  buildNodeSeekEditReplyRequest,
  buildNodeSeekInteractionRequest,
  buildNodeSeekPollLockRequest,
  buildNodeSeekPollCreateRequest,
  buildNodeSeekReplyRequest,
  buildNodeSeekStardustPrepareRequest,
  buildNodeSeekStardustSendRequest,
  buildNodeSeekVoteRequest,
  type NodeSeekActionRequest
} from '@/sources/nodeseek/actionRequest';
import { runYaohuoAction } from '@/sources/yaohuo/actionClient';
import {
  buildYaohuoDeleteFavoriteRequest,
  buildYaohuoDeleteReplyRequest,
  buildYaohuoFavoriteRequest,
  buildYaohuoReplyRequest,
  buildYaohuoVoteRequest,
  type YaohuoActionRequest
} from '@/sources/yaohuo/actionRequest';
import { runLinuxDoAction } from '@/sources/linuxdo/actionClient';
import { buildDiscourseActionRequest, type DiscourseAction } from '@/sources/discourse/actionRequest';

type NodeSeekTransport = Omit<Parameters<typeof runNodeSeekAction>[0], 'request'>;
export type NodeSeekTopicAction = (transport: NodeSeekTransport) => ReturnType<typeof runNodeSeekAction>;

function prepareNodeSeekAction<Input>(build: (input: Input) => NodeSeekActionRequest) {
  return (input: Input): NodeSeekTopicAction => {
    const request = build(input);
    return (transport) => runNodeSeekAction({ ...transport, request });
  };
}

export const nodeSeekTopicActions = {
  collect: prepareNodeSeekAction(buildNodeSeekCollectionRequest),
  editReply: prepareNodeSeekAction(buildNodeSeekEditReplyRequest),
  interact: prepareNodeSeekAction(buildNodeSeekInteractionRequest),
  lockPoll: prepareNodeSeekAction(buildNodeSeekPollLockRequest),
  createPoll: prepareNodeSeekAction(buildNodeSeekPollCreateRequest),
  reply: prepareNodeSeekAction(buildNodeSeekReplyRequest),
  prepareStardust: prepareNodeSeekAction(buildNodeSeekStardustPrepareRequest),
  sendStardust: prepareNodeSeekAction(buildNodeSeekStardustSendRequest),
  vote: prepareNodeSeekAction(buildNodeSeekVoteRequest)
};

type YaohuoTransport = Omit<Parameters<typeof runYaohuoAction>[0], 'request'>;
export type YaohuoTopicAction = {
  cookieUrl: string;
  observesWrite: (url: string, method?: string) => boolean;
  send: (transport: YaohuoTransport) => ReturnType<typeof runYaohuoAction>;
};

function favoriteCommit(url: string, method?: string) {
  const target = new URL(url);
  const path = target.pathname.toLowerCase();
  return (
    (path === '/bbs/share.aspx' &&
      (method === 'POST' || (method === 'GET' && target.searchParams.get('action') === 'fav'))) ||
    (method === 'POST' && path === '/bbs/favlist.aspx')
  );
}

function prepareYaohuoAction<Input>(build: (input: Input) => YaohuoActionRequest, observeFavorite = false) {
  return (input: Input): YaohuoTopicAction => {
    const request = build(input);
    return {
      cookieUrl: new URL(request.path, YAOHUO_URL).toString(),
      observesWrite: observeFavorite
        ? favoriteCommit
        : (_url, method) => method === 'POST' && request.method === 'POST',
      send: (transport) => runYaohuoAction({ ...transport, request })
    };
  };
}

export const yaohuoTopicActions = {
  removeFavorite: prepareYaohuoAction(buildYaohuoDeleteFavoriteRequest, true),
  deleteReply: prepareYaohuoAction(buildYaohuoDeleteReplyRequest),
  favorite: prepareYaohuoAction(buildYaohuoFavoriteRequest, true),
  reply: prepareYaohuoAction(buildYaohuoReplyRequest),
  vote: prepareYaohuoAction(buildYaohuoVoteRequest)
};

export function runDiscourseTopicAction(
  action: DiscourseAction,
  transport: Omit<Parameters<typeof runLinuxDoAction>[0], 'request'>
) {
  return runLinuxDoAction({ ...transport, request: buildDiscourseActionRequest(action) });
}

export type { DiscourseAction };

export function yaohuoTopicOperationHandler(
  target: YaohuoTopicOperation,
  authorId: string,
  account: {
    ensureWritableSession: (source: 'yaohuo') => Promise<WritableSessionTicket>;
    isWritableSessionTicketCurrent: (ticket: WritableSessionTicket) => boolean;
  },
  network: { fetcher: Fetcher; ensureNetworkProxyReady: () => Promise<void> }
) {
  return async (password: string | undefined, signal: AbortSignal) => {
    const ticket = await account.ensureWritableSession('yaohuo');
    const check = () => {
      if (
        signal.aborted ||
        ticket.source !== 'yaohuo' ||
        ticket.identityKey !== 'yaohuo:' + authorId ||
        !account.isWritableSessionTicketCurrent(ticket)
      )
        throw new Error('站点或账号已变化');
    };
    check();
    await network.ensureNetworkProxyReady();
    check();
    const result = await submitYaohuoTopicOperation(target, password, {
      authorId,
      signal,
      userAgent: '',
      fetcher: withRequestBeforeSend(network.fetcher, check)
    });
    check();
    return result;
  };
}
