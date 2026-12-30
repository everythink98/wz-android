import { Image, type ImageRef } from 'expo-image';
import { Package, Store, Ticket } from 'lucide-react-native';
import { memo, useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  Dimensions,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageStyle,
  type StyleProp,
  type ViewStyle
} from 'react-native';
import type { StoreProduct } from '@/domain/store/catalog';
import { imageSourceFromUrl, isHttpOrHttpsUrl } from '@/platform/media/imageRequestSource';
import { loadImage } from '@/platform/media/loadImage';
import { subscribeBackground, useScopedVisit, useVisitCallback } from '@/ui/hooks/useScopedVisit';
import { createRouteRuntime } from '@/ui/navigation/createRouteRuntime';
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

// Only plain public covers may be shared with the proxy or cached on disk.
const PUBLIC_IMGUR_COVER = /^https:\/\/i\.imgur\.com\/[a-z0-9]+\.(?:png|jpe?g|gif|webp|avif)$/i;

function storeSource(uri: string) {
  return imageSourceFromUrl(uri, {
    mediaContext: { contentSource: null, readLane: 'public', sessionIdentity: 'ldc-store:public' }
  });
}

type Attempt =
  | 'direct'
  | 'failed'
  | { phase: 'local'; uri: string }
  | { phase: 'loading'; controller: AbortController }
  | { phase: 'ready'; image: ImageRef; path?: string | null };

// A request belongs to this page, even when changing columns replaces every row.
// Only mounted rows hold decoded pixels. Remounts may only read the local file.
function imageAttempts(route?: AbortSignal) {
  const listeners = new Map<string, Set<() => void>>();
  const results = new Map<string, Attempt>();
  const directFailures = new Set<string>();
  function phase(key: string, original: string): Attempt {
    return directFailures.has(original) ? (results.get(key) ?? 'failed') : 'direct';
  }
  function notify(key: string) {
    listeners.get(key)?.forEach((listener) => listener());
  }
  function publish(key: string, next: Attempt) {
    const previous = results.get(key);
    if (typeof previous === 'object' && previous.phase === 'ready') previous.image.release();
    results.set(key, next);
    notify(key);
  }
  return {
    route,
    subscribe(key: string, listener: () => void) {
      const rows = listeners.get(key) ?? new Set<() => void>();
      listeners.set(key, rows);
      rows.add(listener);
      return () => {
        rows.delete(listener);
        if (rows.size) return;
        listeners.delete(key);
        const current = results.get(key);
        if (typeof current === 'object' && current.phase === 'ready')
          publish(key, current.path ? { phase: 'local', uri: 'file://' + current.path } : 'failed');
      };
    },
    phase,
    cancel() {
      for (const [key, current] of results) {
        if (typeof current !== 'object' || current.phase !== 'loading') continue;
        current.controller.abort();
        publish(key, 'failed');
      }
    },
    async fail(key: string, original: string, expected: Attempt, proxy: string | undefined, fullSize: boolean) {
      if (phase(key, original) !== expected) return;
      if (expected !== 'direct') return publish(key, 'failed');
      directFailures.add(original);
      if (results.has(key)) return notify(key);
      if (!proxy || !route || route.aborted) return publish(key, 'failed');
      const controller = new AbortController();
      publish(key, { phase: 'loading', controller });
      const { width, height, scale } = Dimensions.get('window');
      const maxWidth = Math.ceil((width * scale) / (fullSize ? 1 : 2));
      const maxHeight = fullSize ? Math.ceil(height * scale) : maxWidth;
      try {
        const source = storeSource(proxy);
        const image = await loadImage(source, { maxWidth, maxHeight }, controller.signal);
        const path =
          !controller.signal.aborted && typeof source.cacheKey === 'string'
            ? await Image.getCachePathAsync(source.cacheKey).catch(() => null)
            : null;
        if (controller.signal.aborted) return image.release();
        if (listeners.has(key)) publish(key, { phase: 'ready', image, path });
        else {
          image.release();
          publish(key, path ? { phase: 'local', uri: 'file://' + path } : 'failed');
        }
      } catch {
        if (!controller.signal.aborted) publish(key, 'failed');
      }
    }
  };
}

const { Provider, useRuntime: useStoreImages } = createRouteRuntime<{
  attempts: ReturnType<typeof imageAttempts>;
  route?: AbortSignal;
  retryImages: () => void;
}>('StoreImages');
export { useStoreImages };

export function StoreImages({ route, children }: { route?: AbortSignal; children: ReactNode }) {
  const [attempts, setAttempts] = useState(() => imageAttempts(route));
  // Keep the previous result while the page is hidden or the next route is not ready.
  if (route && attempts.route !== route) setAttempts(imageAttempts(route));
  useLayoutEffect(() => {
    if (!route) return;
    const unsubscribe = subscribeBackground(attempts.cancel);
    route.addEventListener('abort', attempts.cancel);
    return () => {
      unsubscribe();
      route.removeEventListener('abort', attempts.cancel);
      attempts.cancel();
    };
  }, [attempts, route]);
  const value = useMemo(
    () => ({ attempts, route, retryImages: () => setAttempts(imageAttempts(route)) }),
    [attempts, route]
  );
  return <Provider value={value}>{children}</Provider>;
}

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
  kind?: StoreProduct['productType'] | 'merchant' | 'preview';
  onPreview?: () => void;
  fit?: 'cover' | 'contain';
}) {
  const { styles, theme } = useReaderThemeStyles(imageStyles);
  const { attempts, route } = useStoreImages();
  const merchant = kind === 'merchant';
  const publicCover = !merchant && uri && PUBLIC_IMGUR_COVER.test(uri) ? uri : undefined;
  // The full-size preview shares disk cache with its thumbnail but tries the original independently.
  const key = merchant ? 'merchant:' + uri : (uri ?? '');
  const original = kind === 'preview' ? 'preview:' + key : key;
  const subscribe = useCallback((listener: () => void) => attempts.subscribe(key, listener), [attempts, key]);
  const phase = useSyncExternalStore(subscribe, () => attempts.phase(key, original));
  const visit = useScopedVisit(original);
  const proxy = publicCover && 'https://img.noobzone.ru/getimg.php?url=' + publicCover;
  const fail = useVisitCallback(visit, (owner: typeof attempts, failedPhase: typeof phase) => {
    if (owner !== attempts) return;
    void attempts.fail(key, original, failedPhase, route ? proxy : undefined, !!onPreview || kind === 'preview');
  });
  const imageUri = phase === 'direct' ? uri : typeof phase === 'object' && phase.phase === 'local' ? phase.uri : proxy;
  const source = useMemo(() => {
    if (typeof phase === 'object') {
      if (phase.phase === 'ready') return phase.image;
      if (phase.phase === 'local') return { uri: phase.uri };
    }
    if (phase === 'direct' && imageUri && /^https:\/\//i.test(imageUri) && isHttpOrHttpsUrl(imageUri))
      return storeSource(imageUri);
  }, [imageUri, phase]);
  if (source) {
    const photo = (
      <Image
        key={imageUri}
        source={source}
        recyclingKey={imageUri}
        contentFit={fit}
        style={[styles.photo, style]}
        accessible={!!label}
        accessibilityLabel={label}
        accessibilityRole="image"
        onError={() => fail(attempts, phase)}
        cachePolicy={publicCover ? 'memory-disk' : 'memory'}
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
