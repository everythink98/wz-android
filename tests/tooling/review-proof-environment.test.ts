import { afterEach, expect, it, vi } from 'vitest';
import { withReviewProofEnvironment } from '../../dev/review-remediation-proof/environment';
afterEach(() => {
  vi.unstubAllGlobals();
});

it('keeps the network isolated until cleanup, rejects overlap and permits a fresh run after failure', async () => {
  const original = vi.fn();
  vi.stubGlobal('fetch', original);
  const other = vi.fn();
  const cleanup = vi.fn(() => {
    expect(globalThis.fetch).not.toBe(original);
    throw false;
  });
  const operation = withReviewProofEnvironment(async () => {
    await expect(fetch('https://example.invalid')).rejects.toThrow('denied');
    await expect(withReviewProofEnvironment(other, other)).rejects.toThrow('already owned');
    expect(other).not.toHaveBeenCalled();
    throw undefined;
  }, cleanup);
  await expect(operation).rejects.toMatchObject({ errors: [undefined, false] });
  expect(cleanup).toHaveBeenCalledOnce();
  expect(globalThis.fetch).toBe(original);
  expect(original).not.toHaveBeenCalled();
  await withReviewProofEnvironment(async () => {}, other);
  expect(other).toHaveBeenCalledOnce();
  expect(globalThis.fetch).toBe(original);
});
