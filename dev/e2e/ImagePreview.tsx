import { useRef, useState } from 'react';
import { Image, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { ImagePreviewModal } from '@/ui/media/ImagePreviewModal';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createTheme, resolveReaderStyleSettings } from '@/ui/theme/tokens';

const settings = resolveReaderStyleSettings(createEmptyReaderData().settings);
const theme = createTheme(settings);
// Single-pixel PNGs in teal, blue, purple and red give each request a distinct identity.
const items = [
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWNgKCv5DwADTgHqjYT/UgAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWMQV1rxHwADFgHh8WkNvAAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWPo0Jz9HwAE1QJMBtsUpQAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWPYJKPzHwAEeAH6cW+1zgAAAABJRU5ErkJggg=='
].map((png, i) => {
  const uri = 'data:image/png;base64,' + png;
  return { displayUri: uri, originalUri: uri, alt: String(i + 1) };
});

// Reuse one native view to check both directions of the Fabric bridge on a source change.
function ImageLoadReceipts() {
  const [receipts, setReceipts] = useState<string[]>([]);
  const item = items[receipts.length];
  return (
    <>
      {receipts.length < 2 && (
        <Image
          style={{ width: 24, height: 24 }}
          source={{ uri: item.originalUri }}
          requestGeneration={item.alt}
          onLoad={({ nativeEvent }) => {
            const received = nativeEvent.requestGeneration ?? '缺失';
            setReceipts((previous) => [...previous, received]);
          }}
        />
      )}
      <Text style={{ color: theme.ink }}>{`图片加载回执 ${receipts.join(' → ')}`}</Text>
    </>
  );
}

export function ImagePreview() {
  const shown = useRef<string[]>([]);
  const [result, setResult] = useState<string>();
  if (result !== undefined) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', backgroundColor: theme.background, padding: 24 }}>
        <Text style={{ color: theme.ink }}>{`已显示 ${result}`}</Text>
        <ImageLoadReceipts />
      </View>
    );
  }
  return (
    <SafeAreaProvider>
      <ReaderStyleProvider value={{ settings, theme }}>
        <ImagePreviewModal
          preview={{ contentSource: null, items, index: 0 }}
          onVisibleImageChange={(item) => {
            if (item?.alt && item.alt !== shown.current.at(-1)) shown.current.push(item.alt);
          }}
          onClose={() => setResult(shown.current.join(' → '))}
        />
      </ReaderStyleProvider>
    </SafeAreaProvider>
  );
}
