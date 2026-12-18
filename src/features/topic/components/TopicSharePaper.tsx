import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Text, View } from 'react-native';
import { Image } from 'expo-image';
import { ChartNoAxesColumn, MessageCircle } from 'lucide-react-native';
import Svg, { Path } from 'react-native-svg';
import { toQR } from 'toqr';

import type { Topic } from '@/domain/forum/models';
import { formatDateTime, sourceLabel } from '@/domain/forum/presentation';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import { avatarInitial } from '@/ui/avatar/Avatar';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createTopicShareSheetStyles, sharePaper } from '../shareStyles';

type CachedAvatar = { key: string; phase: 'missing' } | { key: string; phase: 'loading' | 'visible'; uri: string };

// Use the topic avatar's session-scoped cache entry. Sharing never fetches a missing avatar.
export function useShareAvatar(topic: Topic) {
  const { styles } = useReaderThemeStyles(createTopicShareSheetStyles);
  const mediaContext = useForumMediaRequestContext(topic.source);
  const source =
    topic.author.trim() && topic.authorAvatar ? imageSourceFromUrl(topic.authorAvatar, { mediaContext }) : null;
  const key = typeof source?.cacheKey === 'string' ? source.cacheKey : null;
  const [avatar, setAvatar] = useState<CachedAvatar>();
  useEffect(() => {
    if (!key) return;
    let active = true;
    void Image.getCachePathAsync(key)
      .catch(() => null)
      .then((path) => {
        if (active) setAvatar(path ? { key, phase: 'loading', uri: `file://${path}` } : { key, phase: 'missing' });
      });
    return () => {
      active = false;
    };
  }, [key]);
  if (!key) return { ready: true, photo: null };
  if (avatar?.key !== key) return { ready: false, photo: null };
  if (avatar.phase === 'missing') return { ready: true, photo: null };
  const settle = (phase: 'missing' | 'visible') => {
    setAvatar((current) => (current === avatar && current.phase === 'loading' ? { ...current, phase } : current));
  };
  return {
    ready: avatar.phase === 'visible',
    photo: (
      <Image
        key={key}
        testID="topic-share-avatar"
        source={{ uri: avatar.uri }}
        style={styles.photo}
        contentFit="cover"
        autoplay={false}
        transition={0}
        cachePolicy="none"
        onDisplay={() => settle('visible')}
        onError={() => settle('missing')}
      />
    )
  };
}

export function TopicShareHeader({ topic, photo, compact }: { topic: Topic; photo: ReactNode; compact: boolean }) {
  const { styles } = useReaderThemeStyles(createTopicShareSheetStyles);
  const author = topic.author.trim();
  const category = topic.category?.trim();
  const site = sourceLabel(topic.source);
  const inlineSite = compact && !!author;
  return (
    <View style={styles.header}>
      <View style={styles.byline}>
        {author ? (
          <View importantForAccessibility="no-hide-descendants" style={styles.avatar}>
            {photo ?? (
              <Text allowFontScaling={false} style={styles.initial}>
                {avatarInitial(author)}
              </Text>
            )}
          </View>
        ) : null}
        {author || category ? (
          <View style={styles.identity}>
            {author ? <Text style={styles.author}>{author}</Text> : null}
            {inlineSite || category ? (
              <View style={styles.origin}>
                {inlineSite ? <Text style={styles.compactSource}>{site}</Text> : null}
                {category ? (
                  <Text style={styles.category}>
                    <Text style={styles.hash}># </Text>
                    <Text>{category}</Text>
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}
        {!inlineSite ? <Text style={styles.source}>{site}</Text> : null}
      </View>
      <Text accessibilityRole="header" textBreakStrategy="balanced" style={styles.title}>
        {topic.title}
      </Text>
    </View>
  );
}

export function TopicShareMeta({ topic }: { topic: Topic }) {
  const { styles } = useReaderThemeStyles(createTopicShareSheetStyles);
  const date = formatDateTime(topic.createdAt);
  const { replyCount, viewCount } = topic;
  if (!date && replyCount == null && viewCount == null) return null;
  return (
    <View style={styles.meta}>
      {replyCount != null ? (
        <View accessible accessibilityLabel={`${replyCount} 回复`} style={styles.stat}>
          <MessageCircle size={16} strokeWidth={1.8} color={sharePaper.muted} />
          <Text style={styles.count}>{replyCount}</Text>
        </View>
      ) : null}
      {viewCount != null ? (
        <View accessible accessibilityLabel={`${viewCount} 浏览`} style={styles.stat}>
          <ChartNoAxesColumn size={17} strokeWidth={2} color={sharePaper.muted} />
          <Text style={styles.count}>{viewCount}</Text>
        </View>
      ) : null}
      {date ? <Text style={styles.date}>{date}</Text> : null}
    </View>
  );
}

// At 480 dp the 48 dp code occupies 144 exported pixels. Version 4 (33 modules)
// fits 62 bytes at level M while retaining at least four pixels per module.
const QR_LEVEL_M = 0;
const MAX_QR_BYTES = 62;

function shareLinkQr(url: string) {
  const bytes = new TextEncoder().encode(url);
  if (bytes.length > MAX_QR_BYTES) return null;
  const modules = toQR(bytes, QR_LEVEL_M);
  const size = Math.sqrt(modules.length);
  // Draw each horizontal run in one path, without mounting an image or a view per module.
  let path = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!modules[y * size + x]) continue;
      const start = x;
      while (x + 1 < size && modules[y * size + x + 1]) x++;
      path += `M${start} ${y}H${x + 1}v1H${start}Z`;
    }
  }
  return { path, size };
}

export function TopicShareFooter({ url, showQrCode }: { url: string; showQrCode: boolean }) {
  const { styles } = useReaderThemeStyles(createTopicShareSheetStyles);
  const qr = useMemo(() => (showQrCode ? shareLinkQr(url) : null), [showQrCode, url]);
  return (
    <View style={styles.footer}>
      <View style={styles.credit}>
        <View style={styles.brand}>
          <Svg width={19} height={19} viewBox="0 0 24 24">
            <Path
              fill={sharePaper.primary}
              fillRule="evenodd"
              d="M12 1.5C5.6 1.5 1 5.5 1 11.1c0 3.3 1.65 5.95 4.5 7.7L5 22.5l5.5-1.9 1.5.05C18.4 20.65 23 16.7 23 11.1S18.4 1.5 12 1.5ZM7 8h10v2H7ZM7 12h6v2H7Z"
            />
          </Svg>
          <Text style={styles.wordmark}>阅坛</Text>
        </View>
        <Text style={styles.link}>{url}</Text>
      </View>
      {qr ? (
        <View accessible accessibilityRole="image" accessibilityLabel="原帖二维码">
          <Svg width={48} height={48} viewBox={`0 0 ${qr.size} ${qr.size}`}>
            <Path fill={sharePaper.ink} d={qr.path} />
          </Svg>
        </View>
      ) : null}
    </View>
  );
}
