import Anser from 'anser';
import { TextNode, HTMLElement, type Node } from 'node-html-parser';

import {
  createForumElementReplacements,
  nodeTagName,
  decodeHtmlAttribute,
  elementText,
  forumNodeText,
  escapeHtmlAttribute,
  escapeHtmlText,
  FORUM_AUDIO_TAG,
  FORUM_LINK_CARD_TAG,
  FORUM_TERMINAL_REPORT_TAG,
  FORUM_TERMINAL_TAB_TAG,
  FORUM_VIDEO_STICKER_TAG,
  FORUM_VIDEO_TAG,
  hasHtmlClass,
  htmlClassTokens,
  htmlElementAttribute,
  normalizeForumMarkupForSanitization,
  parseForumContentHtml,
  setHtmlElementAttribute,
  transformForumDescendants,
  transformForumElements,
  walkHtmlElements
} from './html';
import { parseUrl, resolveSafeHttpUrl, resolveSafeImageUrl, resolveSafeLinkUrl } from './safeUrls';
import { safeCssColor, stripCssImportant } from './safeCssColor';
import { isNodeSeekHost } from './sourceCatalog';
import { bilibiliEmbedUrlFromUrl, nsEmbedFromUrl } from './videoEmbeds';
import { normalizeMediaReferrerPolicy } from './mediaReferrer';
import { HLS_PLAYLIST_TYPES } from './mediaTypes';
import {
  FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE,
  FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE,
  FORUM_FLOW_AFTER,
  FORUM_FLOW_BEFORE,
  INLINE_FORUM_IMAGE_TAG,
  STICKER_JOIN_ATTR,
  STICKER_SPACE_ATTR,
  forumExpressionLabel,
  parseSrcsetCandidates
} from './forumContentMedia';

export const FORUM_TERMINAL_CODE_CLASS = 'forum-terminal-code';

function sanitizedUrlAttribute(name: 'href' | 'src', value: string, baseUrl?: string) {
  return name === 'href' ? resolveSafeLinkUrl(value, baseUrl) : resolveSafeImageUrl(value, baseUrl);
}

function sanitizedHttpMediaUrl(value: unknown, baseUrl?: string) {
  return resolveSafeHttpUrl(value, baseUrl) ?? '';
}

type PictureCandidate = { url: string; descriptor: string };

function resolvedImageCandidates(value: string, baseUrl: string): PictureCandidate[] {
  const candidates: PictureCandidate[] = [];
  for (const candidate of parseSrcsetCandidates(value)) {
    const [rawUrl, descriptor = '1x', extra] = candidate.trim().split(/\s+/, 3);
    if (extra || !/^(?:[1-9]\d*w|(?:\d*\.)?\d+x)$/.test(descriptor) || parseFloat(descriptor) <= 0) continue;
    const url = sanitizedUrlAttribute('src', rawUrl, baseUrl);
    if (url) candidates.push({ url, descriptor: descriptor.startsWith('.') ? `0${descriptor}` : descriptor });
  }
  return candidates;
}

function imageCandidateList(candidates: readonly PictureCandidate[]) {
  return candidates.map(({ url, descriptor }) => `${url} ${descriptor}`).join(', ');
}

export function resolvePictureSources(root: HTMLElement, baseUrl: string) {
  const svgCandidates = new WeakMap<HTMLElement, PictureCandidate[]>();
  for (const picture of root.querySelectorAll('picture')) {
    let candidates: PictureCandidate[] = [];
    let type: string | undefined;
    for (const child of picture.childNodes) {
      if (!(child instanceof HTMLElement)) continue;
      const tag = nodeTagName(child);
      if (tag === 'img' || tag === INLINE_FORUM_IMAGE_TAG) {
        if (candidates.length) {
          setHtmlElementAttribute(child, 'srcset', imageCandidateList(candidates));
          if (type === 'image/svg+xml') svgCandidates.set(child, candidates);
          if (!sanitizedUrlAttribute('src', htmlElementAttribute(child, 'src') || '', baseUrl)) {
            setHtmlElementAttribute(child, 'src', candidates[0].url);
          }
        }
        break;
      }
      if (tag !== 'source' || candidates.length) continue;
      const media = htmlElementAttribute(child, 'media')?.trim().toLowerCase();
      if (media && media !== 'all') continue;
      type = htmlElementAttribute(child, 'type')?.trim().toLowerCase();
      if (type && !/^image\/(?:avif|bmp|gif|jpeg|png|svg\+xml|webp)$/.test(type)) continue;
      candidates = resolvedImageCandidates(htmlElementAttribute(child, 'srcset') || '', baseUrl);
    }
  }
  return svgCandidates;
}

function decodedCloudflareEmail(value: string) {
  if (!/^(?:[0-9a-f]{2}){2,}$/i.test(value)) return undefined;
  const mask = Number.parseInt(value.slice(0, 2), 16);
  let encoded = '';
  for (let index = 2; index < value.length; index += 2) {
    const byte = Number.parseInt(value.slice(index, index + 2), 16) ^ mask;
    encoded += `%${byte.toString(16).padStart(2, '0')}`;
  }
  try {
    return decodeHtmlAttribute(decodeURIComponent(encoded));
  } catch {
    return undefined;
  }
}

