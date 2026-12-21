import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { mediaSessionIdentityForSource } from './mediaSessionEpoch';
import { forumMediaSourceHeaderValue } from './mediaRequestContext';

const epochs = {
  ...initialForumSessionEpochs,
  linuxdo: 2,
  nodeseek: 4,
  yaohuo: 8
};

describe('managed media session epoch', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('derives request provenance and cache generation from the content source', () => {
    expect(mediaSessionIdentityForSource('linuxdo', epochs, 'ready', 'authenticated')).toMatch(
      /^linuxdo:[a-z0-9-]+:2:ready:authenticated$/
    );
    expect(mediaSessionIdentityForSource(null, epochs)).toBe('public:0:ready');
  });
  it('keeps public sources outside private media epochs', () => {
    expect(mediaSessionIdentityForSource('v2ex', epochs)).toBe('public:0:ready');
  });

  it('changes the media namespace when proxy readiness changes', () => {
    expect(mediaSessionIdentityForSource('nodeseek', epochs, 'blocked')).not.toBe(
      mediaSessionIdentityForSource('nodeseek', epochs, 'ready')
    );
    expect(mediaSessionIdentityForSource('v2ex', epochs, 'blocked')).not.toBe(
      mediaSessionIdentityForSource('v2ex', epochs, 'ready')
    );
  });

  it('separates public and authenticated media at the same epoch and withholds managed credentials in public reads', () => {
    const identity = (lane: 'public' | 'authenticated') =>
      mediaSessionIdentityForSource('linuxdo', epochs, 'ready', lane);
    expect(identity('public')).not.toBe(identity('authenticated'));
    const afterAccountChange = { ...epochs, linuxdo: epochs.linuxdo + 1 };
    expect(identity('public')).toBe(mediaSessionIdentityForSource('linuxdo', { ...epochs }, 'ready', 'public'));
    expect(identity('public')).not.toBe(
      mediaSessionIdentityForSource('linuxdo', afterAccountChange, 'ready', 'public')
    );
    expect(
      forumMediaSourceHeaderValue({ contentSource: 'linuxdo', sessionIdentity: identity('public'), readLane: 'public' })
    ).toBe('anonymous');
    expect(
      forumMediaSourceHeaderValue({
        contentSource: 'linuxdo',
        sessionIdentity: identity('authenticated'),
        readLane: 'authenticated'
      })
    ).toBe('linuxdo');
  });

  it('gives private disk cache keys a new namespace after a process restart', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    vi.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValueOnce(0.2);
    vi.resetModules();
    const firstProcess = await import('./mediaSessionEpoch');
    const firstIdentity = firstProcess.mediaSessionIdentityForSource('nodeseek', epochs, 'ready', 'authenticated');
    vi.resetModules();
    const secondProcess = await import('./mediaSessionEpoch');
    const secondIdentity = secondProcess.mediaSessionIdentityForSource('nodeseek', epochs, 'ready', 'authenticated');

    expect(secondIdentity).not.toBe(firstIdentity);
    expect(firstIdentity).toMatch(/^nodeseek:[a-z0-9-]+:4:ready:authenticated$/);
    expect(secondIdentity).toMatch(/^nodeseek:[a-z0-9-]+:4:ready:authenticated$/);
  });
});
