import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { androidShareDidNotStart } from '@/platform/android/shareChooserError';

const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const pendingCopies = new Map<string, number>();

export async function shareTopicImageFile(
  uri: string,
  title: string,
  isCurrent: () => boolean = () => true
): Promise<void> {
  if (!isCurrent()) return;
  const available = await Sharing.isAvailableAsync();
  if (!isCurrent()) return;
  if (!available) throw new Error('当前设备不支持分享图片。');
  if (!uri.startsWith('file://')) throw new Error('分享图片必须是本机文件。');

  const original = new File(uri);
  const originalBytes = original.exists ? original.size : 0;
  if (originalBytes <= 0) throw new Error('分享图片已丢失或为空，请重新生成。');
  const suffix = await nativeSecureRandomHex(16);
  if (!isCurrent()) return;
  const directory = new Directory(Paths.cache, 'topic-share');
  directory.create({ intermediates: true, idempotent: true });
  const now = Date.now();
  let retainedBytes = 0;
  for (const bytes of pendingCopies.values()) retainedBytes += bytes;
  for (const entry of directory.list()) {
    if (!(entry instanceof File) || pendingCopies.has(entry.uri)) continue;
    const match = /^topic-(0|-?[1-9]\d{0,15})-[a-f0-9]{32}\.png$/.exec(entry.name);
    if (!match) continue;
    const createdAt = Number(match[1]);
    if (Math.abs(createdAt) > MAX_DATE_MS) continue;
    if (now - createdAt > RETENTION_MS) entry.delete();
    else retainedBytes += entry.size;
  }
  if (retainedBytes + originalBytes > 128 * 1024 * 1024) {
    throw new Error('分享图片缓存已满，请稍后重试或分享链接。');
  }

  const target = new File(directory, `topic-${now}-${suffix}.png`);
  if (target.exists || pendingCopies.has(target.uri)) throw new Error('分享图片文件已存在，请重试。');
  pendingCopies.set(target.uri, originalBytes);
  let preserveForReceiver = false;
  try {
    await original.copy(target);
    if (!target.exists || target.size <= 0) throw new Error('图片复制失败，请重试。');
    if (!isCurrent()) return;

    // The receiving app may still need the copy after the chooser rejects or closes.
    preserveForReceiver = true;
    await Sharing.shareAsync(target.uri, {
      dialogTitle: title,
      mimeType: 'image/png',
      UTI: 'public.png'
    });
  } catch (error) {
    if (androidShareDidNotStart(error)) preserveForReceiver = false;
    throw error;
  } finally {
    pendingCopies.delete(target.uri);
    if (!preserveForReceiver) {
      try {
        if (target.exists) target.delete();
      } catch {
        // Keep the original copy failure or cancellation even if cleanup fails.
      }
    }
  }
}
