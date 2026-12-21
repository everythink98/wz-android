import { describe, expect, it } from 'vitest';
import { shouldAllowFeedAutoLoadRequest, shouldLoadMoreFeedFromScroll } from './floatingActions';

describe('Android feed floating actions', () => {
  it('detects when scrolling is close enough to request the next feed page', () => {
    const viewport = { contentSize: { height: 2000 }, layoutMeasurement: { height: 600 } };
    for (const [y, nearEnd] of [
      [900, false],
      [1039, false],
      [1040, true],
      [1120, true]
    ] as const) {
      expect(shouldLoadMoreFeedFromScroll({ ...viewport, contentOffset: { y } }), `offset ${y}`).toBe(nearEnd);
    }
  });

  it('pauses automatic load-more requests after a failed load until a new drag arms them again', () => {
    for (const [pausedAfterFailure, lastOffset, offsetY, allowed] of [
      [true, null, 1200, false],
      [false, null, 1200, true],
      [false, 1200, 1240, false],
      [false, 1200, 1280, false],
      [false, 1200, 1281, true]
    ] as const) {
      const request = { pausedAfterFailure, lastOffset, offsetY };
      expect(shouldAllowFeedAutoLoadRequest(request), JSON.stringify(request)).toBe(allowed);
    }
  });
});
