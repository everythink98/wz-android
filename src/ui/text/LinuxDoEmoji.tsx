import { useState, type ReactNode } from 'react';
import { View, useWindowDimensions } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';

const identifier = /[\p{Script=Latin}0-9_+]/u;

function* emojiShortcodes(text: string, urls?: DiscourseEmojiUrlMap) {
  // Each URL bracket can look ahead only to the next opener or closer of its kind.
  // This preserves IPv6 and parenthesized paths without rescanning unmatched runs.
  // The catalog includes Latin names such as piñata. Chinese prose is a boundary.
  const tokens =
    /(?:\/\/|www\.)(?:\[[^\s[\]]+\]|\([^\s()]+\)|[^\s<>"'，。？！、）】)\]])+|\b\d{1,2}:\d{2}(?::\d{2}\b)?|:([\p{Script=Latin}0-9_+-]+(?::t[2-6])?):/giu;
  let boundary = -1;
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const [label, code] = token;
    if (!code) {
      boundary = tokens.lastIndex;
      continue;
    }
    const start = token.index;
    const before = text[start - 1] || '';
    if (start !== boundary && (before === ':' || identifier.test(before))) continue;
    const standalone = !before || /\s/.test(before);
    if (identifier.test(text[tokens.lastIndex] || '')) {
      // Only a standalone prefix like " :unknown:key:" can share a colon.
      // Never turn an identifier like "配置:redis:key:" into a second candidate.
      if (standalone) boundary = --tokens.lastIndex;
      continue;
    }
    const name = code.toLowerCase();
    const accepted = !urls || Object.hasOwn(urls, name);
    // Unknown codes can continue an emoji sequence, but cannot start one inside prose.
    if (accepted || standalone || start === boundary) boundary = tokens.lastIndex;
    if (accepted) yield { start, label, name };
  }
}

export function hasEmojiShortcode(text: string) {
  return text.includes(':') && !emojiShortcodes(text).next().done;
}

type EmojiPart = string | { label: string; url: string };

export function linuxDoEmojiParts(text: string, urls: DiscourseEmojiUrlMap | undefined) {
  const parts: EmojiPart[] = [];
  let offset = 0;
  if (urls && text.includes(':')) {
    for (const { start, label, name } of emojiShortcodes(text, urls)) {
      if (start > offset) parts.push(text.slice(offset, start));
      parts.push({ label, url: urls[name] });
      offset = start + label.length;
    }
  }
  if (offset < text.length) parts.push(text.slice(offset));
  return parts;
}

export function EmojiImage({
  url,
  label,
  size = 22,
  inlineTextSize,
  onImageError
}: {
  url: string;
  label: string;
  size?: number;
  inlineTextSize?: number;
  onImageError?: (url: string) => void;
}) {
  const mediaContext = useForumMediaRequestContext('linuxdo');
  const recyclingKey = mediaContext.sessionIdentity + ':' + url;
  const [failed, setFailed] = useState<string>();
  if (inlineTextSize !== undefined && failed === recyclingKey) return label;
  const image = (
    <ExpoImage
      accessibilityLabel={label}
      source={imageSourceFromUrl(url, { mediaContext })}
      recyclingKey={recyclingKey}
      style={{ width: size, height: size }}
      contentFit="contain"
      onError={
        inlineTextSize === undefined ? undefined : () => (onImageError ? onImageError(url) : setFailed(recyclingKey))
      }
    />
  );
  if (inlineTextSize === undefined) return image;
  // Android aligns the attachment bottom to the text baseline. Let the image
  // extend a little below the baseline without increasing the line height.
  return (
    <View collapsable={false} style={{ width: size, height: inlineTextSize }}>
      {image}
    </View>
  );
}

export function LinuxDoTitleParts({
  parts,
  fontSize,
  onImageError,
  renderText
}: {
  parts: EmojiPart[];
  fontSize: number;
  onImageError?: (url: string) => void;
  renderText?: (text: string) => ReactNode;
}) {
  const { fontScale } = useWindowDimensions();
  const size = Math.round(fontSize * fontScale);
  return renderParts(parts, { size, inlineTextSize: Math.round(size * 0.85), onImageError }, renderText);
}

export function renderLinuxDoEmojiText(
  text: string,
  urls: DiscourseEmojiUrlMap | undefined,
  dimensions: { size: number; inlineTextSize: number },
  renderText?: (text: string) => ReactNode
) {
  return renderParts(linuxDoEmojiParts(text, urls), dimensions, renderText);
}

function renderParts(
  parts: EmojiPart[],
  dimensions: { size: number; inlineTextSize: number; onImageError?: (url: string) => void },
  renderText?: (text: string) => ReactNode
) {
  return parts.map((part, index) =>
    typeof part === 'string' ? (
      renderText ? (
        renderText(part)
      ) : (
        part
      )
    ) : (
      <EmojiImage key={index} {...part} {...dimensions} />
    )
  );
}
