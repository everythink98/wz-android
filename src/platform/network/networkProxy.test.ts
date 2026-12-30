import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', async () => (await import('../../../tests/helpers/storageMocks')).emptySecureStore());

vi.mock('react-native', () => ({
  NativeModules: {}
}));

import * as SecureStore from 'expo-secure-store';
import { NativeModules } from 'react-native';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import {
  NETWORK_PROXY_STORAGE_KEY,
  applyNetworkProxy,
  createEmptyNetworkProxyState,
  createNetworkProxyProfile,
  activeNetworkRoute,
  measureDohServices,
  dohMeasurementError,
  loadNetworkProxyState,
  networkMode,
  networkProxySummary,
  networkProxyAdmission,
  openLinuxDoPage,
  removeNetworkProxyProfile,
  releaseReadNetworkRuntimeGeneration,
  recoverReadNetworkRuntime,
  retainReadNetworkRuntimeGeneration,
  saveNetworkProxyState,
  validateNetworkProxyProfile,
  type NetworkProxyProfile
} from './networkProxy';
import { currentReadNetworkRuntimeGeneration } from './readNetworkRuntime';
import { editDohService, customDohServices } from './dohSettings';

const socksProfile: NetworkProxyProfile = {
  id: 'tg',
  name: 'TG',
  protocol: 'socks5',
  host: 'proxy.example.com',
  port: 1080,
  username: 'demo-user',
  password: 'demo-password'
};

it('releases a visible verification page through its original native owner without diagnostic callbacks', () => {
  const open = vi.fn();
  const close = vi.fn();
  NativeModules.NetworkProxyModule = { openLinuxDoPage: open, closeLinuxDoPage: close };
  try {
    const release = openLinuxDoPage('a', 'cdk-page');
    expect(open).toHaveBeenCalledWith('a', 'cdk-page');
    expect(close).not.toHaveBeenCalled();
    NativeModules.NetworkProxyModule = {};
    release?.();
    expect(close).toHaveBeenCalledWith('a');
  } finally {
    delete NativeModules.NetworkProxyModule;
  }
});

function publishedGeneration(previousGeneration: number, canceledQueued: number, canceledRunning: number) {
  return {
    ok: true,
    rotated: true,
    previousGeneration,
    generation: previousGeneration + 1,
    canceledQueued,
    canceledRunning
  };
}

