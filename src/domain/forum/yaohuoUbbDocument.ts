import { sourceCatalog } from './sourceCatalog';

export const YAOHUO_EMOJI_CATEGORIES = [
  { id: 'huaji', label: '滑稽' },
  { id: 'panda', label: '熊猫' },
  { id: 'mogu', label: '蘑菇' },
  { id: 'doge', label: '狗头' },
  { id: 'meme', label: '热梗' }
] as const;
export type YaohuoEmoji = { label: string; urls: string[] };
export type YaohuoMention = { id: string; nick: string };

export function normalizeYaohuoEmoji(value: unknown): YaohuoEmoji | null {
  if (!value || typeof value !== 'object' || !('label' in value) || !('urls' in value)) return null;
  const { label, urls } = value;
  if (typeof label !== 'string' || !label.trim() || label.length > 80 || !Array.isArray(urls)) return null;
  const candidates = urls.slice(0, 6).flatMap((item: unknown) => {
    if (typeof item !== 'string' || item.length > 2048) return [];
    const url = yaohuoMediaUrl(item, true);
    return url?.startsWith('https://') ? [url] : [];
  });
  return candidates.length ? { label, urls: [...new Set(candidates)] } : null;
}

export type YaohuoLineBreak = '\r\n' | '\r' | '\n';

export function splitYaohuoLines(raw: string) {
  const lines: string[] = [];
  const breaks: YaohuoLineBreak[] = [];
  let from = 0;
  for (const match of raw.matchAll(/\r\n|\r|\n/g)) {
    lines.push(raw.slice(from, match.index));
    breaks.push(match[0] as YaohuoLineBreak);
    from = match.index + match[0].length;
  }
  lines.push(raw.slice(from));
  return { lines, breaks };
}

export function joinYaohuoLines(lines: readonly string[], breaks: readonly YaohuoLineBreak[]) {
  return lines
    .map((line, index) => {
      const eol = breaks[index] ?? '';
      return line + (line === '' && eol === '\n' && breaks[index - 1] === '\r' ? '\r\n' : eol);
    })
    .join('');
}

export function yaohuoMediaUrl(value: string, allowRelative = false) {
  if (!value || /[\s\\]/u.test(value)) return null;
  const relative = value.startsWith('/');
  if (relative && (!allowRelative || value.startsWith('//') || /(?:^|\/)(?:\.|%2e){2}(?:\/|[?#]|$)/i.test(value)))
    return null;
  if (!relative && !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value, sourceCatalog.yaohuo.baseUrl);
    if (url.username || url.password || !url.hostname) return null;
    const suffix = url.href
      .slice(url.origin.length)
      .replaceAll('[', '%5B')
      .replaceAll(']', '%5D')
      .replaceAll('|', '%7C');
    return url.origin + suffix;
  } catch {
    return null;
  }
}

export function isYaohuoExpressionImage(src: string) {
  try {
    const url = new URL(src);
    return (
      (url.hostname === 'yaohuo.me' || url.hostname === 'www.yaohuo.me') &&
      /^(?:\/(?:bbs\/)?face\/|\/NetCSS\/Emoji\/)/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export type YaohuoUbbAtom = { raw: string; from: number } & (
  | { kind: 'image'; src: string }
  | { kind: 'video'; src: string; poster?: string }
  | { kind: 'mention'; id: string; nick: string }
);

const mediaContents = /(?:https?:\/\/\[[\da-f:.]+\]|[^\[\]\r\n])+/.source;
const ubbTokenPattern = [
  /\[(code|md)(?:=[^\]\r\n]*)?\]/.source,
  String.raw`\[img\](${mediaContents})\[\/img\]`,
  String.raw`\[movie\](${mediaContents})\[\/movie\]`,
  /\[url=\/bbs\/userinfo\.aspx\?touserid=(0*[1-9]\d*)\]@([^\[\]\r\n]+)\[\/url\]/.source
].join('|');

export function yaohuoUbbAtoms(raw: string): YaohuoUbbAtom[] {
  const tokens = new RegExp(ubbTokenPattern, 'gi');
  const atoms: YaohuoUbbAtom[] = [];
  for (let match = tokens.exec(raw); match; match = tokens.exec(raw)) {
    const [text, block, image, video, id, nick] = match;
    const location = { raw: text, from: match.index };
    if (block) {
      const close = new RegExp('\\[\\/' + block + '\\]', 'gi');
      close.lastIndex = tokens.lastIndex;
      if (!close.test(raw)) break;
      tokens.lastIndex = close.lastIndex;
    } else if (image) {
      const src = yaohuoMediaUrl(image, true);
      if (src) atoms.push({ ...location, kind: 'image', src });
    } else if (video) {
      const [value, cover, ...extra] = video.split('|');
      const src = yaohuoMediaUrl(value ?? '');
      const poster = cover === undefined ? undefined : yaohuoMediaUrl(cover);
      if (src && poster !== null && !extra.length) atoms.push({ ...location, kind: 'video', src, poster });
    } else if (id && nick?.trim()) {
      atoms.push({ ...location, kind: 'mention', id: id.replace(/^0+/, ''), nick });
    }
  }
  return atoms;
}
