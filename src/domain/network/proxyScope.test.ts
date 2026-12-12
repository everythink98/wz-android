import { describe, expect, it } from 'vitest';
import { buildProxyApplyFingerprint } from './proxyScope';

const baseProfile = {
  id: 'proxy-1',
  protocol: 'socks5',
  host: 'proxy.internal.example',
  port: 1080,
  username: 'alice-secret-user',
  password: 's3cr3t-p@ssword-中文!'
};

describe('proxy apply fingerprint', () => {
  it('keeps the apply key opaque and stable across cosmetic edits', () => {
    const key = buildProxyApplyFingerprint(baseProfile);
    expect(key).toMatch(/^apply:[0-9a-f]{32}$/);
    for (const value of [baseProfile.username, baseProfile.password, baseProfile.host, String(baseProfile.port)]) {
      expect(key).not.toContain(value);
    }
    const renamed = { ...baseProfile, id: 'renamed-id' };
    expect(buildProxyApplyFingerprint(renamed)).toBe(key);
  });

  it('distinguishes transport changes, including absent and empty credentials', () => {
    const profiles = [
      {},
      { protocol: 'http' },
      { host: 'other.example' },
      { port: 8080 },
      { username: 'bob' },
      { username: '' },
      { username: undefined },
      { password: 'changed' },
      { password: '' },
      { password: undefined }
    ];
    const keys = profiles.map((changes) => buildProxyApplyFingerprint({ ...baseProfile, ...changes }));
    expect(new Set(keys).size).toBe(profiles.length);
    expect(buildProxyApplyFingerprint(null)).toBe('');
    expect(buildProxyApplyFingerprint(undefined)).toBe('');
  });
});
