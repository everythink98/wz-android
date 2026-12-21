import { YAOHUO_URL } from '@/domain/forum/sourceUrls';
import type { YaohuoTopicOperation } from '@/domain/forum/yaohuoTopicManagement';
import type { WritableSessionTicket } from '@/domain/session/writableSessionGate';
import { RequestCanceledError, type Fetcher } from '@/platform/network/request';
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
type NodeSeekActionKind = 'reply' | 'edit-reply' | 'interaction' | 'create-poll' | 'prepare-stardust' | 'send-stardust';
export type NodeSeekTopicAction<Kind extends NodeSeekActionKind> = {
  kind: Kind;
  send: (transport: NodeSeekTransport) => ReturnType<typeof runNodeSeekAction>;
};
function prepareNodeSeekAction<Input, Kind extends NodeSeekActionKind>(
  kind: Kind,
  build: (input: Input) => NodeSeekActionRequest
) {
  return (input: Input): NodeSeekTopicAction<Kind> => {
    const request = build(input);
    return { kind, send: (transport) => runNodeSeekAction({ ...transport, request }) };
  };
}

export const nodeSeekTopicActions = {
  collect: prepareNodeSeekAction('interaction', buildNodeSeekCollectionRequest),
  editReply: prepareNodeSeekAction('edit-reply', buildNodeSeekEditReplyRequest),
  interact: prepareNodeSeekAction('interaction', buildNodeSeekInteractionRequest),
  lockPoll: prepareNodeSeekAction('interaction', buildNodeSeekPollLockRequest),
  createPoll: prepareNodeSeekAction('create-poll', buildNodeSeekPollCreateRequest),
  reply: prepareNodeSeekAction('reply', buildNodeSeekReplyRequest),
  prepareStardust: prepareNodeSeekAction('prepare-stardust', buildNodeSeekStardustPrepareRequest),
  sendStardust: prepareNodeSeekAction('send-stardust', buildNodeSeekStardustSendRequest),
  vote: prepareNodeSeekAction('interaction', buildNodeSeekVoteRequest)
};

type YaohuoTransport = Omit<Parameters<typeof runYaohuoAction>[0], 'request'>;
type YaohuoActionKind = 'reply' | 'delete-reply' | 'favorite' | 'vote';
export type YaohuoTopicAction<Kind extends YaohuoActionKind = YaohuoActionKind> = {
  kind: Kind;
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

function prepareYaohuoAction<Input, Kind extends YaohuoActionKind>(
  kind: Kind,
  build: (input: Input) => YaohuoActionRequest
) {
  return (input: Input): YaohuoTopicAction<Kind> => {
    const request = build(input);
    return {
      kind,
      cookieUrl: new URL(request.path, YAOHUO_URL).toString(),
      observesWrite:
        kind === 'favorite' ? favoriteCommit : (_url, method) => method === 'POST' && request.method === 'POST',
      send: (transport) => runYaohuoAction({ ...transport, request })
    };
  };
}

export const yaohuoTopicActions = {
  removeFavorite: prepareYaohuoAction('favorite', buildYaohuoDeleteFavoriteRequest),
  deleteReply: prepareYaohuoAction('delete-reply', buildYaohuoDeleteReplyRequest),
  favorite: prepareYaohuoAction('favorite', buildYaohuoFavoriteRequest),
  reply: prepareYaohuoAction('reply', buildYaohuoReplyRequest),
  vote: prepareYaohuoAction('vote', buildYaohuoVoteRequest)
};

export { submitLinuxDoReply } from '@/sources/linuxdo/reply';

export function runDiscourseTopicAction(
  action: Exclude<DiscourseAction, { type: 'reply' }>,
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
  network: { fetcher: Fetcher; ensureNetworkProxyReady: () => Promise<void> },
  onDeleted?: (receipt: { sessionEpoch: number; authorId: string; topicId: string }) => void
) {
  return async (password: string | undefined, signal: AbortSignal) => {
    const ticket = await account.ensureWritableSession('yaohuo').catch(() => null);
    if (!ticket) return 'not-sent' as const;
    const ownsWrite = () =>
      ticket.source === 'yaohuo' &&
      ticket.identityKey === 'yaohuo:' + authorId &&
      account.isWritableSessionTicketCurrent(ticket);
    const check = () => {
      if (signal.aborted || !ownsWrite()) throw new Error('站点或账号已变化');
    };
    try {
      check();
      await network.ensureNetworkProxyReady();
      check();
    } catch {
      return 'not-sent' as const;
    }
    const result = await submitYaohuoTopicOperation(target, password, {
      authorId,
      signal,
      userAgent: '',
      fetcher: network.fetcher,
      assertCurrent: check
    });
    if (result === 'not-sent') return result;
    // Only a positive receipt from the original account outlives the dialog.
    if (!ownsWrite()) throw new Error('站点或账号已变化');
    if (result === 'deleted')
      onDeleted?.({ sessionEpoch: ticket.sessionEpoch, authorId, topicId: target.page.topicId });
    if (signal.aborted) throw new RequestCanceledError();
    return result;
  };
}
