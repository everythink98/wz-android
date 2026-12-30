import { beforeEach, describe, expect, it, vi } from 'vitest';

const secureStoreMock = vi.hoisted(() => ({
  deleteItemAsync: vi.fn(async () => undefined)
}));

vi.mock('react-native', () => ({ NativeModules: {} }));
vi.mock('expo-secure-store', () => ({
  deleteItemAsync: secureStoreMock.deleteItemAsync,
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined)
}));

import {
  clearManagedLoginCookies,
  observeManagedLogin,
  readManagedCookieHeader,
  setLinuxDoCookieResponseBarrier,
  type ManagedCookieNativeModule
} from './managedCookies';

describe('managed WebView Cookie boundary', () => {
  beforeEach(() => {
    secureStoreMock.deleteItemAsync.mockReset().mockResolvedValue(undefined);
  });
  it('requires native acknowledgement of the account barrier', async () => {
    await expect(setLinuxDoCookieResponseBarrier(true, 'surface-open', 7, {})).rejects.toThrow();
    const native = {
      setLinuxDoCookieResponseBarrier: vi.fn(async () => {
        throw new Error('pending');
      })
    };
    await expect(setLinuxDoCookieResponseBarrier(true, 'surface-open', 7, native)).rejects.toThrow('pending');
    expect(native.setLinuxDoCookieResponseBarrier).toHaveBeenCalledWith(
      true,
      'surface-open',
      expect.objectContaining({ surfaceGeneration: 7, traceId: expect.stringMatching(/^trace-/) })
    );
  });
  it('preserves the difference between an empty exact-url result and an unsupported bridge', async () => {
    const exactUrl = 'https://linux.do/session/current.json';
    const supported: ManagedCookieNativeModule = {
      readManagedCookieHeader: vi.fn(async () => ({ status: 'ok', header: '' }))
    };

    await expect(readManagedCookieHeader(exactUrl, supported)).resolves.toEqual({
      status: 'ok',
      header: ''
    });
    expect(supported.readManagedCookieHeader).toHaveBeenCalledWith(exactUrl);
    await expect(readManagedCookieHeader(exactUrl, {})).resolves.toEqual({
      status: 'unsupported'
    });
  });

  it('reports native read failures as unknown instead of anonymous', async () => {
    const module: ManagedCookieNativeModule = {
      readManagedCookieHeader: vi.fn(async () => {
        throw new Error('CookieManager unavailable');
      })
    };

    await expect(readManagedCookieHeader('https://www.nodeseek.com/', module)).resolves.toEqual({
      status: 'error',
      message: 'CookieManager unavailable'
    });
  });

  it('keeps Yaohuo guests out of parallel account reads and detects a changed second login field', async () => {
    const account = 'https://www.yaohuo.me/wapindex.aspx?sid=-2';
    let header = 'sidyaohuo=-2; sidwww=-2; GUID=visitor';
    const observe = async () => {
      const session = observeManagedLogin(async () => ({ status: 'ok', header }), 'yaohuo');
      await session.read(account);
      return session.ready;
    };
    expect(await observe()).toBeUndefined();
    header = 'sidwww=active';
    const secondary = await observe();
    expect(await secondary?.()).toBe(true);
    header = 'sidyaohuo=-2; SIDYAOHUO=one; sidyaohuo=one';
    const repeated = await observe();
    header = 'sidyaohuo=one';
    expect(await repeated?.()).toBe(true);
    header = 'sidyaohuo=one; sidwww=two';
    const matches = await observe();
    header = 'SIDWWW=two; SIDYAOHUO=one; GUID=renewed';
    expect(await matches?.()).toBe(true);
    header = 'sidyaohuo=one; sidwww=renewed';
    expect(await matches?.()).toBe(false);
    header = 'sidyaohuo=one; SIDYAOHUO=other';
    expect(await observe()).toBeUndefined();
  });

  it('checks the actual feed URL against the original account observation and rejects unrelated origins', async () => {
    const account = 'https://linux.do/session/current.json';
    const feed = 'https://linux.do/latest.json';
    const read = vi.fn(async (url: string) => ({
      status: 'ok' as const,
      header: url === feed ? '_t=other' : '_t=first'
    }));
    const session = observeManagedLogin(read, 'linuxdo');
    await session.read(account);
    const matches = await session.ready;
    expect(await matches?.()).toBe(true);
    expect(await matches?.(feed)).toBe(false);
    expect(read).toHaveBeenLastCalledWith(feed);
    read.mockResolvedValue({ status: 'ok', header: '_t=first; _forum_session=renewed' });
    expect(await matches?.(feed)).toBe(true);
    read.mockResolvedValue({ status: 'ok', header: '_t=first; _t=other' });
    expect(await matches?.(feed)).toBe(false);
    read.mockClear();
    expect(await matches?.('https://example.org/latest.json')).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('requires the whole NodeSeek login to match and fails closed if the exact path cannot be checked', async () => {
    const account = 'https://www.nodeseek.com/';
    const read = vi.fn(async () => ({ status: 'ok' as const, header: 'session=one; connect.sid=two==; sid=three' }));
    const session = observeManagedLogin(read, 'nodeseek');
    await session.read(account);
    const matches = await session.ready;
    read.mockResolvedValue({ status: 'ok', header: 'sid=three; session=one; connect.sid=two==' });
    expect(await matches?.()).toBe(true);
    read.mockResolvedValue({ status: 'ok', header: 'session=one; connect.sid=two; sid=three' });
    expect(await matches?.()).toBe(false);
    read.mockRejectedValue(new Error('bridge unavailable'));
    expect(await matches?.()).toBe(false);
  });

  it('only exposes an explicit source-scoped login-cookie clear command', async () => {
    const module: ManagedCookieNativeModule = {
      clearManagedLoginCookies: vi.fn(async () => true)
    };

    await expect(clearManagedLoginCookies('yaohuo', module)).resolves.toBe(true);
    expect(module.clearManagedLoginCookies).toHaveBeenCalledWith('yaohuo', {});
    expect(secureStoreMock.deleteItemAsync).not.toHaveBeenCalled();
  });

  it('clears the isolated Connect level snapshot only after an explicit linux.do cookie clear succeeds (P3-LD-6)', async () => {
    const module: ManagedCookieNativeModule = {
      clearManagedLoginCookies: vi.fn(async () => true)
    };

    await expect(clearManagedLoginCookies('linuxdo', module)).resolves.toBe(true);
    expect(secureStoreMock.deleteItemAsync).toHaveBeenCalledExactlyOnceWith('linuxdo-level-connect-session');

    secureStoreMock.deleteItemAsync.mockClear();
    const failed: ManagedCookieNativeModule = {
      clearManagedLoginCookies: vi.fn(async () => false)
    };
    await expect(clearManagedLoginCookies('linuxdo', failed)).rejects.toThrow('登录 Cookie 删除未确认');
    expect(secureStoreMock.deleteItemAsync).not.toHaveBeenCalled();
  });
});
