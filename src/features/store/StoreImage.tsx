import { Image } from 'expo-image';
import { Package, Store, Ticket } from 'lucide-react-native';
import { createContext, memo, useContext, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View, type ImageStyle, type StyleProp, type ViewStyle } from 'react-native';
import type { StoreProduct } from '@/domain/store/catalog';
import { imageSourceFromUrl, isHttpOrHttpsUrl } from '@/platform/media/imageRequestSource';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createUiTypography, topicTagColorStyles, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';

function imageStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  return StyleSheet.create({
    caption: {
      ...createUiTypography(settings).weightedText('500', theme.accent, 13, 19),
      marginTop: 6,
      maxWidth: '85%'
    },
    photo: { backgroundColor: theme.background },
    frame: { backgroundColor: theme.mist, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }
  });
}

export const StoreImageRevision = createContext(0);

export const StoreImage = memo(function StoreImage({
  uri,
  style,
  label,
  category,
  kind,
  onPreview,
  fit = 'cover'
}: {
  uri?: string;
  style?: StyleProp<ViewStyle & ImageStyle>;
  label?: string;
  category?: string;
  kind?: StoreProduct['productType'] | 'merchant';
  onPreview?: () => void;
  fit?: 'cover' | 'contain';
}) {
  const { styles, theme } = useReaderThemeStyles(imageStyles);
  const revision = useContext(StoreImageRevision);
  const [failure, setFailure] = useState<{ uri?: string; revision: number }>();
  const failed = failure?.revision === revision && failure.uri === uri;
  const source = useMemo(
    () =>
      uri && !failed && /^https:\/\//i.test(uri) && isHttpOrHttpsUrl(uri)
        ? imageSourceFromUrl(uri, {
            mediaContext: { contentSource: null, readLane: 'public', sessionIdentity: 'ldc-store:public' }
          })
        : undefined,
    [uri, failed]
  );
  if (source) {
    const photo = (
      <Image
        source={source}
        recyclingKey={uri}
        contentFit={fit}
        style={[styles.photo, style]}
        accessible={!!label}
        accessibilityLabel={label}
        accessibilityRole="image"
        onError={() => setFailure({ uri, revision })}
        cachePolicy="memory"
      />
    );
    return onPreview ? (
      <Pressable accessibilityRole="button" accessibilityLabel="查看商品大图" onPress={onPreview}>
        {photo}
      </Pressable>
    ) : (
      photo
    );
  }
  if (onPreview) return null;
  const Icon = kind === 'merchant' || kind === 'store' ? Store : kind === 'cdk' ? Ticket : Package;
  const tone = category ? topicTagColorStyles([category], theme)(category) : undefined;
  const color = typeof tone?.color === 'string' ? tone.color : theme.accent;
  return (
    <View
      style={[styles.frame, tone && { backgroundColor: tone.backgroundColor }, style]}
      accessible={!!label}
      accessibilityLabel={label}
      accessibilityRole="image"
    >
      <Icon size={kind === 'merchant' ? 20 : category ? 30 : 26} strokeWidth={1.65} color={color} accessible={false} />
      {category ? (
        <Text numberOfLines={1} style={[styles.caption, { color }]}>
          {category}
        </Text>
      ) : null}
    </View>
  );
});
