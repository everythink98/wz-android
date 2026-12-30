import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as SecureStore from 'expo-secure-store';
import { confirmedSessionSnapshot } from '../../tests/helpers/accountSessions';
import {
  prepareRequestToSend,
  RequestCanceledError,
  UPLOAD_SINGLE_SHOT_HEADER,
  type Fetcher
} from '@/platform/network/request';
import { loadStoreCredential, saveStoreCredential } from '@/platform/storage/storeCredentials';
import { createStoreAuthorization, storeNavigation, type StoreAuthorizationOptions } from './storeAuthorization';

vi.mock('expo-secure-store', async () => (await import('../../tests/helpers/storageMocks')).memorySecureStore());
vi.mock('@/platform/android/secureRandom', () => ({ nativeSecureRandomHex: async () => 'f'.repeat(64) }));

const store = 'https://ldcstore.com';
const shop = 'https://api2.ldcstore.com/api/shop/';
const serviceCallback = 'https://api1.ldcstore.com/api/auth/callback';
const authorize =
  'https://connect.linux.do/oauth2/authorize?client_id=shop&response_type=code&state=test&redirect_uri=' +
  encodeURIComponent(serviceCallback);
const handoff = { c: 'a'.repeat(43), s: 'test', exp: 1 };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const callback = store + '/auth/callback#ldsp_oauth=' + encode(handoff);
const payment = 'https://credit.linux.do/checkout';
const user = { id: '7', site: 'linux.do' };
const token = (overrides = {}) =>
  [
    encode({ alg: 'HS256' }),
    encode({ sub: '7', site: 'linux.do', exp: Math.floor(Date.now() / 1000) + 3600, trust_level: 2, ...overrides }),
    'fixture'
  ].join('.');
const envelope = (data: unknown) => Response.json({ success: true, data });
const credentials = (SecureStore as typeof SecureStore & { __store: Map<string, string> }).__store;

function setup(pendingHandoff?: StoreAuthorizationOptions['pendingHandoff'], userId = 'alice') {
  const owner = confirmedSessionSnapshot('linuxdo', 'linuxdo:alice', 4);
  const controller = new AbortController();
  const fetcher = vi.fn<Fetcher>(async (url) => {
    if (url.startsWith('https://api1.ldcstore.com/api/auth/init?'))
      return envelope({ auth_url: authorize, state: 'test' });
    if (url === shop + 'auth/exchange') return envelope({ token: token(), user });
    if (url === shop + 'auth/verify') return envelope({ authenticated: true, user });
    return envelope({});
  });
  const present = vi.fn<StoreAuthorizationOptions['present']>(async (document) =>
    document.kind === 'connect' ? callback : null
  );
  const forum = vi.fn(async () => ({ userId: '7', username: 'alice' }));
  const credit = vi.fn(async () => ({ userId: '7', username: 'alice', availableBalance: '0', pendingBalance: '0' }));
  const { access, retire } = createStoreAuthorization(() => ({
    gateway: { getLinuxDoForumIdentity: forum, getLinuxDoCreditAccount: credit },
    currentUser: () => ({ source: 'linuxdo', id: userId, username: 'alice' }),
    runtime: () => owner,
    pendingHandoff: pendingHandoff ?? (() => undefined),
    fetcher,
    dismiss: vi.fn(),
    present
  }));
  return { owner, fetcher, present, access, retire, controller, signal: controller.signal, forum, credit };
}

beforeEach(() => {
  credentials.clear();
  vi.resetAllMocks();
});

