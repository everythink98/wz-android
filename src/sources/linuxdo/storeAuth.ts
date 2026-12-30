import { fromByteArray } from 'base64-js';
import { isRecord } from '@/domain/shared/record';
import { sha256Hex } from '@/domain/network/sha256';
import { isStorePaymentUrl, StoreError, STORE_ORIGIN as STORE } from '@/domain/store/store';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { decodeResponseUtf8, decodeStandardBase64 } from '@/platform/network/responseBytes';
import {
  fetchWithTimeout,
  RequestCanceledError,
  withRequestBeforeSend,
  withSingleShotRequest,
  type Fetcher
} from '@/platform/network/request';
import { STORE_SHOP_API } from './storeRequest';

const CALLBACK = STORE + '/auth/callback';
const CONNECT = 'https://connect.linux.do';
const CREDIT = 'https://credit.linux.do';
const AUTH = 'https://api1.ldcstore.com/api/auth';
const SHOP = STORE_SHOP_API + '/';
const callbacks = [
  AUTH + '/callback',
  ...['api', 'api1', 'api2'].map((host) => 'https://' + host + '.ldspro.qzz.io/api/auth/callback')
];

export class StoreAccessError extends StoreError {}

type RequestContext = { fetcher: Fetcher; signal: AbortSignal };
export type StoreDocument = { kind: 'connect'; uri: string; callback: string } | { kind: 'pay'; uri: string };

function secureUrl(raw: string) {
  if (
    typeof raw !== 'string' ||
    raw.length > 32768 ||
    !/^https:\/\/[^/?#@\\]+(?:[/?#]|$)/.test(raw) ||
    /[\s\\]/.test(raw)
  )
    return null;
  try {
    const url = new URL(raw);
    return url.username || url.password || url.port ? null : url;
  } catch {
    return null;
  }
}

export function paymentDocument(raw: string): StoreDocument {
  const url = secureUrl(raw);
  if (!url || !isStorePaymentUrl(raw)) throw new StoreAccessError('收银台地址无效，请返回订单核对');
  return { kind: 'pay', uri: url.href };
}

export function storeDocumentOrigins(document: StoreDocument) {
  return document.kind === 'pay'
    ? [CREDIT, STORE]
    : [CONNECT, 'https://linux.do', new URL(document.callback).origin, STORE];
}

export function storeNavigation(document: StoreDocument, raw: string): 'allow' | 'return' | 'block' {
  const url = secureUrl(raw);
  if (!url) return 'block';
  const endpoint = url.origin + url.pathname;
  if (document.kind === 'pay') {
    if (endpoint === STORE + '/pay/signal') return 'return';
    return url.origin === CREDIT ? 'allow' : 'block';
  }
  if (endpoint === CALLBACK) return 'return';
  if (url.origin === CONNECT || url.origin === 'https://linux.do' || endpoint === document.callback) return 'allow';
  return 'block';
}

function decodeJson(encoded: string): unknown {
  try {
    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = decodeStandardBase64(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    if (!bytes) return null;
    const json = decodeResponseUtf8(bytes);
    return JSON.parse(json.startsWith('%') ? decodeURIComponent(json) : json);
  } catch {
    return null;
  }
}

function identityMatches(user: unknown, uid: string) {
  if (!isRecord(user) || (user.site !== undefined && user.site !== 'linux.do')) return false;
  const id = user.id;
  return (typeof id === 'string' || Number.isSafeInteger(id)) && String(id) === uid;
}

function tokenClaims(token: string, uid: string) {
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  const [header, payload] = token.split('.');
  const algorithm = decodeJson(header);
  const claims = decodeJson(payload);
  if (!isRecord(algorithm) || algorithm.alg !== 'HS256' || !isRecord(claims)) return null;
  if (!identityMatches({ id: claims.sub ?? claims.id, site: claims.site }, uid)) return null;
  if (typeof claims.exp !== 'number' || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= Date.now() + 30000)
    return null;
  if (
    claims.nbf !== undefined &&
    (typeof claims.nbf !== 'number' || !Number.isSafeInteger(claims.nbf) || claims.nbf * 1000 > Date.now())
  )
    return null;
  return { validUntil: claims.exp * 1000 - 30000, level: claims.trust_level ?? claims.trustLevel };
}

async function authData(url: string, context: RequestContext, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  headers.set('Cache-Control', 'no-store');
  headers.set('Origin', STORE);
  return fetchWithTimeout(
    url,
    withSingleShotRequest({ ...init, headers, credentials: 'omit', redirect: 'error' }),
    context,
    async (response) => {
      if (response.url && response.url !== url) throw new StoreAccessError('无法确认 LD 士多登录服务，请稍后重试');
      if (response.status === 401 && url === SHOP + 'auth/verify') return null;
      if (!response.ok) throw new StoreAccessError('LD 士多登录服务暂不可用，请稍后重试');
      const body: unknown = await response.json();
      if (!isRecord(body) || body.success !== true) throw new StoreAccessError('LD 士多登录校验失败，请重新连接');
      return isRecord(body.data) ? body.data : body;
    }
  );
}

export async function beginStoreAuth(context: RequestContext) {
  const verifier = await nativeSecureRandomHex(32);
  if (!/^[0-9a-f]{64}$/.test(verifier)) throw new StoreAccessError('无法生成安全校验信息，请重试');
  const hash = sha256Hex(verifier);
  const digest = Uint8Array.from({ length: 32 }, (_, i) => parseInt(hash.slice(2 * i, 2 * i + 2), 16));
  const challenge = fromByteArray(digest).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const data = await authData(
    AUTH + '/init?site=linux.do&return_url=' + encodeURIComponent(CALLBACK) + '&code_challenge=' + challenge,
    context
  );
  const url = typeof data?.auth_url === 'string' ? secureUrl(data.auth_url) : null;
  const field = (name: string) => {
    const values = url?.searchParams.getAll(name);
    return values?.length === 1 ? values[0] : '';
  };
  const callback = field('redirect_uri');
  if (
    !url ||
    url.origin !== CONNECT ||
    url.pathname !== '/oauth2/authorize' ||
    url.hash ||
    field('response_type') !== 'code' ||
    !field('client_id') ||
    !field('state') ||
    !callbacks.includes(callback) ||
    typeof data?.state !== 'string' ||
    !data.state ||
    data.state.length > 8192
  ) {
    throw new StoreAccessError('无法确认 LD 士多授权地址，请重新连接');
  }
  const document: StoreDocument = { kind: 'connect', uri: url.href, callback };
  return { document, verifier, state: data.state };
}

type Authorization = Awaited<ReturnType<typeof beginStoreAuth>>;

function callbackCode(authorization: Authorization, raw: string) {
  const url = secureUrl(raw);
  if (!url || url.origin + url.pathname !== CALLBACK) return null;
  const params = [url.searchParams, new URLSearchParams(url.hash.slice(1))];
  const values = params.flatMap((fields) => fields.getAll('ldsp_oauth'));
  if (values.length !== 1 || !values[0]) return null;
  const handoff = decodeJson(values[0].replace(/ /g, '+'));
  if (
    !isRecord(handoff) ||
    handoff.s !== authorization.state ||
    typeof handoff.c !== 'string' ||
    !/^[\w-]{43,128}$/.test(handoff.c) ||
    typeof handoff.exp !== 'number' ||
    !Number.isSafeInteger(handoff.exp) ||
    handoff.exp <= 0
  )
    return null;
  return handoff.c;
}

export async function exchangeStoreAuth(
  context: RequestContext,
  authorization: Authorization,
  raw: string,
  uid: string
) {
  const code = callbackCode(authorization, raw);
  if (!code) throw new StoreAccessError('授权回调无效，请重新连接 LD 士多');
  const data = await authData(SHOP + 'auth/exchange', context, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, state: authorization.state, verifier: authorization.verifier, origin: STORE })
  });
  if (!data || typeof data.token !== 'string' || (data.user !== undefined && !identityMatches(data.user, uid))) {
    throw new StoreAccessError('LD 士多与当前 L 站账号不一致，请重新连接');
  }
  return data.token;
}