function restoreCloudflareEmails(root: HTMLElement, baseUrl: string) {
  for (const node of root.querySelectorAll('a[href*="/cdn-cgi/l/email-protection#"]')) {
    const url = parseUrl(htmlElementAttribute(node, 'href'), baseUrl);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.pathname !== '/cdn-cgi/l/email-protection') continue;
    const email = decodedCloudflareEmail(url.hash.slice(1));
    if (email !== undefined) setHtmlElementAttribute(node, 'href', `mailto:${email}`);
  }
  transformForumElements(root, root.querySelectorAll('.__cf_email__[data-cfemail]'), (node) => {
    const email = decodedCloudflareEmail(htmlElementAttribute(node, 'data-cfemail') || '');
    if (email !== undefined) return [new TextNode(escapeHtmlText(email))];
  });
}

function sanitizedStyleAttribute(value: string) {
  const declarations: string[] = [];
  for (const declaration of value.split(';')) {
    const separatorIndex = declaration.indexOf(':');
    if (separatorIndex < 0) {
      continue;
    }
    const name = declaration.slice(0, separatorIndex).trim().toLowerCase();
    if (name === 'text-align') {
      const alignment = stripCssImportant(declaration.slice(separatorIndex + 1)).toLowerCase();
      if (alignment === 'left' || alignment === 'center' || alignment === 'right') {
        declarations.push(`${name}: ${alignment}`);
      }
      continue;
    }
    if (name !== 'color' && name !== 'background-color') {
      continue;
    }
    const color = safeCssColor(declaration.slice(separatorIndex + 1));
    if (color) {
      declarations.push(`${name}: ${color}`);
    }
  }
  return declarations.length ? declarations.join('; ') : undefined;
}

function inlineStyleHidesElement(value: string) {
  return value.split(';').some((declaration) => {
    const separatorIndex = declaration.indexOf(':');
    if (separatorIndex < 0 || declaration.slice(0, separatorIndex).trim().toLowerCase() !== 'display') return false;
    return stripCssImportant(declaration.slice(separatorIndex + 1)).toLowerCase() === 'none';
  });
}

function removeHiddenContent(root: HTMLElement) {
  transformForumDescendants(root, (node) => {
    if (node.hasAttribute('hidden')) return [];
    if (!node.rawAttrs) return;
    const style = node.getAttribute('style');
    if (style && inlineStyleHidesElement(style)) return [];
  });
}

const imageDimensionPattern = /\d{2,5}\s*[x×]\s*\d{2,5}\b/i;

const imageFileSizePattern = /\b\d+(?:\.\d+)?\s*(?:bytes?|[KMGT]?B)\b/i;

const imageMetadataCaptionPattern =
  /^(?:图片|image)\s*\d{2,5}\s*[x×]\s*\d{2,5}(?:\s|&nbsp;)*\d+(?:\.\d+)?\s*(?:bytes?|[KMGT]?B)$/i;

type ImageMetadataText = {
  prefix: string;
  suffix: string;
  full?: string;
  dimension: boolean;
  fileSize: boolean;
};

const FULL_METADATA_TEXT_LIMIT = 64;

// Six digits distinguish the dimension limit (five) while retaining arbitrary-length file sizes.
// Whitespace and digit runs are compacted only for matching; the DOM content is never changed.
function compactImageMetadataText(text: string) {
  return text.replace(/\s+/g, ' ').replace(/\d{7,}/g, (digits) => digits.slice(0, 6));
}

function imageMetadataText(text: string): ImageMetadataText {
  const compact = compactImageMetadataText(text);
  const surrounded = `_${compact}_`;
  return {
    prefix: compact.slice(0, 32),
    suffix: compact.slice(-32),
    full: compact.length <= FULL_METADATA_TEXT_LIMIT ? compact : undefined,
    // Matches at either endpoint are provisional: a neighboring word character can invalidate \b.
    dimension: imageDimensionPattern.test(surrounded),
    fileSize: imageFileSizePattern.test(surrounded)
  };
}

// After compaction both patterns, including word boundaries, fit in a 32-character edge.
// A match that spans two summaries can therefore only need their touching edges.
function mergeImageMetadataText(left: ImageMetadataText, right: ImageMetadataText): ImageMetadataText {
  if (left.full !== undefined && right.full !== undefined) return imageMetadataText(left.full + right.full);
  const boundary = imageMetadataText(left.suffix + right.prefix);
  return {
    prefix: left.full === undefined ? left.prefix : compactImageMetadataText(left.full + right.prefix).slice(0, 32),
    suffix: right.full === undefined ? right.suffix : compactImageMetadataText(left.suffix + right.full).slice(-32),
    dimension: left.dimension || right.dimension || boundary.dimension,
    fileSize: left.fileSize || right.fileSize || boundary.fileSize
  };
}

// Candidates are visited from descendants to ancestors. Reuse nested summaries, and
// decode each text leaf separately so entities cannot span two markup fragments.
function summarizeImageMetadata(root: HTMLElement, summaries: ReadonlyMap<HTMLElement, ImageMetadataText>) {
  const pending: Node[] = [root];
  const parts: string[] = [];
  let result: ImageMetadataText | undefined;
  const append = (summary: ImageMetadataText) => {
    result = result ? mergeImageMetadataText(result, summary) : summary;
  };
  const flush = () => {
    if (!parts.length) return;
    append(imageMetadataText(parts.join('')));
    parts.length = 0;
  };
  while (pending.length) {
    const node = pending.pop();
    if (node instanceof TextNode) parts.push(node.text);
    else if (node instanceof HTMLElement) {
      const nested = summaries.get(node);
      if (nested) {
        flush();
        append(nested);
      } else if (/^br$/i.test(node.rawTagName)) parts.push('\n');
      else {
        for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]);
      }
    }
  }
  flush();
  return result ?? imageMetadataText('');
}

