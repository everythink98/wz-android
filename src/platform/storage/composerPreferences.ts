import AsyncStorage from '@react-native-async-storage/async-storage';
import type { ComposerIntent, ComposerMode } from '@/domain/forum/structuredComposer';
import { normalizeYaohuoEmoji, type YaohuoEmoji } from '@/domain/forum/yaohuoUbbDocument';

function modePreferenceKey(site: ComposerIntent['site']) {
  return `wz:composer:mode:${site}`;
}
export function readComposerMode(site: ComposerIntent['site']) {
  return AsyncStorage.getItem(modePreferenceKey(site));
}
export function saveComposerMode(site: ComposerIntent['site'], mode: ComposerMode) {
  return AsyncStorage.setItem(modePreferenceKey(site), mode);
}

const recentEmojiKey = 'wz:composer:yaohuo-recent-emoji';
async function readStoredEmoji(): Promise<YaohuoEmoji[]> {
  const saved = await AsyncStorage.getItem(recentEmojiKey);
  if (!saved) return [];
  try {
    const items: unknown = JSON.parse(saved);
    return Array.isArray(items)
      ? items.slice(0, 24).flatMap((item) => {
          const emoji = normalizeYaohuoEmoji(item);
          return emoji ? [emoji] : [];
        })
      : [];
  } catch {
    return [];
  }
}
let pendingEmojiWrite: Promise<void> = Promise.resolve();

export async function readRecentYaohuoEmoji() {
  await pendingEmojiWrite;
  return readStoredEmoji();
}

export function rememberYaohuoEmoji(emoji: YaohuoEmoji, isCurrent: () => boolean) {
  const write = pendingEmojiWrite.then(async () => {
    if (!isCurrent()) return;
    const recent = await readStoredEmoji();
    if (!isCurrent()) return;
    await AsyncStorage.setItem(
      recentEmojiKey,
      JSON.stringify([emoji, ...recent.filter((item) => item.urls[0] !== emoji.urls[0])].slice(0, 24))
    );
  });
  pendingEmojiWrite = write.catch(() => undefined);
  return write;
}
