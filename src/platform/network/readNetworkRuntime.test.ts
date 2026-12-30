import { expect, it } from 'vitest';
import { currentReadNetworkRuntimeGeneration, publishReadNetworkRuntimeRotation } from './readNetworkRuntime';

it('keeps the latest rotation for each site despite invalid or late publications', () => {
  publishReadNetworkRuntimeRotation(1, 'nodeseek');
  publishReadNetworkRuntimeRotation(3, 'linuxdo');
  for (const stale of [2, 3, NaN, Infinity, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
    publishReadNetworkRuntimeRotation(stale, 'nodeseek');
  }
  expect(currentReadNetworkRuntimeGeneration()).toBe(3);
  expect(currentReadNetworkRuntimeGeneration('nodeseek')).toBe(1);
  expect(currentReadNetworkRuntimeGeneration('linuxdo')).toBe(3);
  expect(currentReadNetworkRuntimeGeneration('yaohuo')).toBe(0);
});