function imageMetadataCandidates(root: HTMLElement) {
  const imageFreeDivs: HTMLElement[] = [];
  const imageParents = new Set<HTMLElement>();
  const pending: { node: HTMLElement; imagesAtEntry?: number }[] = [{ node: root }];
  let images = 0;
  while (pending.length) {
    const { node, imagesAtEntry } = pending.pop()!;
    if (imagesAtEntry !== undefined) {
      if (imagesAtEntry === images) imageFreeDivs.push(node);
      continue;
    }
    const tag = node.rawTagName?.toLowerCase();
    if (tag === 'img') {
      images++;
      if (node.parentNode) imageParents.add(node.parentNode);
    } else if (tag === 'div') {
      pending.push({ node, imagesAtEntry: images });
    }
    for (let index = node.childNodes.length - 1; index >= 0; index--) {
      const child = node.childNodes[index];
      if (child instanceof HTMLElement) pending.push({ node: child });
    }
  }
  // A sibling image may follow its caption. Resolve that relationship before indexing text.
  const candidates = new Map<HTMLElement, 'meta' | 'caption'>();
  for (const node of imageFreeDivs) {
    if (hasHtmlClass(node, 'meta')) candidates.set(node, 'meta');
    else if (node.parentNode && imageParents.has(node.parentNode)) candidates.set(node, 'caption');
  }
  return candidates;
}

function removeForumImageMetadata(root: HTMLElement) {
  const candidates = imageMetadataCandidates(root);
  if (!candidates.size) return;
  const summaries = new Map<HTMLElement, ImageMetadataText>();
  const remove: HTMLElement[] = [];
  for (const [node, kind] of candidates) {
    const summary = summarizeImageMetadata(node, summaries);
    summaries.set(node, summary);
    if (kind === 'caption' && (!summary.full || !imageMetadataCaptionPattern.test(summary.full.trim()))) continue;
    const prefix = summary.full ?? `${summary.prefix}_`;
    const suffix = summary.full ?? `_${summary.suffix}`;
    if (
      (summary.dimension || imageDimensionPattern.test(prefix) || imageDimensionPattern.test(suffix)) &&
      (summary.fileSize || imageFileSizePattern.test(prefix) || imageFileSizePattern.test(suffix))
    )
      remove.push(node);
  }
  transformForumElements(root, remove, () => []);
}

function replacementNodes(html: string) {
  const nodes = parseForumContentHtml(html).childNodes;
  return nodes.length ? nodes : [new TextNode(html)];
}

function referrerPolicyHtmlAttribute(name: string, value: unknown) {
  const policy = normalizeMediaReferrerPolicy(value);
  return policy ? ` ${name}="${policy}"` : '';
}

function oneboxText(node: HTMLElement | null | undefined, maxLength: number) {
  const text = elementText(node);
  return text.length > maxLength ? text.slice(0, maxLength).trim() : text;
}

function oneboxImages(node: HTMLElement) {
  let thumbnail: HTMLElement | undefined;
  let siteIcon: HTMLElement | undefined;
  for (const image of node.querySelectorAll('img')) {
    const classes = htmlClassTokens(image);
    if (!classes) continue;
    if (!thumbnail && classes.includes('thumbnail')) thumbnail = image;
    if (!siteIcon && classes.includes('site-icon')) siteIcon = image;
    if (thumbnail && siteIcon) break;
  }
  return { thumbnail, siteIcon };
}

function fallbackHost(value: string) {
  try {
    return new URL(value).hostname;
  } catch {
    return value;
  }
}

function sanitizeDiscourseOneboxes(root: HTMLElement, baseUrl: string) {
  transformForumElements(root, root.querySelectorAll('aside'), (node) => {
    if (!hasHtmlClass(node, 'onebox')) {
      return;
    }
    const links = node.querySelectorAll('a');
    const sourceLink = node.querySelector('header a') || links[0];
    const titleLink = node.querySelector('h3 a') || links[1] || sourceLink;
    const rawHref =
      htmlElementAttribute(node, 'data-onebox-src') ||
      htmlElementAttribute(titleLink, 'href') ||
      htmlElementAttribute(sourceLink, 'href') ||
      '';
    const href = sanitizedUrlAttribute('href', rawHref, baseUrl);
    if (!href) {
      return [];
    }
    const site = oneboxText(sourceLink, 80) || fallbackHost(href);
    const title = oneboxText(titleLink, 160) || site;
    const description = oneboxText(node.querySelector('article p') || node.querySelector('p'), 220);
    const { thumbnail, siteIcon } = oneboxImages(node);
    const imageSrc = thumbnail
      ? sanitizedUrlAttribute('src', htmlElementAttribute(thumbnail, 'src') || '', baseUrl) || ''
      : '';
    const iconSrc = siteIcon
      ? sanitizedUrlAttribute('src', htmlElementAttribute(siteIcon, 'src') || '', baseUrl) || ''
      : '';
    return replacementNodes(
      `<${FORUM_LINK_CARD_TAG} href="${escapeHtmlAttribute(href)}" site="${escapeHtmlAttribute(site)}" title="${escapeHtmlAttribute(title)}" description="${escapeHtmlAttribute(description)}" image-src="${escapeHtmlAttribute(imageSrc)}" icon-src="${escapeHtmlAttribute(iconSrc)}"${referrerPolicyHtmlAttribute('image-referrerpolicy', htmlElementAttribute(thumbnail, 'referrerpolicy'))}${referrerPolicyHtmlAttribute('icon-referrerpolicy', htmlElementAttribute(siteIcon, 'referrerpolicy'))}></${FORUM_LINK_CARD_TAG}>`
    );
  });
}