function readTrustLevel(value: unknown) {
  const level = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof level === 'number' && Number.isInteger(level) && level >= 0 && level <= 4 ? level : undefined;
}

export async function verifyStoreAuth(context: RequestContext, token: string, uid: string) {
  // Parsing local claims can only reject a candidate. The service verifies the signature and current identity.
  const claims = tokenClaims(token, uid);
  if (!claims) return null;
  const data = await authData(SHOP + 'auth/verify', context, { headers: { Authorization: 'Bearer ' + token } });
  if (!data || data.authenticated !== true || !isRecord(data.user) || !identityMatches(data.user, uid)) return null;
  const trustLevel =
    readTrustLevel(data.user.trust_level ?? data.user.trustLevel ?? data.trust_level ?? data.trustLevel) ??
    readTrustLevel(claims.level);
  return { validUntil: claims.validUntil, trustLevel };
}

export function storeSessionFetcher(fetcher: Fetcher, token: string, isCurrent: () => boolean): Fetcher {
  const assertCurrent = () => {
    if (!isCurrent()) throw new RequestCanceledError();
  };
  const guarded = withRequestBeforeSend(fetcher, assertCurrent);
  return async (input, init) => {
    const url = secureUrl(input);
    const method = init?.method ?? 'GET';
    if (
      !url ||
      !input.startsWith(SHOP) ||
      !url.href.startsWith(SHOP) ||
      url.hash ||
      /%(?:2f|5c|2e|25)/i.test(url.pathname) ||
      !(
        method === 'GET' ||
        method === 'POST' ||
        (method === 'DELETE' && /^\/api\/shop\/(?:products|comments)\//.test(url.pathname))
      )
    ) {
      throw new StoreAccessError('无法确认 LD 士多请求地址');
    }
    const headers = new Headers(init?.headers);
    headers.delete('Cookie');
    headers.set('Cache-Control', 'no-store');
    headers.set('Origin', STORE);
    headers.set('Authorization', 'Bearer ' + token);
    const response = await guarded(
      url.href,
      withSingleShotRequest({ ...init, headers, credentials: 'omit', redirect: 'error' })
    );
    assertCurrent();
    if (response.url && response.url !== url.href)
      throw new StoreAccessError('无法确认 LD 士多响应来源', 'INVALID_RESPONSE', response.status, method !== 'GET');
    return response;
  };
}
