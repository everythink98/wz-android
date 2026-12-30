import type { UserIdentity } from '@/domain/forum/models';
import { accountUserIdentityKey } from '@/domain/session/siteSessionState';
import { LinuxDoCreditError } from '@/domain/forum/linuxDoCredit';
import type { SessionRuntimeSnapshot } from '@/domain/session/writableSessionGate';
import {
  RequestCanceledError,
  withAbortableTimeout,
  withRequestBeforeSend,
  type Fetcher
} from '@/platform/network/request';
import type { StoreAccess, StoreSession } from '@/platform/network/storeAccess';
import { deleteStoreCredential, loadStoreCredential, saveStoreCredential } from '@/platform/storage/storeCredentials';
import {
  beginStoreAuth,
  exchangeStoreAuth,
  paymentDocument,
  StoreAccessError,
  storeSessionFetcher,
  verifyStoreAuth,
  type StoreDocument
} from '@/sources/linuxdo/storeAuth';
import type { ReadGateway } from './readGateway';

export {
  storeDocumentOrigins,
  storeNavigation,
  StoreAccessError,
  type StoreDocument
} from '@/sources/linuxdo/storeAuth';

type Owner = Pick<SessionRuntimeSnapshot, 'sessionEpoch' | 'identityKey'> & { userId: string; username: string };
type Connection =
  | { phase: 'idle' }
  | { phase: 'connecting'; owner: Owner; signal: AbortSignal }
  | { phase: 'connected'; owner: Owner; session: StoreSession; token: string; release: () => void };

export type StoreAuthorizationOptions = {
  fetcher: Fetcher;
  gateway: Pick<ReadGateway, 'getLinuxDoForumIdentity' | 'getLinuxDoCreditAccount'>;
  runtime: () => SessionRuntimeSnapshot;
  pendingHandoff: () => Promise<unknown> | undefined;
  canOpen?: () => boolean;
  currentUser: () => Pick<UserIdentity, 'source' | 'id' | 'username'> | undefined;
  present: (document: StoreDocument, signal: AbortSignal, onMounted?: () => void) => Promise<string | null>;
  dismiss: () => void;
};

