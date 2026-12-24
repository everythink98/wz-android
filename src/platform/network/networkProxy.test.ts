import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', async () => (await import('../../../tests/helpers/storageMocks')).emptySecureStore());

vi.mock('react-native', () => ({
  NativeModules: {}
}));

import * as SecureStore from 'expo-secure-store';
import { NativeModules } from 'react-native';
import { beginDiagnosticTrace, setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import {
  NETWORK_PROXY_STORAGE_KEY,
  applyNetworkProxy,
  createEmptyNetworkProxyState,
  createNetworkProxyProfile,
  activeNetworkRoute,
  loadNetworkProxyState,
  networkMode,
  networkProxySummary,
  networkProxyAdmission,
  normalizeDohUrl,
  normalizeNetworkProxyState,
  removeNetworkProxyProfile,
  releaseReadNetworkRuntimeGeneration,
  recoverReadNetworkRuntime,
  retainReadNetworkRuntimeGeneration,
  saveNetworkProxyState,
  validateNetworkProxyProfile,
  type NetworkProxyProfile
} from './networkProxy';
import { getReadNetworkRuntimeSnapshot } from './readNetworkRuntime';

const socksProfile: NetworkProxyProfile = {
  id: 'tg',
  name: 'TG',
  protocol: 'socks5',
  host: 'proxy.example.com',
  port: 1080,
  username: 'demo-user',
  password: 'demo-password'
};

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

  it('limits the serialized endpoint and describes unconfirmed DoH failures', () => {
    const path = 'https://dns.example/';
    expect(() => normalizeDohUrl(path + '测'.repeat(60))).toThrow();
    const endpoint = normalizeDohUrl(path + '测'.repeat(50));
    expect(normalizeDohUrl(endpoint)).toBe(endpoint);
    expect(networkProxySummary({ ...createEmptyNetworkProxyState(), dohUrl: endpoint }, 'failed')).toContain('DoH');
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

  it('defaults legacy DoH settings to VPN priority and round-trips the forced option', async () => {
    const state = { ...createEmptyNetworkProxyState(), dohUrl: 'https://resolver.example/dns-query' };
    const forced = { ...state, forceDoh: true };
    expect(activeNetworkRoute(normalizeNetworkProxyState(state), 'vpn')).toBeNull();
    expect(await saveNetworkProxyState(forced)).toEqual(forced);
    vi.mocked(SecureStore.getItemAsync).mockResolvedValue(vi.mocked(SecureStore.setItemAsync).mock.calls[0][1]);
    expect(activeNetworkRoute(await loadNetworkProxyState(), 'vpn')).toEqual({
      protocol: 'doh',
      endpoint: state.dohUrl
    });
    expect(() => normalizeNetworkProxyState({ ...state, forceDoh: 'false' })).toThrow();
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

  it.each([
    [
      { name: '', host: 'https://proxy.example.com/path', port: 70000 },
      { name: '请填写名称', host: '服务器只填 IP 或域名', port: '端口必须是 1-65535' }
    ],
    [{ name: 'Bad IP', host: '999.999.999.999', port: 1080 }, { host: '服务器 IP 格式不正确' }]
  ] as const)('rejects invalid hosts and ports before saving %j', (profile, errors) => {
    expect(validateNetworkProxyProfile({ ...profile, protocol: 'socks5' })).toMatchObject(errors);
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

  it('shows the last confirmed system route together with a failed apply', () => {
    expect(networkProxySummary(createEmptyNetworkProxyState(), 'failed', 'system')).toBe('代理异常 · 上次跟随系统');
    expect(networkProxySummary(createEmptyNetworkProxyState(), '', 'system')).toBe('跟随系统');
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

  it('selects only a matching profile while proxy mode is enabled', () => {
    const state = { enabled: true, activeId: socksProfile.id, profiles: [socksProfile] };
    expect(activeNetworkRoute(state)).toEqual(socksProfile);
    expect(activeNetworkRoute({ ...state, enabled: false })).toBeNull();
    expect(activeNetworkRoute({ ...state, activeId: 'missing' })).toBeNull();
  });

  it('does not leave enabled state without an active profile', () => {
    const state = normalizeNetworkProxyState({
      enabled: true,
      activeId: 'missing',
      profiles: [socksProfile]
    });

    expect(state.enabled).toBe(false);
    expect(state.activeId).toBeNull();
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

  it('rejects a corrupted saved proxy value instead of silently allowing direct traffic', async () => {
    vi.mocked(SecureStore.getItemAsync).mockResolvedValueOnce('{broken-json');

    await expect(loadNetworkProxyState()).rejects.toThrow('代理配置已损坏');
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

  it('blocks enabled proxy mode when the native module is missing', async () => {
    await expect(applyNetworkProxy(socksProfile, undefined)).rejects.toThrow('当前安装包不支持服务器代理。');
    await expect(applyNetworkProxy(null, undefined)).resolves.toEqual({ ok: true });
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
    const before = getReadNetworkRuntimeSnapshot();
    const recover = vi.fn(async (_source: string, expectedGeneration: number) =>
      publishedGeneration(expectedGeneration, 1, 1)
    );
    const acknowledgeReadNetworkRuntimeApply = vi.fn(async () => true);
    const module = { acknowledgeReadNetworkRuntimeApply, recoverForumReadChannel: recover };

    const sources = ['nodeseek', 'nodeseek', 'linuxdo'] as const;
    const pending = sources.map((source) => recoverReadNetworkRuntime(source, before.generation, { module }));
    await expect(Promise.all(pending)).resolves.toEqual(
      Array.from({ length: 3 }, () => expect.objectContaining({ generation: before.generation + 1 }))
    );
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenCalledWith('nodeseek', before.generation, expect.stringMatching(/^trace-/));
    expect(getReadNetworkRuntimeSnapshot()).toEqual({
      generation: before.generation + 1,
      triggerSource: 'nodeseek'
    });
    expect(acknowledgeReadNetworkRuntimeApply).toHaveBeenCalledWith(
      expect.stringMatching(/^trace-/),
      before.generation,
      before.generation + 1
    );
  });

  it('rejects an invalid expected generation before crossing the Native recovery seam', async () => {
    const before = getReadNetworkRuntimeSnapshot();
    const recoverForumReadChannel = vi.fn();
    const module = {
      acknowledgeReadNetworkRuntimeApply: vi.fn(async () => true),
      recoverForumReadChannel
    };

    await expect(recoverReadNetworkRuntime('nodeseek', -1, { module })).rejects.toThrow(
      '读取网络运行时 generation 无效'
    );
    await expect(recoverReadNetworkRuntime('linuxdo', before.generation + 1, { module })).rejects.toThrow(
      '读取网络运行时 generation 无效'
    );

    expect(recoverForumReadChannel).not.toHaveBeenCalled();
    expect(getReadNetworkRuntimeSnapshot()).toEqual(before);
  });

  it('reuses the initiating recovery trace across Native publication and JS state apply', async () => {
    const events = captureDiagnosticEvents();
    const trace = beginDiagnosticTrace('network', 'rotate-read-runtime', {
      source: 'nodeseek',
      reason: 'timeout'
    });
    const before = getReadNetworkRuntimeSnapshot();
    const recover = vi.fn(async (_source: string, expectedGeneration: number, _traceId: string) =>
      publishedGeneration(expectedGeneration, 0, 1)
    );
    const acknowledgeReadNetworkRuntimeApply = vi.fn(async () => {
      expect(events.at(-1)?.phase).toBe('apply');
      return true;
    });

    try {
      await recoverReadNetworkRuntime('nodeseek', before.generation, {
        module: { acknowledgeReadNetworkRuntimeApply, recoverForumReadChannel: recover },
        trace
      });

      expect(recover).toHaveBeenCalledWith('nodeseek', before.generation, trace.traceId);
      expect(new Set(events.map((event) => event.traceId))).toEqual(new Set([trace.traceId]));
      expect(events.map((event) => event.phase)).toEqual(['intent', 'apply']);
      expect(acknowledgeReadNetworkRuntimeApply).toHaveBeenCalledWith(
        trace.traceId,
        before.generation,
        before.generation + 1
      );
    } finally {
      setDiagnosticWriter(null);
    }
  });

  it('keeps the generation retryable when native publication fails', async () => {
    const before = getReadNetworkRuntimeSnapshot();
    const recover = vi
      .fn()
      .mockRejectedValueOnce(new Error('Glide publication failed'))
      .mockImplementationOnce(async (source: string, expectedGeneration: number) => ({
        ...publishedGeneration(expectedGeneration, 0, 0),
        source
      }));
    const module = { acknowledgeReadNetworkRuntimeApply: vi.fn(async () => true), recoverForumReadChannel: recover };

    await expect(recoverReadNetworkRuntime('yaohuo', before.generation, { module })).rejects.toThrow(
      'Glide publication failed'
    );
    expect(getReadNetworkRuntimeSnapshot()).toEqual(before);
    await expect(recoverReadNetworkRuntime('yaohuo', before.generation, { module })).resolves.toEqual(
      expect.objectContaining({ generation: before.generation + 1 })
    );
    expect(recover).toHaveBeenNthCalledWith(1, 'yaohuo', before.generation, expect.stringMatching(/^trace-/));
    expect(recover).toHaveBeenNthCalledWith(2, 'yaohuo', before.generation, expect.stringMatching(/^trace-/));
  });

  it('keeps a published recovery successful when only the diagnostic apply ack fails', async () => {
    const before = getReadNetworkRuntimeSnapshot();
    const result = publishedGeneration(before.generation, 0, 0);
    const module = {
      acknowledgeReadNetworkRuntimeApply: vi.fn(async () => {
        throw new Error('diagnostic bridge unavailable');
      }),
      recoverForumReadChannel: vi.fn(async () => result)
    };

    await expect(recoverReadNetworkRuntime('linuxdo', before.generation, { module })).resolves.toEqual(result);
    expect(getReadNetworkRuntimeSnapshot()).toEqual({
      generation: result.generation,
      triggerSource: 'linuxdo'
    });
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

  it('rejects a native success claim that did not publish a newer generation', async () => {
    const before = getReadNetworkRuntimeSnapshot();
    const events = captureDiagnosticEvents();
    const module = {
      acknowledgeReadNetworkRuntimeApply: vi.fn(async () => true),
      recoverForumReadChannel: vi.fn(async () => ({
        ...publishedGeneration(before.generation, 0, 0),
        rotated: false,
        generation: before.generation
      }))
    };

    try {
      await expect(recoverReadNetworkRuntime('v2ex', before.generation, { module })).rejects.toThrow(
        '读取网络运行时自愈失败'
      );
      expect(getReadNetworkRuntimeSnapshot()).toEqual(before);
      expect(events.map((event) => event.phase)).toEqual(['intent', 'finish']);
      expect(events.at(-1)).toEqual(expect.objectContaining({ outcome: 'failure', reason: 'invalid_response' }));
    } finally {
      setDiagnosticWriter(null);
    }
  });
});
