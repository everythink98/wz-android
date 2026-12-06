import { describe, expect, it } from 'vitest';
import {
  buildProxyApplyFingerprint,
  buildProxyScopeFingerprint,
  getNetworkProxyScopeKey,
  type NetworkProxyScopeProfile,
  type NetworkProxyScopeState
} from './proxyScope';

const baseProfile: NetworkProxyScopeProfile & { id: string } = {
  id: 'proxy-1',
  protocol: 'socks5',
  host: 'proxy.internal.example',
  port: 1080,
  username: 'alice-secret-user',
  password: 's3cr3t-p@ssword-中文!'
};

describe('proxyScope opaque fingerprints', () => {
  it('returns system when disabled or missing active profile', () => {
    expect(buildProxyScopeFingerprint(null)).toBe('system');
    expect(buildProxyScopeFingerprint(baseProfile, 'system')).toBe('system');
    expect(getNetworkProxyScopeKey({ enabled: false, activeId: baseProfile.id, profiles: [baseProfile] })).toBe(
      'system'
    );
    expect(getNetworkProxyScopeKey({ enabled: true, activeId: 'missing', profiles: [baseProfile] })).toBe('system');
  });

  it('never leaks username, password, host, or port in the returned scope key', () => {
    const scopeKey = getNetworkProxyScopeKey({ enabled: true, activeId: baseProfile.id, profiles: [baseProfile] });
    const applyKey = buildProxyApplyFingerprint(baseProfile);

    expect(scopeKey).toMatch(/^proxy:[0-9a-f]{32}$/);
    expect(applyKey).toMatch(/^apply:[0-9a-f]{32}$/);
    for (const secret of [baseProfile.username!, baseProfile.password!, baseProfile.host, String(baseProfile.port)]) {
      expect(scopeKey).not.toContain(secret);
      expect(applyKey).not.toContain(secret);
    }
  });

  it('changes the opaque fingerprint when mode, activeId, protocol, host, port, username, or password changes', () => {
    const state = (
      overrides: Partial<NetworkProxyScopeState> = {},
      profileOverrides: Partial<typeof baseProfile> = {}
    ) =>
      getNetworkProxyScopeKey({
        enabled: true,
        activeId: profileOverrides.id ?? baseProfile.id,
        profiles: [{ ...baseProfile, ...profileOverrides }],
        ...overrides
      });

    const baseline = state();
    expect(state()).toBe(baseline);

    const variants = [
      state({ enabled: false }),
      state({}, { id: 'proxy-2' }),
      state({}, { protocol: 'http' }),
      state({}, { host: 'other.example' }),
      state({}, { port: 8080 }),
      state({}, { username: 'bob' }),
      state({}, { username: undefined }),
      state({}, { password: 'different-password' }),
      state({}, { password: '' }),
      state({}, { password: undefined })
    ];

    expect(new Set([baseline, ...variants]).size).toBe(variants.length + 1);
  });

  it('keeps buildProxyApplyFingerprint stable across profile id changes while reflecting credential/endpoint edits', () => {
    const baseline = buildProxyApplyFingerprint(baseProfile);
    expect(buildProxyApplyFingerprint({ ...baseProfile, id: 'renamed-id' })).toBe(baseline);
    expect(buildProxyApplyFingerprint({ ...baseProfile, password: 'rotated-password' })).not.toBe(baseline);
    expect(buildProxyApplyFingerprint({ ...baseProfile, username: 'other-user' })).not.toBe(baseline);
    expect(buildProxyApplyFingerprint({ ...baseProfile, host: 'other.example' })).not.toBe(baseline);
    expect(buildProxyApplyFingerprint({ ...baseProfile, port: 1081 })).not.toBe(baseline);
    expect(buildProxyApplyFingerprint({ ...baseProfile, protocol: 'http' })).not.toBe(baseline);
    expect(buildProxyApplyFingerprint(null)).toBe('');
  });
});
