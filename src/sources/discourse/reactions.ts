import { absoluteUrl } from '@/domain/forum/html';
import { isRecord } from '@/domain/shared/record';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';

export function isDiscourseReactionId(id: string) {
  return /^[a-z0-9_+-]+$/.test(id);
}

export function discourseEmojiUrlMapFromData(data: unknown, baseUrl: string): DiscourseEmojiUrlMap {
  const urls: DiscourseEmojiUrlMap = {};
  if (!isRecord(data)) {
    return urls;
  }
  const tonable = new Set<string>();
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
      if (name && url?.startsWith('https://')) {
        urls[name] = url;
        if (emoji.tonable === true) tonable.add(name);
        else tonable.delete(name);
      }
    });
  });
  // Append Discourse's skin tones after the site's entries so the bounded composer catalog keeps its order.
  for (const name of tonable) {
    const png = /^([^?#]+)\.png([?#].*)?$/.exec(urls[name]);
    if (!png) continue;
    const [, base, suffix = ''] = png;
    for (let tone = 2; tone <= 6; tone++) {
      urls[`${name}:t${tone}`] ??= `${base}/${tone}.png${suffix}`;
    }
  }
  return urls;
}
