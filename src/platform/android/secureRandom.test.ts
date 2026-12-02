import { expect, it, vi } from 'vitest';
import { getRandomBytesAsync } from 'expo-crypto';
import { nativeSecureRandomHex } from './secureRandom';

vi.mock('expo-crypto', () => ({ getRandomBytesAsync: vi.fn() }));

it('encodes every native byte as two lowercase hex digits', async () => {
  vi.mocked(getRandomBytesAsync).mockResolvedValueOnce(Uint8Array.of(0, 1, 15, 128, 255));
  await expect(nativeSecureRandomHex(5)).resolves.toBe('00010f80ff');
  expect(getRandomBytesAsync).toHaveBeenCalledWith(5);
});

it.each([0, -1, 1.5, 129, NaN])('rejects unsupported byte count %s', async (count) => {
  vi.mocked(getRandomBytesAsync).mockClear();
  await expect(nativeSecureRandomHex(count)).rejects.toThrow(RangeError);
  expect(getRandomBytesAsync).not.toHaveBeenCalled();
});

it('propagates failure from the native random source', async () => {
  const error = new Error('random bytes unavailable');
  vi.mocked(getRandomBytesAsync).mockRejectedValueOnce(error);
  await expect(nativeSecureRandomHex(128)).rejects.toBe(error);
});
