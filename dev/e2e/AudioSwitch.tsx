import { File, Paths } from 'expo-file-system';
import { useEffect, useState } from 'react';
import { AppState, Text, View } from 'react-native';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { ManagedTopicContentAudio } from '@/features/topic/media/ManagedTopicContentVideo';
import {
  TopicBodyMediaCoordinatorProvider,
  TopicBodyMediaRowBoundary
} from '@/features/topic/media/TopicBodyMediaCoordinator';
import { createTheme } from '@/ui/theme/tokens';

const theme = createTheme(createEmptyReaderData().settings);
const mediaContext = { contentSource: null, readLane: 'public', sessionIdentity: 'offline-audio' } as const;
const rows = ['a', 'b'];

// Zero-filled signed PCM is silent. Different durations make a real source change visible on the player.
function silence(seconds: number) {
  const sampleRate = 8000;
  const byteRate = sampleRate * 2;
  const dataSize = byteRate * seconds;
  const bytes = new Uint8Array(44 + dataSize);
  const header = new DataView(bytes.buffer);
  const text = new TextEncoder();
  bytes.set(text.encode('RIFF'));
  header.setUint32(4, 36 + dataSize, true);
  bytes.set(text.encode('WAVEfmt '), 8);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, byteRate, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  bytes.set(text.encode('data'), 36);
  header.setUint32(40, dataSize, true);
  return bytes;
}

export function AudioSwitch() {
  const [active, setActive] = useState(AppState.currentState === 'active');
  const [tracks, setTracks] = useState<{ id: string; file: File }[]>();
  useEffect(() => {
    const files = rows.map((id) => {
      const file = new File(Paths.cache, `offline-audio-${id}.wav`);
      file.create({ overwrite: true });
      file.writeSync(silence(id === 'a' ? 30 : 45));
      return { id, file };
    });
    setTracks(files);
    const subscription = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => {
      subscription.remove();
      for (const { file } of files) if (file.exists) file.delete();
    };
  }, []);

  return (
    <View style={{ flex: 1, justifyContent: 'center', backgroundColor: theme.background, padding: 24, gap: 24 }}>
      <Text accessibilityRole="header" style={{ color: theme.ink, fontSize: 22 }}>
        音轨切换
      </Text>
      <Text style={{ color: theme.muted }}>两段音频均为静音。依次播放 A、B、A，再暂停，观察计时变化。</Text>
      <TopicBodyMediaCoordinatorProvider active={active} paused={!active} viewportRowKeys={rows}>
        {tracks?.map(({ id, file }) => (
          <TopicBodyMediaRowBoundary key={id} rowKey={id}>
            <View testID={`audio-track-${id}`} style={{ gap: 8 }}>
              <Text style={{ color: theme.ink }}>音轨 {id.toUpperCase()}</Text>
              <ManagedTopicContentAudio src={file.uri} mediaContext={mediaContext} theme={theme} />
            </View>
          </TopicBodyMediaRowBoundary>
        ))}
      </TopicBodyMediaCoordinatorProvider>
    </View>
  );
}
