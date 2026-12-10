import { Alert, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { ProgressBar } from 'react-native-paper';
import type { UploadProgressEvent } from '@/platform/network/request';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  createUiFontSizer,
  fontFamilyValue,
  textSizeStyle,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';

const labels: Record<UploadProgressEvent['phase'], string> = {
  preparing: '准备上传…',
  sending: '开始上传…',
  uploading: '正在上传…',
  'waiting-response': '等待服务器响应…',
  receiving: '正在读取上传结果…'
};

export function uploadProgressLabel(progress: UploadProgressEvent, preferPhase = false) {
  const { phase, fraction } = progress;
  return fraction === undefined || (preferPhase && phase !== 'uploading')
    ? labels[phase]
    : `已发送 ${Math.floor(fraction * 100)}%`;
}

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  return StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    content: { flex: 1, gap: 6 },
    label: {
      color: theme.ink,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      ...textSizeStyle(createUiFontSizer(settings)(13))
    }
  });
}

export function UploadFeedback({
  progress,
  onCancel,
  style
}: {
  progress?: UploadProgressEvent | null;
  onCancel?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  if (!progress) return null;
  return (
    <View style={[styles.row, style]}>
      <View style={styles.content}>
        <Text accessibilityLiveRegion="polite" style={styles.label}>
          {uploadProgressLabel(progress)}
        </Text>
        <ProgressBar
          accessibilityLabel="上传进度"
          progress={progress.fraction}
          indeterminate={progress.indeterminate}
          color={theme.primary}
        />
      </View>
      {onCancel ? <AppButton variant="ghost" label="取消上传" onPress={onCancel} /> : null}
    </View>
  );
}

function confirmUploadChoice<T>(
  title: string,
  message: string,
  choices: { text: string; value: T }[],
  signal?: AbortSignal
) {
  if (signal?.aborted) return Promise.resolve(undefined);
  const { promise, resolve } = Promise.withResolvers<T | undefined>();
  const cancel = () => resolve(undefined);
  signal?.addEventListener('abort', cancel, { once: true });
  Alert.alert(
    title,
    message,
    [
      { text: '取消', style: 'cancel', onPress: cancel },
      ...choices.map(({ text, value }) => ({ text, onPress: () => resolve(value) }))
    ],
    { cancelable: true, onDismiss: cancel }
  );
  return promise.finally(() => signal?.removeEventListener('abort', cancel));
}

export function confirmUploadRetry(allowBackup = false, signal?: AbortSignal) {
  return confirmUploadChoice<'auto' | 'backup'>(
    '核对上次上传结果',
    '上次上传可能已经创建远端文件。请先核对结果，再决定是否发起一次新上传。',
    [
      { text: '已核对，重新上传', value: 'auto' },
      ...(allowBackup ? [{ text: '改用备用图床', value: 'backup' as const }] : [])
    ],
    signal
  );
}

export async function confirmVideoCompatibility(name: string, signal?: AbortSignal) {
  if (/\.mp4$/i.test(name)) return !signal?.aborted;
  return Boolean(
    await confirmUploadChoice(
      '确认视频格式',
      '非 MP4 视频可能无法在妖火播放。是否继续上传？',
      [{ text: '继续上传', value: true }],
      signal
    )
  );
}
