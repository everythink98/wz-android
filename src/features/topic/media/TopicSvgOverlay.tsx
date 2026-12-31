import { type ComponentRef, createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import { Dimensions, StyleSheet, View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { useOriginalImageUpgradeEnabled } from '@/platform/media/originalImageLoading';
import { CompatibleSvgDocumentView, useSvgForeground } from '@/ui/content/CompatibleSvgDocumentView';
import { transitionTargets } from '@/ui/navigation/transitionTargets';
import { topicSvgDistance } from './TopicSvgPlayback';
import { useTopicMediaRowVisible, useTopicSvgPlayback } from './TopicBodyMediaCoordinator';

export const TopicSvgViewport = createContext<(() => { left: number; right: number } | undefined) | null>(null);

export function TopicSvgOverlay({
  documentDataUri,
  requestIdentity,
  onPlaying
}: {
  documentDataUri: string;
  requestIdentity: string;
  onPlaying: (playing: boolean) => void;
}) {
  const ref = useRef<ComponentRef<typeof View>>(null);
  const playback = useTopicSvgPlayback();
  const visible = useTopicMediaRowVisible();
  const upgradeEnabled = useOriginalImageUpgradeEnabled();
  const viewport = useContext(TopicSvgViewport);
  const foreground = useSvgForeground();
  const reduced = useReducedMotion();
  const [selected, select] = useState(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const eligible = visible && upgradeEnabled && foreground && !reduced && status !== 'failed';

  useLayoutEffect(() => {
    if (!playback || !eligible) return;
    const unregister = playback.register({
      distance: () => {
        const rect = ref.current?.getBoundingClientRect?.();
        // Older hosts can only provide the row's visibility.
        if (!rect) return 0;
        return topicSvgDistance(rect, Dimensions.get('window'), viewport?.());
      },
      select
    });
    return () => {
      unregister();
      select(false);
    };
  }, [eligible, playback, viewport]);

  const mounted = eligible && selected;
  useLayoutEffect(() => {
    if (!mounted && status === 'ready') setStatus('loading');
    if (!mounted || status !== 'ready') return;
    onPlaying(true);
    return () => onPlaying(false);
  }, [mounted, status, onPlaying]);

  return (
    <View
      ref={ref}
      nativeID={mounted ? transitionTargets.topicSvgOverlay : undefined}
      collapsable={false}
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
      onLayout={playback?.schedule}
    >
      {mounted && (
        <CompatibleSvgDocumentView
          artifact={{ requestIdentity, documentDataUri }}
          style={status === 'ready' ? undefined : { opacity: 0 }}
          onLoad={() => setStatus('ready')}
          onError={() => setStatus('failed')}
        />
      )}
    </View>
  );
}
