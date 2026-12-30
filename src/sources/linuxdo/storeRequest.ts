import { isRecord } from '@/domain/shared/record';
import { StoreError, STORE_ORIGIN } from '@/domain/store/store';
import type { StoreSession } from '@/platform/network/storeAccess';
import {
  fetchWithTimeout,
  RequestCanceledError,
  withRequestBeforeSend,
  withSingleShotRequest,
  type Fetcher
} from '@/platform/network/request';

interface StoreOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: Record<string, unknown>;
  signal?: AbortSignal;
  private?: boolean;
}

export type StoreRequest = (path: string, options?: StoreOptions) => Promise<Record<string, unknown>>;
export interface StoreRequestContext {
  fetcher: Fetcher;
  session?: StoreSession;
  lifetime: AbortSignal;
  canRead: () => boolean;
  canWrite: () => boolean;
  onExpired: () => void;
}

export const STORE_SHOP_API = 'https://api2.ldcstore.com/api/shop';
const authFailures = new Set([
  'AUTH_REQUIRED',
  'AUTH_INVALID',
  'AUTH_EXPIRED',
  'UNAUTHORIZED',
  'INVALID_TOKEN',
  'TOKEN_EXPIRED',
  'INVALID_OR_EXPIRED_TOKEN'
]);
const reasons: Record<string, string> = {
  ORDER_SUBMISSION_CONFLICT: '本次兑换结果待核对，请先查询原订单',
  PURCHASE_LIMIT_EXCEEDED: '已超出当前账号可兑换的数量',
  FULFILLMENT_RULE_NOT_ACCEPTED: '卖家尚未确认发货规则，暂时无法兑换',
  PRICE_CHANGED: '商品金额已变化，请重新确认',
  ORDER_PRICE_CHANGED: '商品金额已变化，请重新确认',
  OUT_OF_STOCK: '商品已售罄',
  ACCOUNT_SUSPENDED: '当前士多账号已被限制使用'
};

function readEnvelope(response: Response, payload: unknown, write: boolean, expired: () => void) {
  const envelope = isRecord(payload) ? payload : undefined;
  const error = isRecord(envelope?.error) ? envelope.error : undefined;
  const rawCode = error?.code ?? envelope?.code ?? envelope?.errorCode;
  const code = typeof rawCode === 'string' && /^[A-Z_0-9]{1,80}$/.test(rawCode) ? rawCode : '';
  const status =
    response.ok && envelope?.success === false && typeof envelope.status === 'number'
      ? envelope.status
      : response.status;
  const detail = error?.message ?? envelope?.error;
  const rejected =
    envelope?.success === false &&
    (!!code || (typeof detail === 'string' && !!detail.trim())) &&
    status >= 400 &&
    status < 500 &&
    status !== 408;
  if (status === 401 || authFailures.has(code)) {
    expired();
    throw new StoreError('请连接 LD 士多后继续', code || 'AUTH_REQUIRED', 401, write && !rejected);
  }
  if (!response.ok || envelope?.success === false) {
    const reason =
      reasons[code] ||
      (status === 403
        ? '当前账号无权访问此内容'
        : status === 404
          ? '内容不存在或已下架'
          : status === 429
            ? '访问过于频繁，请稍后再试'
            : '士多请求未完成，请稍后重试');
    throw new StoreError(reason, code, status, write && !rejected);
  }
  if (envelope?.success === true) {
    const result = 'data' in envelope ? envelope.data : envelope;
    const data = isRecord(result) && result.success === true && 'data' in result ? result.data : result;
    if (data === null) return {};
    if (isRecord(data) && data.success !== false) return data;
  }
  throw new StoreError('士多返回的信息不完整', 'INVALID_RESPONSE', status, write);
}

export function createStoreRequest(context: StoreRequestContext): StoreRequest {
  return async (path, options = {}) => {
    const { session, lifetime } = context;
    const method = options.method ?? 'GET';
    const write = method !== 'GET';
    const url = STORE_SHOP_API + path;
    if (!path.startsWith('/') || !new URL(url).href.startsWith(STORE_SHOP_API + '/') || /[\\#]/.test(path))
      throw new StoreError('商城请求地址无效');
    if ((write || options.private) && !session) throw new StoreError('请先连接 LD 士多', 'AUTH_REQUIRED', 401);
    const dispatch = { mayHaveSent: false };
    const stale = () =>
      lifetime.aborted ||
      options.signal?.aborted ||
      !context.canRead() ||
      (session && !session.isCurrent()) ||
      (write && !context.canWrite());
    const changed = (uncertain = false) =>
      new StoreError('当前页面或账号已变化，请重新确认', 'SESSION_CHANGED', 0, uncertain);
    const check = () => {
      if (stale()) throw changed();
    };
    const request: RequestInit = {
      method,
      credentials: 'omit',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Origin: STORE_ORIGIN,
        'Cache-Control': 'no-store',
        ...(options.body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: options.signal
    };
    let result: { response: Response; body: unknown };
    try {
      result = await fetchWithTimeout(
        url,
        withSingleShotRequest(request),
        {
          fetcher: withRequestBeforeSend(session?.fetcher ?? context.fetcher, check, dispatch),
          signal: lifetime,
          timeoutMs: 15000
        },
        async (response) => {
          if (response.url && new URL(response.url).href !== new URL(url).href)
            throw new StoreError('士多返回地址异常', 'INVALID_RESPONSE', response.status, write);
          const body = await response.json().catch(() => null);
          return { response, body };
        }
      );
    } catch (error) {
      const uncertain = write && dispatch.mayHaveSent;
      if (error instanceof StoreError && (!uncertain || error.mayHaveSent)) throw error;
      if (error instanceof RequestCanceledError || stale()) throw changed(uncertain);
      throw new StoreError(
        uncertain ? '操作结果待核对，请先刷新确认' : '暂时无法连接 LD 士多，请检查网络后重试',
        (error instanceof StoreError && error.code) || 'NETWORK',
        error instanceof StoreError ? error.status : 0,
        uncertain
      );
    }
    if (stale()) throw changed(write);
    return readEnvelope(result.response, result.body, write, () => {
      if (session) context.onExpired();
    });
  };
}