function sanitizeIframes(root: HTMLElement, baseUrl: string) {
  transformForumElements(root, root.querySelectorAll('iframe'), (node) => {
    const embed = nsEmbedFromUrl(htmlElementAttribute(node, 'src'), baseUrl);
    if (!embed) {
      return [];
    }
    if (embed.type === 'bilibili') {
      if (node.rawAttrs) {
        for (const name of Object.keys(node.rawAttributes)) {
          node.removeAttribute(name);
        }
      }
      setHtmlElementAttribute(node, 'src', embed.embedUrl);
      node.setAttribute('allowfullscreen', 'true');
      return;
    }
    return replacementNodes(
      `<a class="embed-link" href="${escapeHtmlAttribute(embed.sourceUrl)}">嵌入内容 · ${escapeHtmlAttribute(embed.displayDomain)}</a>`
    );
  });
}

function sanitizeNsVideoImages(root: HTMLElement, baseUrl: string) {
  transformForumElements(root, root.querySelectorAll('img'), (node) => {
    const src = htmlElementAttribute(node, 'src');
    if (!/bilibili\.com/i.test(src || '')) return;
    const embedUrl = bilibiliEmbedUrlFromUrl(src, baseUrl);
    if (!embedUrl) {
      return;
    }
    return replacementNodes(`<iframe src="${escapeHtmlAttribute(embedUrl)}" allowfullscreen="true"></iframe>`);
  });
}

function nodeSeekStickerSource(node: HTMLElement, baseUrl: string) {
  const videoExtension = /\.(?:webm|mov|mp4)$/i;
  for (const source of node.querySelectorAll('source')) {
    const url = parseUrl(htmlElementAttribute(source, 'src'), baseUrl);
    if (!url || !isNodeSeekHost(url.hostname) || !/^\/static\/image\/sticker\//i.test(url.pathname)) continue;
    if (!videoExtension.test(url.pathname)) continue;
    const src = url.toString();
    url.pathname = url.pathname.replace(videoExtension, '.png');
    url.search = '';
    url.hash = '';
    return { src, fallback: url.toString() };
  }
}

function safeStickerDimension(value: unknown, fallback = '100') {
  const text = String(value || '').trim();
  return /^\d{1,4}$/.test(text) ? text : fallback;
}

function nodeSeekStickerVideo(node: HTMLElement, baseUrl: string) {
  const source = nodeSeekStickerSource(node, baseUrl);
  if (!source) return;
  const width = safeStickerDimension(htmlElementAttribute(node, 'width'));
  const height = safeStickerDimension(htmlElementAttribute(node, 'height'));
  const alt = forumExpressionLabel(htmlElementAttribute(node, 'alt'), htmlElementAttribute(node, 'title'));
  return replacementNodes(
    `<${FORUM_VIDEO_STICKER_TAG} class="sticker" src="${escapeHtmlAttribute(source.src)}" data-fallback-src="${escapeHtmlAttribute(source.fallback)}" alt="${escapeHtmlAttribute(alt)}" width="${width}" height="${height}"${referrerPolicyHtmlAttribute('referrerpolicy', htmlElementAttribute(node, 'referrerpolicy'))}>${escapeHtmlText(alt)}</${FORUM_VIDEO_STICKER_TAG}>`
  );
}

function mediaSource(node: HTMLElement, baseUrl: string, sources?: readonly HTMLElement[]) {
  function read(candidate: HTMLElement) {
    const src = sanitizedHttpMediaUrl(htmlElementAttribute(candidate, 'src'), baseUrl);
    if (!src) return;
    const mediaType = (htmlElementAttribute(candidate, 'type') || '').split(';', 1)[0].trim();
    const hls = HLS_PLAYLIST_TYPES.includes(mediaType.toLowerCase());
    return { src, attributes: `src="${escapeHtmlAttribute(src)}"${hls ? ' data-stream-type="hls"' : ''}` };
  }
  const direct = read(node);
  if (direct) return direct;
  for (const candidate of sources ?? node.querySelectorAll('source')) {
    const source = read(candidate);
    if (source) return source;
  }
}

function sanitizePlayableAudio(root: HTMLElement, baseUrl: string) {
  transformForumElements(root, root.querySelectorAll('audio'), (node) => {
    const sources = node.querySelectorAll('source');
    const source = mediaSource(node, baseUrl, sources);
    transformForumElements(node, sources, () => []);
    const fallbackHtml = node.innerHTML.trim();
    if (!source) {
      return fallbackHtml ? replacementNodes(fallbackHtml) : [];
    }
    const fallback = fallbackHtml || `<a href="${escapeHtmlAttribute(source.src)}">打开音频</a>`;
    return replacementNodes(
      `<${FORUM_AUDIO_TAG} ${source.attributes}${referrerPolicyHtmlAttribute('referrerpolicy', htmlElementAttribute(node, 'referrerpolicy'))}>${fallback}</${FORUM_AUDIO_TAG}>`
    );
  });
}

// Keep the author's fallback prose, including safe links. A fallback cannot introduce another player or fetch.
function videoFallback(node: HTMLElement, baseUrl: string): Node[] {
  transformForumDescendants(node, (child) => {
    switch (child.rawTagName.toLowerCase()) {
      case 'script':
      case 'style':
      case 'template':
      case 'iframe':
      case 'source':
      case 'track':
        return [];
      case 'br':
        return [new TextNode('\n')];
      case 'a': {
        const href = resolveSafeLinkUrl(htmlElementAttribute(child, 'href'), baseUrl);
        if (href) return replacementNodes(`<a href="${escapeHtmlAttribute(href)}">${escapeHtmlText(child.text)}</a>`);
      }
    }
    return child.childNodes;
  });
  return node.childNodes;
}

function sanitizePlayableVideos(root: HTMLElement, baseUrl: string) {
  // Resolve stickers first so an enclosing video cannot borrow a nested sticker's source.
  const videos = root.querySelectorAll('video');
  const stickers = videos.filter((node) => hasHtmlClass(node, 'sticker'));
  transformForumElements(root, stickers, (node) => nodeSeekStickerVideo(node, baseUrl));
  transformForumElements(root, videos, (node) => {
    const source = mediaSource(node, baseUrl);
    if (!source) return videoFallback(node, baseUrl);
    const poster = sanitizedUrlAttribute('src', htmlElementAttribute(node, 'poster') || '', baseUrl) || '';
    return replacementNodes(
      `<${FORUM_VIDEO_TAG} ${source.attributes}${poster ? ` poster="${escapeHtmlAttribute(poster)}"` : ''}${referrerPolicyHtmlAttribute('referrerpolicy', htmlElementAttribute(node, 'referrerpolicy'))}></${FORUM_VIDEO_TAG}>`
    );
  });
}

const xtermColorSteps = [0, 95, 135, 175, 215, 255];

const xtermAnsiColors = [
  '#9ca3af',
  '#f87171',
  '#34d399',
  '#fbbf24',
  '#60a5fa',
  '#c084fc',
  '#22d3ee',
  '#e5e7eb',
  '#6b7280',
  '#fca5a5',
  '#86efac',
  '#fde68a',
  '#93c5fd',
  '#d8b4fe',
  '#67e8f9',
  '#f9fafb'
];

function normalizeTerminalText(value: string) {
  const lines = value
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  let indent = Infinity;
  for (let index = start; index < end; index += 1) {
    const line = lines[index];
    if (line.trim()) indent = Math.min(indent, line.match(/^ */)?.[0].length || 0);
    if (!indent) break;
  }
  if (indent) {
    for (let index = start; index < end; index++) lines[index] = lines[index].slice(indent);
  }
  return lines.slice(start, end).join('\n');
}

function terminalTextHtml(value: string) {
  return escapeHtmlText(value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').replace(/\t/g, '    '))
    .replace(/ /g, '&nbsp;')
    .replace(/\n/g, '<br />');
}

function anserEntryStyle(entry: Anser.AnserJsonEntry) {
  const color = entry.fg_truecolor || entry.fg;
  const backgroundColor = entry.bg_truecolor || entry.bg;
  return {
    ...(color ? { color: `rgb(${color})` } : {}),
    ...(backgroundColor ? { backgroundColor: `rgb(${backgroundColor})` } : {})
  };
}

function ansiTerminalHtml(value: string) {
  return Anser.ansiToJson(value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1A\x1C-\x1F\x7F]/g, '').replace(/\t/g, '    '), {
    remove_empty: true
  })
    .map((entry) => {
      const html = terminalTextHtml(entry.content);
      const styleAttr = terminalStyleAttribute(anserEntryStyle(entry));
      return html && styleAttr ? `<span${styleAttr}>${html}</span>` : html;
    })
    .join('');
}

