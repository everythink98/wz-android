import { useMemo, type ComponentProps } from 'react';
import { Image as ExpoImage } from 'expo-image';
import { View, type ImageURISource } from 'react-native';
import type { MediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import { compatibleImageRequestIdentity } from '@/platform/media/compatibleImageSources';
import { useImageLoadDiagnostics } from '@/platform/media/imageLoadDiagnostics';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import type { ForumStickerImageRenderProps } from '@/ui/content/ForumStickerContent';
import { useTopicBodyMediaLease } from './TopicBodyMediaCoordinator';

export function ManagedTopicMediaImage({
  accessibilityLabel,
  contentFit,
  decorative = false,
  kind,
  mediaContext,
  nodeSeekMediaUserAgent,
  onLoad,
  referrerPolicy,
  src,
  style
}: Omit<ForumStickerImageRenderProps, 'recyclingKey'> & {
  contentFit: ComponentProps<typeof ExpoImage>['contentFit'];
  decorative?: boolean;
  kind: 'poster' | 'sticker';
  mediaContext: ForumMediaRequestContext;
  nodeSeekMediaUserAgent?: string;
  referrerPolicy?: MediaReferrerPolicy;
}) {
  const source = useMemo(
    () =>
      imageSourceFromUrl(src, {
        mediaContext,
        nodeSeekUserAgent: nodeSeekMediaUserAgent,
        referrerPolicy
      }) as ImageURISource,
    [mediaContext, nodeSeekMediaUserAgent, referrerPolicy, src]
  );
  const requestIdentity = useMemo(() => compatibleImageRequestIdentity(source), [source]);
  const lease = useTopicBodyMediaLease({ enabled: Boolean(source.uri), kind, requestIdentity });
  const attemptedSource = useMemo(() => {
    void lease.attemptId;
    return { ...source };
  }, [lease.attemptId, source]);
  const diagnostic = useImageLoadDiagnostics(attemptedSource, lease.attemptId, 'glide', lease.admitted);
  if (!source.uri || !lease.admitted) {
    return <View pointerEvents="none" style={style} />;
  }
  return (
    <ExpoImage
      accessibilityLabel={decorative ? undefined : accessibilityLabel}
      accessibilityRole={decorative ? undefined : 'image'}
      accessible={!decorative}
      allowDownscaling
      cachePolicy="disk"
      contentFit={contentFit}
      onDisplay={() => {
        diagnostic.displayed();
        lease.settle('displayed');
      }}
      onError={(error) => {
        diagnostic.failed(error);
        lease.settle('error');
      }}
      onLoad={onLoad}
      onProgress={(event) => lease.progress(event.loaded)}
      recyclingKey={requestIdentity}
      source={diagnostic.source}
      style={style}
    />
  );
}
