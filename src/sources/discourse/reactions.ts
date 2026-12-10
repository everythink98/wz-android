import { absoluteUrl, isRecord } from '@/domain/forum/html';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';

export function discourseEmojiUrlMapFromData(data: unknown, baseUrl: string): DiscourseEmojiUrlMap {
  const urls: DiscourseEmojiUrlMap = {};
  if (!isRecord(data)) {
    return urls;
  }
  Object.values(data).forEach((group) => {
    if (!Array.isArray(group)) {
      return;
    }
    group.forEach((emoji) => {
      if (!isRecord(emoji)) {
        return;
      }
      const name = String(emoji.name || '').trim();
      const url = absoluteUrl(emoji.url, baseUrl);
      if (name && url) {
        urls[name] = url;
      }
    });
  });
  return urls;
}