function terminalCodeBlockHtml(value: string) {
  return terminalCodeBlockContentHtml(ansiTerminalHtml(value));
}

function terminalCodeBlockContentHtml(contentHtml: string) {
  return `<div class="${FORUM_TERMINAL_CODE_CLASS}">${contentHtml}</div>`;
}

function terminalTabHtml(title: string, contentHtml: string) {
  return `<${FORUM_TERMINAL_TAB_TAG} title="${escapeHtmlAttribute(title)}">${contentHtml}</${FORUM_TERMINAL_TAB_TAG}>`;
}

function terminalReportHtml(sections: string[]) {
  return `<${FORUM_TERMINAL_REPORT_TAG}>${sections.join('')}</${FORUM_TERMINAL_REPORT_TAG}>`;
}

function xtermRowsInOrder(node: HTMLElement) {
  const markedRows = node.querySelectorAll('.xterm-row');
  return markedRows.length ? markedRows : node.children;
}

function nodeSeekTerminalText(node: HTMLElement) {
  const xtermRows = node.querySelector('.xterm-rows');
  const source =
    xtermRows ||
    node.querySelector('.terminal-container') ||
    node.querySelector('pre') ||
    node.querySelector('code') ||
    node.querySelector('textarea') ||
    node;
  const text = xtermRows
    ? xtermRowsInOrder(xtermRows)
        .map((row) => forumNodeText(row))
        .join('\n')
    : forumNodeText(source);
  return normalizeTerminalText(text || '');
}