describe('LD store authorization', () => {
  it('restores the confirmed owner using the normalized forum user ID', async () => {
    const { access, signal, forum } = setup(undefined, ' alice ');
    await access.restore(signal);
    expect(forum).toHaveBeenCalledWith(expect.objectContaining({ userId: 'alice' }));
  });
  it.each(['cancel', 'new session'] as const)(
    'does not restore after %s while awaiting a forum handoff',
    async (change) => {
      const handoff = Promise.withResolvers<void>();
      const { owner, access, signal, controller, forum, fetcher } = setup(() => handoff.promise);
      owner.sessionTransitionPending = true;
      const pending = access.restore(signal);
      if (change === 'cancel') controller.abort();
      else {
        owner.sessionEpoch++;
        owner.sessionTransitionPending = false;
        handoff.resolve();
      }
      await expect(pending).rejects.toBeInstanceOf(RequestCanceledError);
      handoff.resolve();
      expect(forum).not.toHaveBeenCalled();
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('uses S256, hands only the validated Connect URL to the page and verifies before saving', async () => {
    const { access, signal, fetcher, present, forum } = setup();
    const session = await access.connect(signal);
    expect(forum).toHaveBeenCalledTimes(2);
    expect(present.mock.calls[0][0]).toEqual({ kind: 'connect', uri: authorize, callback: serviceCallback });
    const [initial, exchange, verify] = fetcher.mock.calls;
    const query = new URL(initial[0]).searchParams;
    expect(query.get('code_challenge')).toBe(createHash('sha256').update('f'.repeat(64)).digest('base64url'));
    expect(query.get('return_url')).toBe(store + '/auth/callback');
    expect(query.get('site')).toBe('linux.do');
    expect(exchange[0]).toBe(shop + 'auth/exchange');
    expect(exchange[1]?.method).toBe('POST');
    expect(JSON.parse(String(exchange[1]?.body))).toEqual({
      code: handoff.c,
      state: 'test',
      verifier: 'f'.repeat(64),
      origin: store
    });
    expect(verify[0]).toBe(shop + 'auth/verify');
    for (const [, init] of fetcher.mock.calls) {
      expect(init?.credentials).toBe('omit');
      expect(init?.cache).toBeUndefined();
      expect(new Headers(init?.headers).get('Cache-Control')).toBe('no-store');
      expect(new Headers(init?.headers).get(UPLOAD_SINGLE_SHOT_HEADER)).toBe('1');
    }
    expect(new Headers(verify[1]?.headers).has('Authorization')).toBe(true);
    expect(credentials.size).toBe(1);
    expect(session).toMatchObject({ uid: '7', username: 'alice', trustLevel: 2 });
    expect(session).not.toHaveProperty('token');
    await access.disconnect();
    expect(session?.isCurrent()).toBe(false);
    expect(credentials.size).toBe(0);
  });

  it('keeps ownership after a failed disconnect so a second attempt can remove the same credential', async () => {
    const { access, signal } = setup();
    const session = await access.connect(signal);
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('unavailable'));
    await expect(access.disconnect()).rejects.toThrow('无法移除');
    expect(session?.isCurrent()).toBe(true);
    await access.disconnect();
    expect(session?.isCurrent()).toBe(false);
    expect(await access.restore(signal)).toBeNull();
    expect(credentials.size).toBe(0);
  });

  it.each([
    callback.replace('ldcstore.com', 'ldcstore.com.invalid'),
    callback.replace('/auth/callback', '/pay/signal'),
    callback + '&ldsp_oauth=' + encode(handoff),
    store + '/auth/callback?ldsp_oauth=' + encode({ ...handoff, s: 'other' }),
    store + '/auth/callback?ldsp_oauth=' + encode({ ...handoff, c: 'short' }),
    store + '/auth/callback?ldsp_oauth=%%%bad'
  ])('rejects an untrusted or ambiguous handoff before exchange, case %#', async (value) => {
    const { access, present, signal, fetcher } = setup();
    present.mockResolvedValueOnce(value);
    await expect(access.connect(signal)).rejects.toThrow('授权回调无效');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(credentials.size).toBe(0);
  });

  it('discards a grant when a new numeric ID now owns the same forum username', async () => {
    const { access, signal, fetcher, forum } = setup();
    forum
      .mockResolvedValueOnce({ userId: '7', username: 'alice' })
      .mockResolvedValueOnce({ userId: '8', username: 'alice' });
    await expect(access.connect(signal)).rejects.toThrow('账号已切换');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('allows the previous service callback only for the Connect attempt that received it', async () => {
    const { access, present, signal, fetcher } = setup();
    const legacy = 'https://api1.ldspro.qzz.io/api/auth/callback';
    const url = new URL(authorize);
    url.searchParams.set('redirect_uri', legacy);
    fetcher.mockResolvedValueOnce(envelope({ auth_url: url.href, state: 'test' }));
    present.mockResolvedValueOnce(null);
    await expect(access.connect(signal)).resolves.toBeNull();
    const document = present.mock.calls[0][0];
    expect(storeNavigation(document, legacy)).toBe('allow');
    expect(storeNavigation(document, serviceCallback)).toBe('block');
  });

  it.each([
    'https://api1.ldcstore.com.invalid/api/auth/callback',
    'https://other.ldcstore.com/api/auth/callback',
    'https://api1.ldcstore.com/api/auth/other'
  ])('rejects an untrusted Connect redirect before opening the page, case %#', async (redirect) => {
    const { access, present, signal, fetcher } = setup();
    const url = new URL(authorize);
    url.searchParams.set('redirect_uri', redirect);
    fetcher.mockResolvedValueOnce(envelope({ auth_url: url.href, state: 'test' }));
    await expect(access.connect(signal)).rejects.toThrow('授权地址');
    expect(present).not.toHaveBeenCalled();
  });

  it('never replays a lost exchange or persists a candidate without verified ownership', async () => {
    const { access, signal, fetcher } = setup();
    fetcher
      .mockResolvedValueOnce(envelope({ auth_url: authorize, state: 'test' }))
      .mockRejectedValueOnce(new Error('private detail'));
    await expect(access.connect(signal)).rejects.toThrow('未能确认授权结果');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(credentials.size).toBe(0);
    fetcher
      .mockResolvedValueOnce(envelope({ auth_url: authorize, state: 'test' }))
      .mockResolvedValueOnce(envelope({ token: token(), user }))
      .mockResolvedValueOnce(envelope({ authenticated: true, user: { ...user, site: 'idcflare.com' } }));
    await expect(access.connect(signal)).rejects.toThrow('账号不一致');
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(credentials.size).toBe(0);
  });

  it('keeps credentials during service failures and removes only the current owner on expiry', async () => {
    const { access, signal, fetcher } = setup();
    await saveStoreCredential('7', token(), () => true);
    await saveStoreCredential('8', token({ sub: '8' }), () => true);
    fetcher.mockResolvedValueOnce(new Response('', { status: 503 }));
    await expect(access.restore(signal)).rejects.toThrow('暂不可用');
    expect(credentials.size).toBe(2);
    fetcher.mockResolvedValueOnce(new Response('', { status: 401 }));
    expect(await access.restore(signal)).toBe(null);
    expect(await loadStoreCredential('7')).toBeNull();
    expect(await loadStoreCredential('8')).not.toBeNull();
  });

  it('accepts a token-only exchange only with matching verified claims and handles numeric trust strings', async () => {
    const { access, signal, fetcher } = setup();
    fetcher
      .mockResolvedValueOnce(envelope({ auth_url: authorize, state: 'test' }))
      .mockResolvedValueOnce(envelope({ token: token() }))
      .mockResolvedValueOnce(envelope({ authenticated: true, user: { ...user, id: 7 }, trustLevel: '3' }));
    expect((await access.connect(signal))?.trustLevel).toBe(3);
  });

  it('marks a mismatched receipt after a write as uncertain', async () => {
    const { access, signal, fetcher } = setup();
    const session = (await access.connect(signal))!;
    const response = envelope({});
    Object.defineProperty(response, 'url', { value: shop + 'different' });
    fetcher.mockResolvedValueOnce(response);
    await expect(session.fetcher(shop + 'orders', { method: 'POST' })).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
      mayHaveSent: true
    });
  });

  it.each([{ site: 'idcflare.com' }, { sub: '8' }, { exp: 1 }, { nbf: 4000000000 }])(
    'rejects invalid local claims %#',
    async (claims) => {
      const { access, signal, fetcher } = setup();
      await saveStoreCredential('7', token(claims), () => true);
      expect(await access.restore(signal)).toBeNull();
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('rolls back a canceled native save before a second restore can observe it', async () => {
    const { access, signal, controller } = setup();
    const saved = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    await saveStoreCredential('7', 'previous', () => true);
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (key, value) => {
      credentials.set(key, value);
      saved.resolve();
      await resume.promise;
    });
    const connecting = access.connect(signal);
    await saved.promise;
    controller.abort();
    const next = loadStoreCredential('7');
    resume.resolve();
    await expect(connecting).rejects.toBeInstanceOf(RequestCanceledError);
    expect(await next).toBe('previous');
  });

  it.each([null, 'previous'])(
    'repairs failed cancellation rollback before a subsequent restore (case %#)',
    async (prior) => {
      const { access, controller } = setup();
      if (prior) await saveStoreCredential('7', prior, () => true);
      vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (key, value) => {
        credentials.set(key, value);
        controller.abort();
      });
      const restore = prior ? vi.mocked(SecureStore.setItemAsync) : vi.mocked(SecureStore.deleteItemAsync);
      restore.mockRejectedValueOnce(new Error('unavailable')).mockRejectedValueOnce(new Error('still unavailable'));
      await expect(access.connect(controller.signal)).rejects.toBeInstanceOf(RequestCanceledError);
      await expect(loadStoreCredential('8')).resolves.toBeNull();
      await expect(loadStoreCredential('7').then(Boolean)).rejects.toThrow('still unavailable');
      await expect(loadStoreCredential('7')).resolves.toBe(prior);
    }
  );

  it('never overwrites a replacement credential after an uncertain native write', async () => {
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (key, value) => {
      credentials.set(key, value);
      throw new Error('interrupted');
    });
    await expect(saveStoreCredential('7', 'temporary', () => true)).rejects.toThrow('interrupted');
    for (const key of credentials.keys()) credentials.set(key, 'replacement');
    await expect(loadStoreCredential('7')).resolves.toBe('replacement');
  });

  it('retires only the session owned by an aborted visit and leaves its saved credential for verification', async () => {
    const { access, controller } = setup();
    const first = await access.connect(controller.signal);
    const secondVisit = new AbortController();
    const second = await access.restore(secondVisit.signal);
    controller.abort();
    expect(first?.isCurrent()).toBe(false);
    expect(second?.isCurrent()).toBe(true);
    expect(second?.validUntil).toBeGreaterThan(Date.now());
    secondVisit.abort();
    expect(second?.isCurrent()).toBe(false);
    expect(credentials.size).toBe(1);
  });

  it('limits outbound credentials to the shop and checks the owner again after waiting for proxy admission', async () => {
    const { access, signal, owner, fetcher } = setup();
    await saveStoreCredential('7', token(), () => true);
    fetcher.mockResolvedValueOnce(envelope({ authenticated: true, user: { ...user, trust_level: 0 } }));
    const session = (await access.restore(signal))!;
    expect(session.trustLevel).toBe(0);
    for (const raw of [
      shop + '../outside',
      shop + '%2f..',
      shop.replace('api2.', 'login@api2.'),
      shop.replace('api2.', 'api1.'),
      shop.replace('ldcstore.com', 'ldspro.qzz.io'),
      payment
    ]) {
      await expect(session.fetcher(raw)).rejects.toThrow('请求地址');
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockImplementationOnce(async (_url, init) => {
      expect(new Headers(init?.headers).has('Authorization')).toBe(true);
      expect(new Headers(init?.headers).has('Cookie')).toBe(false);
      owner.sessionEpoch++;
      prepareRequestToSend(init);
      return envelope({});
    });
    await expect(session.fetcher(shop + 'products', { headers: { Cookie: 'ignored' } })).rejects.toBeInstanceOf(
      RequestCanceledError
    );
    expect(session.isCurrent()).toBe(false);
  });

  it('rejects a mismatched LDC owner and never hands the payment target to a browser', async () => {
    const { access, signal, present, credit } = setup();
    await access.connect(signal);
    present.mockClear();
    credit.mockResolvedValueOnce({ userId: '8', username: 'alice', availableBalance: '0', pendingBalance: '0' });
    await expect(access.pay(payment, signal)).rejects.toThrow('账号与 LD 士多不一致');
    for (const url of [
      'http://credit.linux.do/',
      'https://credit.linux.do:8080/',
      'https://me@credit.linux.do/',
      'https://credit.linux.do.invalid/'
    ]) {
      await expect(access.pay(url, signal)).rejects.toThrow('收银台地址无效');
    }
    expect(present).not.toHaveBeenCalled();
    await access.pay(payment, signal);
    const document = present.mock.calls[0][0];
    expect(storeNavigation(document, store + '/pay/signal?result=success')).toBe('return');
    expect(storeNavigation(document, store + '/auth/callback')).toBe('block');
    expect(storeNavigation(document, 'https://connect.linux.do/')).toBe('block');
    expect(storeNavigation(document, payment)).toBe('allow');
  });
});