describe('network proxy settings', () => {
  beforeEach(() => {
    vi.mocked(SecureStore.getItemAsync).mockReset();
    vi.mocked(SecureStore.setItemAsync).mockReset();
  });

  it('measures eligible endpoints once using real preset and custom seeds and only the two bridge fields', async () => {
    const endpoint = 'https://doh.pub/dns-query';
    const service = { name: '自定义', url: 'https://resolver.example/private-path', seeds: ['8.8.8.8'] };
    const settings = {
      dohUrl: service.url,
      echUrl: endpoint,
      dohServices: [service, service],
      presetSeeds: { [endpoint]: ['1.1.1.1'] },
      profiles: [socksProfile]
    };
    const measure = vi.fn(async (_id: string, rows: { endpoint: string; seeds?: string[] }[]) => {
      expect(new Set(rows.map((row) => row.endpoint)).size).toBe(rows.length);
      expect(rows.every((row) => Object.keys(row).every((key) => key === 'endpoint' || key === 'seeds'))).toBe(true);
      expect(rows).not.toContainEqual(expect.objectContaining({ endpoint: 'https://dns.pub/dns-query' }));
      expect(rows).not.toContainEqual(
        expect.objectContaining({ endpoint: 'https://private.canadianshield.cira.ca/dns-query' })
      );
      expect(rows).toContainEqual({ endpoint, seeds: ['1.1.1.1'] });
      expect(rows).toContainEqual({ endpoint: service.url, seeds: ['8.8.8.8'] });
      return {
        address: { index: rows.findIndex((row) => row.endpoint === service.url), successes: 3, ms: 70 },
        ech: { index: rows.findIndex((row) => row.endpoint === endpoint), successes: 2, ms: 22 },
        connectedSites: 4,
        rounds: 3
      };
    });
    const cancel = vi.fn();
    const result = await measureDohServices(settings, new AbortController().signal, {
      measureDohServices: measure,
      cancelDohMeasurement: cancel
    });
    expect(result).toStrictEqual({
      dohUrl: service.url,
      echUrl: endpoint,
      connectedSites: 4,
      rounds: 3,
      address: { successes: 3, ms: 70 },
      ech: { successes: 2, ms: 22 }
    });
    expect(measure).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it('pins both verified roles even for one provider and rejects invalid native measurements', async () => {
    const sample = { index: 0, successes: 3, ms: 12 };
    const ask = (address: typeof sample, rounds = 3, connectedSites = 4) =>
      measureDohServices({}, new AbortController().signal, {
        cancelDohMeasurement: vi.fn(),
        measureDohServices: async () => ({ address, ech: sample, rounds, connectedSites })
      });
    const pair = await ask(sample);
    expect(pair.echUrl).toBe(pair.dohUrl);
    const ok = { code: 200, ms: 75 };
    for (const badSite of [
      { code: 429, ms: 1 },
      { code: 502, ms: 8 },
      { code: 200, ms: -1 }
    ]) {
      await expect(
        measureDohServices({}, new AbortController().signal, {
          cancelDohMeasurement: vi.fn(),
          measureDohServices: async () => ({
            address: sample,
            ech: sample,
            rounds: 3,
            connectedSites: 4,
            sites: { nodeseek: ok, linuxdo: ok, v2ex: badSite, yaohuo: ok }
          })
        })
      ).rejects.toThrow();
    }
    for (const bad of [
      { index: -1 },
      { index: 1000 },
      { index: 0.1 },
      { successes: 0 },
      { successes: 1 },
      { successes: 4 },
      { ms: -1 },
      { ms: NaN }
    ]) {
      await expect(ask({ ...sample, ...bad })).rejects.toThrow();
    }
    await expect(ask(sample, 0)).rejects.toThrow();
    for (const count of [0, 1, 2, 2.5, 3, 5, NaN]) {
      await expect(ask(sample, 3, count)).rejects.toThrow();
    }
    expect(dohMeasurementError({ code: 'E_DOH_NO_PAIR' })).toContain('站点连接');
    for (const code of ['E_DOH_NETWORK', 'E_DOH_NO_PAIR', 'E_DOH_CANCELLED', 'E_DOH_TEST', undefined]) {
      expect(dohMeasurementError({ code, message: 'https://private.example/path' })).not.toContain('private');
    }
  });

  it('cancels exactly the matching native DoH measurement and ignores a late reply', async () => {
    const controller = new AbortController();
    const answer = {
      address: { index: 0, successes: 2, ms: 12 },
      ech: { index: 0, successes: 3, ms: 32 },
      connectedSites: 4,
      rounds: 3
    };
    const pending = Promise.withResolvers<typeof answer>();
    const measure = vi.fn((_id: string) => pending.promise);
    const cancel = vi.fn();
    const module = { measureDohServices: measure, cancelDohMeasurement: cancel };
    const operation = measureDohServices({}, controller.signal, module);
    await Promise.resolve();
    controller.abort();
    pending.resolve(answer);
    await expect(operation).rejects.toThrow();
    expect(cancel).toHaveBeenCalledWith(measure.mock.calls[0][0]);
    expect(cancel).toHaveBeenCalledOnce();
    await expect(measureDohServices({}, controller.signal, module)).rejects.toThrow();
    expect(measure).toHaveBeenCalledOnce();
  });
  it('restores encrypted DNS separately from a saved, inactive proxy and rejects ambiguous routes', async () => {
    const dohUrl = 'https://resolver.example/dns-query';
    const state = { enabled: false, activeId: socksProfile.id, profiles: [socksProfile], dohUrl };
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify(state));
    const restored = await loadNetworkProxyState();
    expect(networkMode(restored)).toBe('doh');
    expect(networkProxyAdmission(restored, 'applied').reason).toBeNull();
    expect(networkProxyAdmission(restored, 'disabled').reason).toBe('not_ready');
    expect(networkMode(removeNetworkProxyProfile(restored, socksProfile.id))).toBe('doh');
    for (const invalid of [
      { ...state, enabled: true },
      { ...state, dohUrl: 'http://resolver.example/' },
      { ...state, dohUrl: 'https://user@resolver.example/' },
      { ...state, dohUrl: 'https://resolver.example/path?dns=x' },
      { ...state, dohUrl: '' }
    ]) {
      vi.mocked(SecureStore.getItemAsync).mockResolvedValue(JSON.stringify(invalid));
      await expect(loadNetworkProxyState()).rejects.toThrow(/损坏/);
    }
  });

  it('reads older private HTTPS endpoints without rewriting them and validates new public endpoints', async () => {
    const dohUrl = 'https://192.168.1.10/old-path';
    const older = { ...createEmptyNetworkProxyState(), dohUrl };
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(JSON.stringify(older));
    const restored = await loadNetworkProxyState();
    expect(restored).toEqual(older);
    expect(activeNetworkRoute(restored)).toEqual({ protocol: 'doh', endpoint: dohUrl });
    expect(customDohServices(restored)).toEqual([{ name: '192.168.1.10', url: dohUrl }]);
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(() => editDohService('', dohUrl, '', [])).toThrow(/公网/);
    expect(() => editDohService('', 'https://[::1]/', '', [])).toThrow(/公网/);
    expect(() => editDohService('', 'https://test.localhost/', '', [])).toThrow(/公网/);
    expect(() => editDohService('', 'https://dns.example/' + 'a'.repeat(493), '', [])).toThrow(/HTTPS/);
    expect(() => editDohService('https://dns.example/a', 'https://dns.example/', '', [])).toThrow(/名称/);
    expect(() =>
      editDohService('', 'https://dns.example/', '1.1.1.1', [{ name: '已有', url: 'https://dns.example/' }])
    ).toThrow(/已有服务/);
    expect(() => editDohService('', 'https://1.1.1.1/dns-query', '1.1.1.1', [])).toThrow(/域名/);
  });

  it('assigns seed overrides by preset URL and removes them when cleared without affecting the other service', async () => {
    const dohUrl = 'https://doh.pub/dns-query';
    const echUrl = 'https://dns.alidns.com/dns-query';
    const state = {
      ...createEmptyNetworkProxyState(),
      dohUrl,
      echUrl,
      presetSeeds: { [dohUrl]: ['1.1.1.1'], [echUrl]: ['8.8.8.8'] }
    };
    await saveNetworkProxyState(state);
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(vi.mocked(SecureStore.setItemAsync).mock.calls[0][1]);
    const restored = await loadNetworkProxyState();
    expect(activeNetworkRoute(restored)).toStrictEqual({
      protocol: 'doh',
      endpoint: dohUrl,
      seeds: ['1.1.1.1'],
      echEndpoint: echUrl,
      echSeeds: ['8.8.8.8']
    });
    const cleared = await saveNetworkProxyState({ ...restored, presetSeeds: { [dohUrl]: [], [echUrl]: ['8.8.8.8'] } });
    expect(activeNetworkRoute(cleared)).toStrictEqual({
      protocol: 'doh',
      endpoint: dohUrl,
      echEndpoint: echUrl,
      echSeeds: ['8.8.8.8']
    });
    expect(activeNetworkRoute({ ...cleared, dohUrl: echUrl, echUrl: undefined })).toStrictEqual({
      protocol: 'doh',
      endpoint: echUrl,
      seeds: ['8.8.8.8']
    });
  });

  it('rejects damaged saved resolvers and bootstrap addresses without applying an alternate route', async () => {
    const entry = { name: '主服务', url: 'https://main.example/' };
    const state = { ...createEmptyNetworkProxyState(), dohUrl: entry.url };
    const invalidSeeds = [
      ['127.0.0.1'],
      ['0.0.0.0'],
      ['198.51.100.1'],
      ['10.0.0.1'],
      ['192.0.2.1'],
      ['100.64.0.1'],
      ['010.0.0.1'],
      ['255.255.255.255'],
      ['::1'],
      ['2001:db8::1'],
      ['fc00::1'],
      ['::ffff:127.0.0.1'],
      ['fe80::2'],
      ['dns.example'],
      ['1.1.1.1:443'],
      Array.from({ length: 9 }, (_, i) => '1.1.1.' + (i + 1))
    ];
    for (const bad of [
      { echUrl: 'http://dns.example/' },
      { echUrl: 'https://dns.example/?x=1' },
      { dohServices: true },
      { presetSeeds: [] },
      { presetSeeds: { 'https://doh.pub/dns-query': ['192.168.1.1'] } },
      { presetSeeds: { 'https://unknown.example/': ['8.8.8.8'] } },
      { dohServices: [entry, entry] },
      { dohServices: [{ ...entry, seeds: '1.1.1.1' }] },
      ...invalidSeeds.map((seeds) => ({ dohServices: [{ ...entry, seeds }] }))
    ]) {
      vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(JSON.stringify({ ...state, ...bad }));
      await expect(loadNetworkProxyState()).rejects.toThrow(/损坏/);
    }
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it('validates HTTP and SOCKS5 proxy profiles with optional credentials', () => {
    expect(
      validateNetworkProxyProfile({
        id: 'http',
        name: 'HTTP',
        protocol: 'http',
        host: 'proxy.example.com',
        port: 8080
      })
    ).toEqual({});
    expect(validateNetworkProxyProfile(socksProfile)).toEqual({});
    expect(
      createNetworkProxyProfile({
        name: 'No Password',
        protocol: 'socks5',
        host: 'proxy.example.com',
        port: 1080,
        username: '',
        password: ''
      })
    ).toHaveProperty('password', undefined);
  });

  it('validates a host without its port and counts SOCKS5 authentication in UTF-8 bytes', () => {
    for (const host of ['proxy.example:1080', '[::1]:1080', 'bad host', 'bad..host', 'host?query', '1234::invalid']) {
      expect(validateNetworkProxyProfile({ ...socksProfile, host })).toHaveProperty('host');
    }
    for (const host of ['proxy.example', 'localhost', '127.0.0.1', '2001:db8::1', '[::1]', '例子.测试']) {
      expect(validateNetworkProxyProfile({ ...socksProfile, host })).toEqual({});
    }
    const atLimit = '字'.repeat(85);
    for (const field of ['username', 'password'] as const) {
      expect(validateNetworkProxyProfile({ ...socksProfile, [field]: atLimit })).toEqual({});
      expect(validateNetworkProxyProfile({ ...socksProfile, [field]: atLimit + 'a' })[field]).toContain('255 字节');
      expect(validateNetworkProxyProfile({ ...socksProfile, protocol: 'http', [field]: atLimit + 'a' })).toEqual({});
    }
  });

  it('turns proxy off when deleting the active profile', () => {
    const state = {
      enabled: true,
      activeId: socksProfile.id,
      profiles: [socksProfile]
    };

    const next = removeNetworkProxyProfile(state, socksProfile.id);

    expect(networkProxySummary(state)).toBe('SOCKS5 · proxy.example.com:1080');
    expect(next.enabled).toBe(false);
    expect(next.activeId).toBeNull();
    expect(next.profiles).toEqual([]);
    expect(networkProxySummary(next)).toBe('未启用');
  });

  it.each(['demo-password', ' ', '  demo-password  '])(
    'preserves password %j through SecureStore and Native apply',
    async (password) => {
      const profile = createNetworkProxyProfile({ ...socksProfile, password });
      const state = {
        enabled: true,
        activeId: profile.id,
        profiles: [profile]
      };
      await saveNetworkProxyState(state);
      expect(SecureStore.setItemAsync).toHaveBeenCalledWith(NETWORK_PROXY_STORAGE_KEY, JSON.stringify(state));
      vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(JSON.stringify(state));
      const restored = (await loadNetworkProxyState()).profiles[0];
      expect(restored).toEqual(profile);
      const applyProxy = vi.fn().mockResolvedValue({ ok: true });
      const module = { applyProxy };

      await applyNetworkProxy(restored, module);
      expect(applyProxy).toHaveBeenCalledWith(expect.objectContaining({ password }));
    }
  );

  it('sends an internationalized proxy hostname in its DNS form while preserving the saved address', async () => {
    const profile = createNetworkProxyProfile({ ...socksProfile, host: '例子.test.' });
    const applyProxy = vi.fn().mockResolvedValue({ ok: true });
    expect(validateNetworkProxyProfile(profile)).toEqual({});
    await applyNetworkProxy(profile, { applyProxy });
    expect(applyProxy).toHaveBeenCalledWith({ ...profile, host: 'xn--fsqu00a.test.' });
    expect(profile.host).toBe('例子.test.');
  });

  it.each(['proxy.example:1080', '2001:'])('preserves the older inactive host %s for correction', async (host) => {
    const older = { ...socksProfile, id: 'older', host };
    const saved = { enabled: true, activeId: socksProfile.id, profiles: [socksProfile, older] };
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(JSON.stringify(saved));
    await expect(loadNetworkProxyState()).resolves.toEqual(saved);
    expect(validateNetworkProxyProfile(older).host).toBeDefined();
    expect(validateNetworkProxyProfile({ ...older, host: '[2001:db8::1]' })).toEqual({});
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it.each([
    '',
    'null',
    '[]',
    '{}',
    JSON.stringify({ enabled: 'true', activeId: null, profiles: [] }),
    JSON.stringify({ enabled: true, activeId: 'missing', profiles: [] }),
    JSON.stringify({ enabled: true, activeId: 'tg', profiles: [{ ...socksProfile, protocol: 'broken' }] }),
    JSON.stringify({ enabled: true, activeId: 'tg', profiles: [{ ...socksProfile, port: '1080' }] }),
    JSON.stringify({ enabled: true, activeId: 'tg', profiles: [socksProfile, socksProfile] })
  ])('rejects malformed persisted configuration %s without overwriting it', async (raw) => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(raw);
    await expect(loadNetworkProxyState()).rejects.toThrow('代理配置已损坏');
    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it('distinguishes a first launch and explicit disable from corrupt configuration', async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(null);
    await expect(loadNetworkProxyState()).resolves.toEqual({ enabled: false, activeId: null, profiles: [] });
    for (const enabled of [true, false]) {
      const saved = { enabled, activeId: socksProfile.id, profiles: [socksProfile] };
      vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce(JSON.stringify(saved));
      await expect(loadNetworkProxyState()).resolves.toEqual(saved);
    }
  });

  it('admits WebViews and requests only after native confirmation of the requested mode', () => {
    const system = createEmptyNetworkProxyState();
    const proxy = { enabled: true, activeId: socksProfile.id, profiles: [socksProfile] };
    for (const state of [system, proxy]) {
      expect(networkProxyAdmission(state, 'loading').message).not.toBe('');
      expect(networkProxyAdmission(state, 'applying').message).not.toBe('');
      expect(networkProxyAdmission(state, 'failed', '切换失败')).toEqual({
        reason: 'network_error',
        message: '切换失败'
      });
    }
    expect(networkProxyAdmission(system, 'disabled').message).toBe('');
    expect(networkProxyAdmission(proxy, 'applied').message).toBe('');
    expect(networkProxyAdmission(system, 'applied').reason).toBe('not_ready');
    expect(networkProxyAdmission(proxy, 'disabled').reason).toBe('not_ready');
    expect(networkProxyAdmission({ ...proxy, activeId: null }, 'applied').reason).toBe('missing_credential');
  });

  it('applies a proxy with the registered React Native module', async () => {
    const applyProxy = vi.fn().mockResolvedValue({ ok: true, port: 8123 });
    NativeModules.NetworkProxyModule = { applyProxy };
    try {
      await expect(applyNetworkProxy(socksProfile)).resolves.toEqual({ ok: true, port: 8123 });
      expect(applyProxy).toHaveBeenCalledWith(socksProfile);
    } finally {
      delete NativeModules.NetworkProxyModule;
    }
  });

  it('keeps read-channel recovery single-flight across sources for one generation', async () => {
    const before = currentReadNetworkRuntimeGeneration();
    const recover = vi.fn(async (_source: string, expectedGeneration: number) =>
      publishedGeneration(expectedGeneration, 1, 1)
    );
    const acknowledgeReadNetworkRuntimeApply = vi.fn(async () => true);
    const module = { acknowledgeReadNetworkRuntimeApply, recoverForumReadChannel: recover };

    const sources = ['nodeseek', 'nodeseek', 'linuxdo'] as const;
    const pending = sources.map((source) => recoverReadNetworkRuntime(source, before, { module }));
    await expect(Promise.all(pending)).resolves.toEqual(
      Array.from({ length: 3 }, () => expect.objectContaining({ generation: before + 1 }))
    );
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenCalledWith('nodeseek', before, expect.stringMatching(/^trace-/));
    expect(currentReadNetworkRuntimeGeneration('nodeseek')).toBe(before + 1);
    expect(acknowledgeReadNetworkRuntimeApply).toHaveBeenCalledWith(
      expect.stringMatching(/^trace-/),
      before,
      before + 1
    );
  });

  it('rejects an invalid expected generation before crossing the Native recovery seam', async () => {
    const before = currentReadNetworkRuntimeGeneration();
    const recoverForumReadChannel = vi.fn();
    const module = {
      acknowledgeReadNetworkRuntimeApply: vi.fn(async () => true),
      recoverForumReadChannel
    };

    await expect(recoverReadNetworkRuntime('nodeseek', -1, { module })).rejects.toThrow(
      '读取网络运行时 generation 无效'
    );
    await expect(recoverReadNetworkRuntime('linuxdo', before + 1, { module })).rejects.toThrow(
      '读取网络运行时 generation 无效'
    );

    expect(recoverForumReadChannel).not.toHaveBeenCalled();
    expect(currentReadNetworkRuntimeGeneration()).toBe(before);
  });

  it('keeps the generation retryable when native publication fails', async () => {
    const before = currentReadNetworkRuntimeGeneration();
    const recover = vi
      .fn()
      .mockRejectedValueOnce(new Error('Glide publication failed'))
      .mockImplementationOnce(async (source: string, expectedGeneration: number) => ({
        ...publishedGeneration(expectedGeneration, 0, 0),
        source
      }));
    const module = { acknowledgeReadNetworkRuntimeApply: vi.fn(async () => true), recoverForumReadChannel: recover };

    await expect(recoverReadNetworkRuntime('yaohuo', before, { module })).rejects.toThrow('Glide publication failed');
    expect(currentReadNetworkRuntimeGeneration()).toBe(before);
    await expect(recoverReadNetworkRuntime('yaohuo', before, { module })).resolves.toEqual(
      expect.objectContaining({ generation: before + 1 })
    );
    expect(recover).toHaveBeenNthCalledWith(1, 'yaohuo', before, expect.stringMatching(/^trace-/));
    expect(recover).toHaveBeenNthCalledWith(2, 'yaohuo', before, expect.stringMatching(/^trace-/));
  });

  it('keeps a published recovery successful when only the diagnostic apply ack fails', async () => {
    const before = currentReadNetworkRuntimeGeneration();
    const result = publishedGeneration(before, 0, 0);
    const module = {
      acknowledgeReadNetworkRuntimeApply: vi.fn(async () => {
        throw new Error('diagnostic bridge unavailable');
      }),
      recoverForumReadChannel: vi.fn(async () => result)
    };

    await expect(recoverReadNetworkRuntime('linuxdo', before, { module })).resolves.toEqual(result);
    expect(currentReadNetworkRuntimeGeneration('linuxdo')).toBe(result.generation);
  });

  it('retains and releases a generation for a healthy long-lived media owner', async () => {
    const retain = vi.fn(async (generation: number) => ({ generation, retained: true }));
    const release = vi.fn(async () => true);
    const module = {
      retainReadNetworkGeneration: retain,
      releaseReadNetworkGeneration: release
    };

    await expect(retainReadNetworkRuntimeGeneration(7, module)).resolves.toEqual({ generation: 7, retained: true });
    await expect(releaseReadNetworkRuntimeGeneration(7, module)).resolves.toBe(true);
    expect(retain).toHaveBeenCalledWith(7);
    expect(release).toHaveBeenCalledWith(7);
    await expect(retainReadNetworkRuntimeGeneration(-1, module)).resolves.toBeNull();
    await expect(releaseReadNetworkRuntimeGeneration(Number.NaN, module)).resolves.toBe(false);

    retain.mockResolvedValueOnce({ generation: 8, retained: false });
    await expect(retainReadNetworkRuntimeGeneration(7, module)).resolves.toEqual({ generation: 8, retained: false });
  });

  it('synchronizes a newer generation already published by another request without acknowledging it again', async () => {
    const before = currentReadNetworkRuntimeGeneration();
    const result = { ...publishedGeneration(before, 0, 0), rotated: false };
    const module = {
      acknowledgeReadNetworkRuntimeApply: vi.fn(async () => true),
      recoverForumReadChannel: vi.fn(async () => result)
    };
    const events = captureDiagnosticEvents();
    try {
      await expect(recoverReadNetworkRuntime('v2ex', before, { module })).resolves.toEqual(result);
      expect(currentReadNetworkRuntimeGeneration('v2ex')).toBe(result.generation);
      expect(module.acknowledgeReadNetworkRuntimeApply).not.toHaveBeenCalled();
      expect(events).toMatchObject([
        { phase: 'intent' },
        { phase: 'apply', state: 'synchronized', generation: result.generation },
        { phase: 'finish', outcome: 'noop', generation: result.generation }
      ]);
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it.each([true, false])('rejects an unchanged native generation (rotated=%s)', async (rotated) => {
    const before = currentReadNetworkRuntimeGeneration();
    const events = captureDiagnosticEvents();
    const module = {
      acknowledgeReadNetworkRuntimeApply: vi.fn(async () => true),
      recoverForumReadChannel: vi.fn(async () => ({
        ...publishedGeneration(before, 0, 0),
        rotated,
        generation: before
      }))
    };

    try {
      await expect(recoverReadNetworkRuntime('v2ex', before, { module })).rejects.toThrow('读取网络运行时自愈失败');
      expect(currentReadNetworkRuntimeGeneration()).toBe(before);
      expect(module.acknowledgeReadNetworkRuntimeApply).not.toHaveBeenCalled();
      expect(events.map((event) => event.phase)).toEqual(['intent', 'finish']);
      expect(events.at(-1)).toEqual(expect.objectContaining({ outcome: 'failure', reason: 'invalid_response' }));
    } finally {
      setDiagnosticWriter(null);
    }
  });
});
