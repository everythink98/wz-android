import { ActivityIndicator } from 'react-native-paper';
import Slider from '@react-native-community/slider';
import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { Pause, Play, RotateCcw } from 'lucide-react-native';
import { readerRadii, type ReaderTheme } from '@/ui/theme/tokens';

type ForumContentAudioStatus = 'error' | 'idle' | 'loading' | 'buffering' | 'ready';

export function ForumContentAudio({
  boundarySpacing,
  duration,
  error,
  playing,
  playWhenReady = playing,
  position,
  status,
  theme,
  onPause,
  onPlay,
  onRetry,
  onSeek
}: {
  boundarySpacing?: StyleProp<ViewStyle>;
  duration: number;
  error: string | null;
  playing: boolean;
  playWhenReady?: boolean;
  position: number;
  status: ForumContentAudioStatus;
  theme: ReaderTheme;
  onPause: () => void;
  onPlay: () => void;
  onRetry: () => void;
  onSeek: (position: number) => void;
}) {
  const [dragPosition, renderDragPosition] = useState<number | null>(null);
  const touchPosition = useRef<number | null>(null);
  const setDragPosition = (value: number | null) => {
    touchPosition.current = value;
    renderDragPosition(value);
  };
  const safeDuration = Number.isFinite(duration) ? Math.max(0, duration) : 0;
  const loading = status === 'loading';
  const failed = status === 'error';
  const sliderDisabled = loading || failed || safeDuration <= 0;
  if (sliderDisabled && dragPosition !== null) setDragPosition(null);
  const clampPosition = (value: number) =>
    Math.min(safeDuration || Number.POSITIVE_INFINITY, Math.max(0, Number.isFinite(value) ? value : 0));
  const displayedPosition = clampPosition(dragPosition ?? position);
  const buttonLabel = failed ? '音频加载失败，点按重试' : playWhenReady ? '暂停音频' : '播放音频';

  return (
    <View
      style={[styles.frame, { backgroundColor: theme.surface2, borderColor: theme.line }, boundarySpacing]}
      testID="forum-content-audio-frame"
    >
      <Pressable
        accessibilityLabel={buttonLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: loading, busy: loading }}
        disabled={loading}
        onPress={failed ? onRetry : playWhenReady ? onPause : onPlay}
        style={styles.playButton}
      >
        <View
          accessibilityElementsHidden
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={[styles.playGlyph, { backgroundColor: failed ? theme.danger : theme.primary }]}
          testID="forum-content-audio-play-glyph"
        >
          {loading ? (
            <ActivityIndicator color={theme.onPrimary} />
          ) : failed ? (
            <RotateCcw color={theme.onPrimary} size={18} strokeWidth={2} />
          ) : playWhenReady ? (
            <Pause color={theme.onPrimary} fill={theme.onPrimary} size={18} strokeWidth={1.8} />
          ) : (
            <Play color={theme.onPrimary} fill={theme.onPrimary} size={18} strokeWidth={1.8} />
          )}
        </View>
      </Pressable>
      <View style={styles.body}>
        {failed ? (
          <View style={styles.header}>
            <Text style={[styles.title, { color: theme.danger }]}>{error || '音频加载失败'}</Text>
            <Text style={[styles.time, { color: theme.muted }]}>
              {formatMediaTime(displayedPosition)} / {safeDuration > 0 ? formatMediaTime(safeDuration) : '--:--'}
            </Text>
          </View>
        ) : null}
        <View style={styles.sliderRow}>
          <Slider
            accessibilityLabel="音频进度"
            accessibilityRole="adjustable"
            accessibilityState={{ disabled: sliderDisabled }}
            accessibilityValue={{
              max: Math.round(safeDuration),
              min: 0,
              now: Math.round(displayedPosition),
              text: `${formatMediaTime(displayedPosition)} / ${safeDuration > 0 ? formatMediaTime(safeDuration) : '--:--'}`
            }}
            disabled={sliderDisabled}
            maximumTrackTintColor={theme.lineStrong}
            maximumValue={Math.max(1, safeDuration)}
            minimumTrackTintColor={theme.primary}
            minimumValue={0}
            step={0}
            style={styles.slider}
            testID="forum-content-audio-progress"
            thumbTintColor={sliderDisabled ? theme.muted : theme.primaryStrong}
            value={displayedPosition}
            onSlidingStart={(value) => setDragPosition(value)}
            onValueChange={(value) => {
              if (sliderDisabled) return;
              if (touchPosition.current !== null) setDragPosition(value);
              else onSeek(clampPosition(value));
            }}
            onTouchCancel={() => setDragPosition(null)}
            onSlidingComplete={(value) => {
              if (!sliderDisabled) onSeek(clampPosition(value));
              setDragPosition(null);
            }}
          />
          {!failed ? (
            <Text style={[styles.time, { color: theme.muted }]}>
              {formatMediaTime(displayedPosition)} / {safeDuration > 0 ? formatMediaTime(safeDuration) : '--:--'}
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}

function formatMediaTime(value: number) {
  const seconds = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const styles = StyleSheet.create({
  frame: {
    alignItems: 'center',
    alignSelf: 'stretch',
    borderRadius: readerRadii.surface,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: 8,
    marginBottom: 12,
    marginTop: 8,
    minHeight: 60,
    overflow: 'hidden',
    paddingHorizontal: 10,
    paddingVertical: 6
  },
  playButton: {
    alignItems: 'center',
    borderRadius: readerRadii.pill,
    height: 48,
    justifyContent: 'center',
    width: 48
  },
  playGlyph: {
    alignItems: 'center',
    borderRadius: readerRadii.pill,
    height: 40,
    justifyContent: 'center',
    width: 40
  },
  body: {
    flex: 1,
    justifyContent: 'center',
    minHeight: 48,
    minWidth: 0
  },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'space-between'
  },
  sliderRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 8,
    minWidth: 0
  },
  title: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 18
  },
  time: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
    lineHeight: 17
  },
  slider: {
    flex: 1,
    height: 48,
    marginHorizontal: -4,
    minWidth: 0
  }
});