function rgbHex(red: number, green: number, blue: number) {
  return `#${[red, green, blue]
    .map((value) =>
      Math.max(0, Math.min(255, value || 0))
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;
}

function xtermColor(index: number) {
  if (xtermAnsiColors[index]) {
    return xtermAnsiColors[index];
  }
  if (index >= 16 && index <= 231) {
    const offset = index - 16;
    return rgbHex(
      xtermColorSteps[Math.floor(offset / 36)],
      xtermColorSteps[Math.floor((offset % 36) / 6)],
      xtermColorSteps[offset % 6]
    );
  }
  if (index >= 232 && index <= 255) {
    const value = 8 + (index - 232) * 10;
    return rgbHex(value, value, value);
  }
  return '';
}

type TerminalStyle = { backgroundColor?: string; color?: string };

function elementTerminalStyle(node: HTMLElement) {
  const style: TerminalStyle = {};
  for (const token of htmlClassTokens(node) ?? []) {
    const match = /^xterm-(fg|bg)-(\d+)$/.exec(token);
    if (!match) continue;
    const color = xtermColor(Number.parseInt(match[2], 10));
    if (color) style[match[1] === 'fg' ? 'color' : 'backgroundColor'] = color;
  }

  // Only valid inline colors override the corresponding palette entry.
  const inline = node.getAttribute('style');
  if (!inline) return style;
  for (const declaration of inline.split(';')) {
    const separator = declaration.indexOf(':');
    if (separator < 0) continue;
    const name = declaration.slice(0, separator).trim().toLowerCase();
    if (name !== 'color' && name !== 'background-color') continue;
    const color = safeCssColor(declaration.slice(separator + 1));
    if (color) style[name === 'color' ? 'color' : 'backgroundColor'] = color;
  }
  return style;
}

function terminalStyleAttribute(style: TerminalStyle) {
  const declarations = [
    style.color ? `color: ${style.color}` : '',
    style.backgroundColor ? `background-color: ${style.backgroundColor}` : ''
  ].filter(Boolean);
  return declarations.length ? ` style="${declarations.join('; ')}"` : '';
}

function xtermRowHtml(row: HTMLElement): string {
  const parts: string[] = [];
  const pending: ({ node: unknown } | { openingIndex: number })[] = [];
  for (let index = row.childNodes.length - 1; index >= 0; index--) pending.push({ node: row.childNodes[index] });
  for (let current = pending.pop(); current; current = pending.pop()) {
    if ('openingIndex' in current) {
      if (parts.length > current.openingIndex + 1) parts.push('</span>');
      else parts.pop();
      continue;
    }
    if (!current.node || typeof current.node !== 'object') continue;
    const element = current.node as Partial<HTMLElement>;
    if (typeof element.getAttribute === 'function') {
      const styleAttr = terminalStyleAttribute(elementTerminalStyle(element as HTMLElement));
      if (Array.isArray(element.childNodes) && element.childNodes.length) {
        if (styleAttr) {
          const openingIndex = parts.length;
          parts.push(`<span${styleAttr}>`);
          pending.push({ openingIndex });
        }
        for (let index = element.childNodes.length - 1; index >= 0; index -= 1) {
          pending.push({ node: element.childNodes[index] });
        }
      } else {
        const html = terminalTextHtml(
          current.node instanceof HTMLElement ? forumNodeText(current.node) : element.text || ''
        );
        if (html) parts.push(styleAttr ? `<span${styleAttr}>${html}</span>` : html);
      }
    } else {
      const html = terminalTextHtml(
        current.node instanceof TextNode ? current.node.text : String((current.node as { text?: unknown }).text || '')
      );
      if (html) parts.push(html);
    }
  }
  return parts.join('');
}

function xtermRowsTerminalHtml(xtermRows: HTMLElement) {
  const rows = xtermRowsInOrder(xtermRows);
  if (!rows.length) {
    return '';
  }
  return terminalCodeBlockContentHtml(rows.map(xtermRowHtml).join('<br />'));
}

function terminalRootHtml(root: HTMLElement) {
  const xtermRows = root.matches('.xterm-rows') ? root : root.querySelector('.xterm-rows');
  if (xtermRows) {
    const replacement = xtermRowsTerminalHtml(xtermRows);
    if (root === xtermRows) return replacement || undefined;
    if (replacement) transformForumElements(root, [xtermRows], () => replacementNodes(replacement));
    return root.innerHTML;
  }
  if (root.matches('.terminal-container')) {
    const nested = root.querySelectorAll('pre, textarea');
    if (nested.length) {
      transformForumElements(root, nested, (node) =>
        replacementNodes(terminalCodeBlockHtml(nodeSeekTerminalText(node)))
      );
      return root.innerHTML;
    }
  }
  return terminalCodeBlockHtml(nodeSeekTerminalText(root));
}

function nodeSeekMagicTabContentHtml(body: HTMLElement) {
  const roots = body.querySelectorAll('.terminal-container, .xterm-rows, pre, textarea');
  const children = body.childNodes.filter((node) => !(node instanceof TextNode && !node.rawText.trim()));
  const only = children.length === 1 ? children[0] : undefined;
  // A standalone block can go straight into the report. Parsing it here too would
  // build and serialize a second DOM with a node for every line break.
  if (only instanceof HTMLElement && (only === roots[0] || (!roots.length && nodeTagName(only) === 'code'))) {
    return (terminalRootHtml(only) ?? body.innerHTML).trim();
  }
  transformForumElements(body, roots, (root) => {
    const html = terminalRootHtml(root);
    return html === undefined ? undefined : replacementNodes(html);
  });
  return body.innerHTML.trim();
}

function sanitizeNodeSeekMagicTabs(root: HTMLElement) {
  // Convert inner reports first so their titles and bodies cannot be paired by an outer report.
  const changes = createForumElementReplacements();
  for (const node of root.querySelectorAll('*').reverse()) {
    changes.apply(node);
    if (!hasHtmlClass(node, 'nsk-magic-tabs')) continue;
    const titles = node.querySelectorAll('.nsk-magic-tab-title');
    const bodies = node.querySelectorAll('.nsk-magic-tab-body');
    const sections = titles
      .map((titleNode, index) => {
        const title = elementText(titleNode);
        const body = bodies[index];
        const contentHtml = body ? nodeSeekMagicTabContentHtml(body) : '';
        if (!title && !contentHtml) {
          return '';
        }
        return terminalTabHtml(title, contentHtml);
      })
      .filter(Boolean);
    if (sections.length) changes.replace(node, replacementNodes(terminalReportHtml(sections)));
  }
  changes.apply(root);
}

function terminalTextFromAnsiCode(root: HTMLElement) {
  transformForumElements(root, root.querySelectorAll('span[data-ansicode]'), (node) => {
    const code = node.getAttribute('data-ansicode') || '';
    if (/^\d+$/.test(code) && node.childNodes.every((child) => child instanceof TextNode && !child.rawText.trim()))
      return code === '27' ? [new TextNode('\x1B')] : [];
  });
  return normalizeTerminalText(forumNodeText(root));
}

function sanitizeNodeSeekAnsiCodeBlocks(root: HTMLElement) {
  const codes = new Map<HTMLElement, HTMLElement>();
  for (const code of root.querySelectorAll('code.language-ansi')) {
    const pre = code.parentNode;
    const wholeBlock =
      pre &&
      nodeTagName(pre) === 'pre' &&
      pre.childNodes.every((node) => node === code || (node instanceof TextNode && !node.rawText.trim()));
    codes.set(wholeBlock ? pre : code, code);
  }
  transformForumElements(root, [...codes.keys()], (owner) =>
    replacementNodes(terminalCodeBlockHtml(terminalTextFromAnsiCode(codes.get(owner)!)))
  );
}

function sanitizeNodeSeekAnsiReportSections(root: HTMLElement) {
  // Only parents of terminal blocks can contain contiguous report sections.
  const parents = new Set<HTMLElement>();
  for (const code of root.querySelectorAll('div')) {
    if (code.parentNode && code.classList.contains(FORUM_TERMINAL_CODE_CLASS)) parents.add(code.parentNode);
  }
  const replacements = new Map<HTMLElement, ReturnType<typeof replacementNodes>>();
  for (const parent of parents) {
    const siblings = parent.childNodes.filter((node) => !(node instanceof TextNode && !node.textContent.trim()));
    for (let index = 0; index < siblings.length;) {
      const sections: { heading: HTMLElement; title: string; code: HTMLElement }[] = [];
      while (index + 1 < siblings.length) {
        const heading = siblings[index] as HTMLElement;
        const code = siblings[index + 1] as HTMLElement;
        if (
          nodeTagName(code) !== 'div' ||
          !code.classList.contains(FORUM_TERMINAL_CODE_CLASS) ||
          !['p', 'div'].includes(nodeTagName(heading)) ||
          !heading.childNodes.every((node) => node instanceof TextNode)
        )
          break;
        const title = elementText(heading);
        if (!/^(?:💻|🎬|🌐|📍)[\s\S]{0,40}$/u.test(title)) break;
        sections.push({ heading, title, code });
        index += 2;
      }
      if (sections.length >= 2) {
        replacements.set(
          sections[0].heading,
          replacementNodes(
            terminalReportHtml(sections.map(({ title, code }) => terminalTabHtml(title, code.toString())))
          )
        );
        sections.forEach(({ heading, code }, sectionIndex) => {
          if (sectionIndex) replacements.set(heading, []);
          replacements.set(code, []);
        });
      }
      if (!sections.length) index++;
    }
  }
  transformForumElements(root, [...replacements.keys()], (node) => replacements.get(node));
}

function removeAutoClosedLightboxParagraphs(root: HTMLElement, markup: string) {
  if (!markup.includes('lightbox-wrapper')) return;
  const shells: HTMLElement[] = [];
  const parents = new Set<HTMLElement>();
  walkHtmlElements(root, (node) => {
    if (hasHtmlClass(node, 'lightbox-wrapper') && node.parentNode) parents.add(node.parentNode);
  });
  for (const parent of parents) {
    let previous: HTMLElement | undefined;
    for (const node of parent.childNodes) {
      if (node instanceof TextNode && /^[\t\n\f\r ]*$/.test(node.rawText)) continue;
      if (
        node instanceof HTMLElement &&
        node.tagName === 'DIV' &&
        node.classList.contains('lightbox-wrapper') &&
        previous?.tagName === 'P' &&
        previous.childNodes.every((child) => child instanceof TextNode && /^[\t\n\f\r ]*$/.test(child.rawText)) &&
        // Auto-closed p ranges contain only the opener; authored empty paragraphs keep their closing tag.
        /^<p[\t\n\f\r ]*>$/i.test(markup.slice(...previous.range))
      ) {
        shells.push(previous);
      }
      previous = node instanceof HTMLElement ? node : undefined;
    }
  }
  if (shells.length) transformForumElements(root, shells, () => []);
}

function sanitizeElementAttributes(
  node: HTMLElement,
  baseUrl: string,
  absoluteAttributeBase: () => string | undefined
) {
  const tagName = nodeTagName(node);
  const rawAttributes = node.rawAttributes;
  for (const name of Object.keys(rawAttributes)) {
    const rawValue = rawAttributes[name];
    const lower = name.toLowerCase();
    if (
      lower.startsWith('on') ||
      lower === FORUM_BOUNDED_INLINE_IMAGE_ATTRIBUTE ||
      lower === FORUM_FLOW_IMAGE_CONTEXT_ATTRIBUTE ||
      lower === FORUM_FLOW_AFTER ||
      lower === FORUM_FLOW_BEFORE ||
      lower === STICKER_JOIN_ATTR ||
      lower === STICKER_SPACE_ATTR ||
      lower === 'data-forum-inline-sized'
    ) {
      node.removeAttribute(name);
      continue;
    }
    if (lower === 'referrerpolicy' || lower === 'image-referrerpolicy' || lower === 'icon-referrerpolicy') {
      const policy = normalizeMediaReferrerPolicy(decodeHtmlAttribute(rawValue));
      node.removeAttribute(name);
      if (policy) setHtmlElementAttribute(node, lower, policy);
      continue;
    }

    let next: string | undefined;
    if (lower === 'style') {
      next = sanitizedStyleAttribute(decodeHtmlAttribute(rawValue));
    } else if (
      lower === 'href' ||
      lower === 'src' ||
      ((lower === 'data-src' || lower === 'data-original') && tagName === 'img') ||
      lower === 'data-fallback-src' ||
      lower === 'image-src' ||
      lower === 'icon-src'
    ) {
      const value = decodeHtmlAttribute(rawValue);
      const attributeBase = /^https?:\/\//i.test(value) ? absoluteAttributeBase() : baseUrl;
      next =
        (tagName === FORUM_AUDIO_TAG || tagName === FORUM_VIDEO_TAG) && lower === 'src'
          ? sanitizedHttpMediaUrl(value, attributeBase)
          : sanitizedUrlAttribute(lower === 'href' ? 'href' : 'src', value, attributeBase);
    } else if (
      lower === 'srcset' &&
      (tagName === 'img' || tagName === INLINE_FORUM_IMAGE_TAG || tagName === 'source')
    ) {
      next = imageCandidateList(resolvedImageCandidates(decodeHtmlAttribute(rawValue), baseUrl));
    } else if (lower === 'poster') {
      if (tagName === FORUM_VIDEO_TAG) next = sanitizedUrlAttribute('src', decodeHtmlAttribute(rawValue), baseUrl);
    } else continue;

    if (next) setHtmlElementAttribute(node, name, next);
    else node.removeAttribute(name);
  }
}

export function sanitizeContentHtmlWithRoot(
  html: unknown,
  baseUrl: string,
  transformRoot?: (root: HTMLElement) => void,
  afterSanitizeRoot?: (root: HTMLElement) => void
) {
  const normalizedHtml = normalizeForumMarkupForSanitization(html);
  const root = parseForumContentHtml(normalizedHtml);
  removeAutoClosedLightboxParagraphs(root, normalizedHtml);
  removeHiddenContent(root);
  const hasAnsi = normalizedHtml.includes('language-ansi');
  if (hasAnsi) sanitizeNodeSeekAnsiCodeBlocks(root);
  if (hasAnsi || normalizedHtml.includes(FORUM_TERMINAL_CODE_CLASS)) sanitizeNodeSeekAnsiReportSections(root);
  transformRoot?.(root);
  const removedTags: HTMLElement[] = [];
  let hasCfEmail = false;
  let hasMagicTabs = false;
  let hasVideo = false;
  let hasAudio = false;
  let hasPicture = false;
  let hasIframe = false;
  let hasBilibili = false;
  let hasAside = false;
  let hasDiv = false;
  walkHtmlElements(root, (node, tag) => {
    if (tag === 'script' || tag === 'style' || tag === 'noscript') {
      removedTags.push(node);
      return false;
    }
    if (tag === 'video') hasVideo = true;
    else if (tag === 'audio') hasAudio = true;
    else if (tag === 'picture') hasPicture = true;
    else if (tag === 'iframe') hasIframe = true;
    else if (tag === 'aside') hasAside = true;
    else if (tag === 'div') hasDiv = true;
    const rawAttrs = node.rawAttrs;
    if (rawAttrs) {
      if (!hasCfEmail && /data-cfemail|\/cdn-cgi\/l\/email-protection#/i.test(rawAttrs)) hasCfEmail = true;
      if (!hasMagicTabs && /nsk-magic-tabs/i.test(rawAttrs)) hasMagicTabs = true;
      if (!hasBilibili && /bilibili\.com/i.test(rawAttrs)) hasBilibili = true;
    }
  });
  if (removedTags.length) transformForumElements(root, removedTags, () => []);
  if (hasCfEmail) restoreCloudflareEmails(root, baseUrl);
  if (hasMagicTabs) sanitizeNodeSeekMagicTabs(root);
  if (hasVideo) sanitizePlayableVideos(root, baseUrl);
  if (hasAudio) sanitizePlayableAudio(root, baseUrl);
  if (hasPicture) resolvePictureSources(root, baseUrl);
  if (hasIframe) sanitizeIframes(root, baseUrl);
  if (hasBilibili) sanitizeNsVideoImages(root, baseUrl);
  if (hasAside) sanitizeDiscourseOneboxes(root, baseUrl);
  if (hasDiv) removeForumImageMetadata(root);
  // Preserve invalid-base handling, but only validate once when an absolute HTTP URL needs it.
  let validBase: boolean | undefined;
  const absoluteAttributeBase = () => ((validBase ??= !!parseUrl(baseUrl, baseUrl)) ? undefined : baseUrl);
  walkHtmlElements(root, (node) => {
    if (node.rawAttrs) sanitizeElementAttributes(node, baseUrl, absoluteAttributeBase);
  });
  afterSanitizeRoot?.(root);
  return { contentHtml: root.toString(), root };
}

export function sanitizeContentHtml(html: unknown, baseUrl: string, transformRoot?: (root: HTMLElement) => void) {
  return sanitizeContentHtmlWithRoot(html, baseUrl, transformRoot).contentHtml;
}
