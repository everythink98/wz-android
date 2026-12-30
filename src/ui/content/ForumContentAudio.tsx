import { ActivityIndicator } from 'react-native-paper';
import Slider from '@react-native-community/slider';
import { useLayoutEffect, useRef, useState } from 'react';
import { Platform, Pressable, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { Pause, Play, RotateCcw } from 'lucide-react-native';
import { type ReaderTheme } from '@/ui/theme/tokens';
import { audioStyles as styles } from './styles';

type ForumContentAudioStatus = 'error' | 'idle' | 'loading' | 'buffering' | 'ready';
const AUDIO_FAILURE_LABEL = '音频加载失败';

export function ForumContentAudio({
  bufferedPosition = 0,
  boundarySpacing,
  duration,
  playWhenReady,
  position,
  status,
  theme,
  onPause,
  onPlay,
  onRetry,
  onSeek
}: {
  bufferedPosition?: number;
  boundarySpacing?: StyleProp<ViewStyle>;
  duration: number;
  playWhenReady: boolean;
  position: number;
  status: ForumContentAudioStatus;
  theme: ReaderTheme;
  onPause: () => void;
  onPlay: () => void;
  onRetry?: () => void;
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
  const waitingForLoad = loading && !playWhenReady;
  const sliderDisabled = loading || failed || safeDuration <= 0;
  useLayoutEffect(() => {
    if (sliderDisabled) {
      touchPosition.current = null;
      renderDragPosition(null);
    }
  }, [sliderDisabled]);
  const clampPosition = (value: number) =>
    Math.min(safeDuration || Number.POSITIVE_INFINITY, Math.max(0, Number.isFinite(value) ? value : 0));
  const displayedPosition = clampPosition((sliderDisabled ? null : dragPosition) ?? position);
  const bufferedThrough = safeDuration > 0 ? clampPosition(bufferedPosition) : 0;
  const buffering = status === 'buffering' && playWhenReady;
  const timeText = `${formatMediaTime(displayedPosition)} / ${safeDuration > 0 ? formatMediaTime(safeDuration) : '--:--'}`;
  const buttonLabel = failed ? `${AUDIO_FAILURE_LABEL}，点按重试` : playWhenReady ? '暂停音频' : '播放音频';

  if (failed && !onRetry) {
    return (
      <View
        style={[styles.frame, { backgroundColor: theme.surface2, borderColor: theme.line }, boundarySpacing]}
        testID="forum-content-audio-frame"
      >
        <Text style={[styles.title, { color: theme.danger }]}>{AUDIO_FAILURE_LABEL}</Text>
      </View>
    );
  }

  return (
    <View
      style={[styles.frame, { backgroundColor: theme.surface2, borderColor: theme.line }, boundarySpacing]}
      testID="forum-content-audio-frame"
    >
      <Pressable
        accessibilityLabel={buttonLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: waitingForLoad, busy: loading }}
        disabled={waitingForLoad}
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
          {waitingForLoad ? (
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
            <Text style={[styles.title, { color: theme.danger }]}>{AUDIO_FAILURE_LABEL}</Text>
            <Text style={[styles.time, { color: theme.muted }]}>{timeText}</Text>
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
              text:
                bufferedThrough > displayedPosition
                  ? `${timeText}，已缓冲到 ${formatMediaTime(bufferedThrough)}`
                  : timeText
            }}
            disabled={sliderDisabled}
            maximumTrackTintColor={theme.lineStrong}
            maximumValue={safeDuration || 1}
            minimumTrackTintColor={theme.primary}
            minimumValue={0}
            {...(Platform.OS === 'android' && {
              secondaryProgressFraction: bufferedThrough / (safeDuration || 1),
              secondaryTrackTintColor: theme.muted
            })}
            step={0}
            style={styles.slider}
            testID="forum-content-audio-progress"
            thumbTintColor={sliderDisabled ? theme.muted : theme.primaryStrong}
            value={displayedPosition}
            onSlidingStart={(value) => {
              if (!sliderDisabled) setDragPosition(value);
            }}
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
            <View style={styles.timeColumn}>
              <Text style={[styles.time, { color: theme.muted }]}>{timeText}</Text>
              {loading || buffering ? (
                <View style={styles.statusRow} accessibilityLiveRegion="polite">
                  {buffering ? <ActivityIndicator size={11} color={theme.primary} /> : null}
                  <Text style={[styles.time, { color: theme.muted }]}>{loading ? '加载中' : '缓冲中'}</Text>
                </View>
              ) : null}
            </View>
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
