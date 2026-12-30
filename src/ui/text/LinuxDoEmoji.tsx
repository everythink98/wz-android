import { useState, type ReactNode } from 'react';
import { View, useWindowDimensions } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { emojiShortcodes, type DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';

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
