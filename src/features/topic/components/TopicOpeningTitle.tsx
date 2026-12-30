import { useCallback, useMemo, useState } from 'react';
import { Text, ToastAndroid } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { forumSelectionTokenForInlineText } from '@/domain/forum/topicContentSplit';
import { linuxDoEmojiParts, LinuxDoTitleParts } from '@/ui/text/LinuxDoEmoji';
import type { TopicSelectionItem } from '../model/topicListModel';
import { useTopicSelectionRowRef } from '../selection/TopicSelectionSurface';
import type { TopicStyles } from '../styles';

export function useOpeningTitle(
  title: string,
  urls: DiscourseEmojiUrlMap | undefined,
  session: string,
  visible: boolean,
  opening: readonly TopicSelectionItem[]
) {
  const [failed, setFailed] = useState<{ session: string; urls: string[] }>();
  const onImageError = useCallback(
    (url: string) => {
      setFailed((previous) => {
        if (previous?.session !== session) return { session, urls: [url] };
        return previous.urls.includes(url) ? previous : { session, urls: [...previous.urls, url] };
      });
    },
    [session]
  );
  const parts = useMemo(() => {
    if (!urls || !title.includes(':')) return [];
    const parsed = linuxDoEmojiParts(title, urls).map((part) =>
      typeof part !== 'string' && failed?.session === session && failed.urls.includes(part.url) ? part.label : part
    );
    return parsed.some((part) => typeof part !== 'string') ? parsed : [];
  }, [title, urls, session, failed]);
  const row = useMemo<TopicSelectionItem | undefined>(() => {
    const selectionToken = visible && parts.length && forumSelectionTokenForInlineText(parts);
    // A title owns a separate selection so Select All never includes the post.
    return selectionToken ? { documentId: 'title', rowKey: 'topic-title', selectionToken } : undefined;
  }, [visible, parts]);
  const selection = useMemo(() => (row ? [row, ...opening] : opening), [row, opening]);
  const props = useMemo(() => ({ title, parts, onImageError, rowKey: row?.rowKey }), [title, parts, onImageError, row]);
  return { props, selection };
}

export function TopicOpeningTitle({
  title,
  parts,
  rowKey,
  onImageError,
  style
}: ReturnType<typeof useOpeningTitle>['props'] & {
  style: TopicStyles['articleTitle'];
}) {
  const marker = useTopicSelectionRowRef(rowKey);
  // Without a selection row Android would copy image placeholders instead of the codes.
  const hasImages = parts.length > 0;
  const copyTitle = () => {
    void Clipboard.setStringAsync(title)
      .then((copied) => ToastAndroid.show(copied ? '标题已复制' : '复制失败', ToastAndroid.SHORT))
      .catch(() => ToastAndroid.show('复制失败', ToastAndroid.SHORT));
  };
  return (
    <Text
      accessibilityRole="header"
      accessibilityLabel={title}
      nativeID={marker.nativeID}
      selectable={!hasImages}
      onLongPress={hasImages && !marker.nativeID ? copyTitle : undefined}
      style={style}
      testID="topic-opening-title"
    >
      {parts.length ? <LinuxDoTitleParts parts={parts} fontSize={style.fontSize} onImageError={onImageError} /> : title}
    </Text>
  );
}
