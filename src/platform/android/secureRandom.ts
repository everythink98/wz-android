import { getRandomBytesAsync } from 'expo-crypto';

export async function nativeSecureRandomHex(byteCount: number) {
  if (!Number.isInteger(byteCount) || byteCount < 1 || byteCount > 128) throw new RangeError('无法生成安全随机值');
  const bytes = await getRandomBytesAsync(byteCount);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