export function createStoreAuthorization(options: () => StoreAuthorizationOptions) {
  let connection: Connection = { phase: 'idle' };

  const retire = () => {
    if (connection.phase === 'connected') connection.release();
    connection = { phase: 'idle' };
  };

  const ownerIsCurrent = (owner: Owner) => {
    const current = options().runtime();
    return (
      current.sourceEnabled === true &&
      current.authenticated &&
      current.identityTrust === 'confirmed' &&
      !current.sessionTransitionPending &&
      current.sessionEpoch === owner.sessionEpoch &&
      current.identityKey === owner.identityKey
    );
  };

  async function authorize(mode: 'connect' | 'restore', signal: AbortSignal) {
    if (signal.aborted) throw new RequestCanceledError();
    const handoff = mode === 'restore' && options().pendingHandoff();
    if (handoff) {
      const { identityKey, sessionEpoch } = options().runtime();
      await withAbortableTimeout(handoff, { signal });
      const after = options().runtime();
      if (signal.aborted || sessionEpoch !== after.sessionEpoch || identityKey !== after.identityKey)
        throw new RequestCanceledError();
    }
    const { runtime, currentUser, gateway, fetcher, present, canOpen } = options();
    if (connection.phase === 'connecting' && !connection.signal.aborted)
      throw new StoreAccessError('正在连接 LD 士多，请稍候');
    const user = currentUser();
    const { identityKey, sessionEpoch } = runtime();
    const userId = user?.id.trim();
    if (
      user?.source !== 'linuxdo' ||
      !userId ||
      !user.username ||
      identityKey !== accountUserIdentityKey('linuxdo', userId)
    ) {
      if (mode === 'restore') return null;
      throw new StoreAccessError('请先登录 L 站，再连接 LD 士多');
    }
    const owner = { identityKey, sessionEpoch, userId, username: user.username };
    if (!ownerIsCurrent(owner)) throw new StoreAccessError('请先确认当前 L 站登录状态');
    retire();
    const pending = { phase: 'connecting', owner, signal } as const;
    connection = pending;
    const active = () => connection === pending && !signal.aborted && ownerIsCurrent(owner);
    const assertActive = () => {
      if (!active()) throw new RequestCanceledError();
    };
    const context = { fetcher: withRequestBeforeSend(fetcher, assertActive), signal };
    const forum = () => gateway.getLinuxDoForumIdentity({ userId: owner.userId, username: owner.username, signal });
    try {
      const { userId: uid, username } = await forum();
      assertActive();
      let token: string | null;
      if (mode === 'restore') {
        token = await loadStoreCredential(uid);
        assertActive();
        if (!token) return null;
      } else {
        // A background round trip invalidates preparation even before a WebView exists.
        // Once mounted, the surface owns the handoff and may survive backgrounding.
        const assertPreparing = () => {
          assertActive();
          if (canOpen && !canOpen()) throw new RequestCanceledError();
        };
        assertPreparing();
        const authorization = await beginStoreAuth({
          fetcher: withRequestBeforeSend(fetcher, assertPreparing),
          signal
        });
        assertPreparing();
        const callback = await present(authorization.document, signal);
        assertActive();
        if (!callback) return null;
        // A Connect login can replace forum cookies even when the username appears unchanged.
        const settled = await forum();
        assertActive();
        if (settled.userId !== uid) throw new StoreAccessError('L 站账号已切换，请重新连接 LD 士多');
        token = await exchangeStoreAuth(context, authorization, callback, uid);
        assertActive();
      }
      const verified = await verifyStoreAuth(context, token, uid);
      assertActive();
      if (!verified) {
        if (mode === 'connect') throw new StoreAccessError('LD 士多授权过期或账号不一致，请重新连接');
        await deleteStoreCredential(uid, token);
        return null;
      }
      if (mode === 'connect' && !(await saveStoreCredential(uid, token, active))) throw new RequestCanceledError();
      assertActive();
      // Only replacement or retirement loses ownership. A temporarily blocked forum check can recover.
      const isAttached = (): boolean => connection.phase === 'connected' && connection.session === session;
      const isCurrent = () =>
        isAttached() && !signal.aborted && Date.now() < verified.validUntil && ownerIsCurrent(owner);
      const session: StoreSession = {
        uid,
        username,
        trustLevel: verified.trustLevel,
        validUntil: verified.validUntil,
        isAttached,
        isCurrent,
        fetcher: storeSessionFetcher(fetcher, token, isCurrent)
      };
      const cancel = () => {
        if (isAttached()) retire();
      };
      connection = {
        phase: 'connected',
        owner,
        session,
        token,
        release: () => signal.removeEventListener('abort', cancel)
      };
      signal.addEventListener('abort', cancel, { once: true });
      return session;
    } catch (error) {
      if (signal.aborted || connection !== pending || error instanceof RequestCanceledError)
        throw new RequestCanceledError();
      if (error instanceof StoreAccessError || error instanceof LinuxDoCreditError) throw error;
      throw new StoreAccessError(
        mode === 'connect' ? '未能确认授权结果，请重新连接 LD 士多' : '暂时无法核对 LD 士多登录状态，请稍后重试'
      );
    } finally {
      if (connection === pending) connection = { phase: 'idle' };
    }
  }

  const access: StoreAccess = {
    restore: (signal) => authorize('restore', signal),
    connect: (signal) => authorize('connect', signal),
    async disconnect() {
      const previous = connection;
      options().dismiss();
      if (previous.phase === 'connected') {
        try {
          await deleteStoreCredential(previous.session.uid, previous.token);
        } catch {
          throw new StoreAccessError('无法移除本机 LD 士多授权，请重试');
        }
      }
      // Keep the verified owner available for a failed deletion, never retire a newer connection.
      if (connection === previous) retire();
    },
    async pay(raw, signal, onMounted) {
      const document = paymentDocument(raw);
      const { gateway, present } = options();
      if (connection.phase !== 'connected' || !connection.session.isCurrent()) {
        throw new StoreAccessError('请先使用当前 L 站账号连接 LD 士多');
      }
      const { session, owner } = connection;
      if (signal.aborted) throw new RequestCanceledError();
      try {
        const credit = await gateway.getLinuxDoCreditAccount({
          userId: owner.userId,
          username: owner.username,
          signal
        });
        if (signal.aborted || !session.isCurrent()) throw new RequestCanceledError();
        if (credit.userId !== session.uid) throw new StoreAccessError('LDC 账号与 LD 士多不一致，请先核对账号');
        await present(document, signal, onMounted);
        if (signal.aborted || !session.isCurrent()) throw new RequestCanceledError();
      } catch (error) {
        if (signal.aborted || error instanceof RequestCanceledError) throw new RequestCanceledError();
        if (error instanceof StoreAccessError) throw error;
        throw new StoreAccessError('无法核对付款账号，请先在「我的」连接当前账号的 LDC');
      }
    }
  };
  return { access, retire };
}
