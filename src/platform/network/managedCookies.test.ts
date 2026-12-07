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
