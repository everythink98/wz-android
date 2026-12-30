import { describe, expect, it, vi } from 'vitest';
import type { ImageURISource } from 'react-native';
import {
  markOriginalImageDisplayed,
  lastOriginalImageDisplay,
  originalImageDisplayIdentity,
  subscribeOriginalImageIdentity
} from './originalImageLoading';

vi.mock('react-native', () => ({ NativeModules: {} }));

describe('original image progressive loading', () => {
  it('isolates displayed originals by the complete media request identity', () => {
    const url = 'https://img.example.com/session-isolated-original.png';
    const epochOne = originalImageDisplayIdentity({
      cacheKey: `yaohuo:1:${url}`,
      headers: { 'X-WZ-Forum-Media-Identity': 'yaohuo:1' },
      uri: url
    } as ImageURISource & { cacheKey: string });
    const epochTwo = originalImageDisplayIdentity({
      cacheKey: `yaohuo:2:${url}`,
      headers: { 'X-WZ-Forum-Media-Identity': 'yaohuo:2' },
      uri: url
    } as ImageURISource & { cacheKey: string });

    expect(lastOriginalImageDisplay(epochOne)).toBeUndefined();
    expect(lastOriginalImageDisplay(epochTwo)).toBeUndefined();
    markOriginalImageDisplayed(epochOne);
    expect(lastOriginalImageDisplay(epochOne)).toBeDefined();
    expect(lastOriginalImageDisplay(epochTwo)).toBeUndefined();
  });

  it('retains active display records until they unsubscribe', () => {
    const activeSource = originalImageDisplayIdentity({ uri: 'https://img.example.com/active-original.png' });
    markOriginalImageDisplayed(activeSource);
    const display = lastOriginalImageDisplay(activeSource);
    expect(display).toBeDefined();
    const unsubscribe = subscribeOriginalImageIdentity(activeSource, () => {});

    Array.from({ length: 512 }, (_, index) =>
      originalImageDisplayIdentity({
        uri: `https://img.example.com/active-pressure-${index}.png`
      })
    ).forEach(markOriginalImageDisplayed);
    expect(lastOriginalImageDisplay(activeSource)).toBe(display);

    unsubscribe();
    Array.from({ length: 512 }, (_, index) =>
      originalImageDisplayIdentity({
        uri: `https://img.example.com/post-unsubscribe-pressure-${index}.png`
      })
    ).forEach(markOriginalImageDisplayed);
    expect(lastOriginalImageDisplay(activeSource)).toBeUndefined();
  });

  it('bounds eviction work while active originals exceed capacity and preserves their release order', () => {
    const prefix = 'https://img.example.com/bounded-revision-work/';
    const sources = Array.from({ length: 2_048 }, (_, index) =>
      originalImageDisplayIdentity({ uri: `${prefix}${index}.png` })
    );
    const active = sources.slice(0, 1_024);
    let notifications = 0;
    const releases = active.map((source) => subscribeOriginalImageIdentity(source, () => notifications++));
    const identities = new Set(sources);
    const originalHas = Map.prototype.has;
    let membershipProbes = 0;
    const has = vi.spyOn(Map.prototype, 'has').mockImplementation(function (this: Map<unknown, unknown>, key) {
      if (identities.has(key)) membershipProbes++;
      return originalHas.call(this, key);
    });
    try {
      active.forEach(markOriginalImageDisplayed);
      markOriginalImageDisplayed(active[0]);
      sources.slice(active.length).forEach(markOriginalImageDisplayed);
      expect(active.every(lastOriginalImageDisplay)).toBe(true);
      expect(sources.slice(active.length).some(lastOriginalImageDisplay)).toBe(false);
      expect(notifications).toBe(1_025);
    } finally {
      releases.reverse().forEach((release) => release());
      has.mockRestore();
    }
    expect(active.filter(lastOriginalImageDisplay)).toEqual(active.slice(0, 512));
    markOriginalImageDisplayed(originalImageDisplayIdentity({ uri: `${prefix}next.png` }));
    expect(lastOriginalImageDisplay(active[1])).toBeUndefined();
    expect(lastOriginalImageDisplay(active[0])).toBeDefined();
    expect(membershipProbes).toBeLessThanOrEqual(sources.length * 2);
  });

  it.each([false, true])('keeps a resubscribed callback after repeated cleanup (shared set: %s)', (sharedSet) => {
    const source = originalImageDisplayIdentity({
      uri: `https://img.example.com/repeated-original-cleanup-${sharedSet}.png`
    });
    const listener = vi.fn();
    const oldRelease = subscribeOriginalImageIdentity(source, listener);
    const retainOtherListener = sharedSet ? subscribeOriginalImageIdentity(source, () => {}) : () => {};
    markOriginalImageDisplayed(source);
    oldRelease();
    const release = subscribeOriginalImageIdentity(source, listener);
    try {
      oldRelease();
      markOriginalImageDisplayed(source);
      Array.from({ length: 512 }, (_, index) =>
        originalImageDisplayIdentity({
          uri: `https://img.example.com/repeated-cleanup-pressure-${sharedSet}/${index}.png`
        })
      ).forEach(markOriginalImageDisplayed);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(lastOriginalImageDisplay(source)).toBeDefined();
    } finally {
      release();
      retainOtherListener();
    }
  });
});
