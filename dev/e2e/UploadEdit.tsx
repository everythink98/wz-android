import { useRef, useState } from 'react';
import { Button, Text, View } from 'react-native';
import { AppFrame } from '@/app/AppComposition';
import { createAppStyles } from '@/app/styles';
import type { ComposerMode, ComposerSnapshot } from '@/domain/forum/structuredComposer';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { StructuredReplyComposer, type StructuredReplyComposerHandle } from '@/ui/composer/StructuredReplyComposer';
import { ComposerBottomSheet } from '@/ui/sheets/ComposerBottomSheet';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createTheme, resolveReaderStyleSettings } from '@/ui/theme/tokens';

const image =
  '![图](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQCjjxHwAEDAI6OjrOiQAAAABJRU5ErkJggg==)';
const settings = resolveReaderStyleSettings({ ...createEmptyReaderData().settings, theme: 'light' });
const theme = createTheme(settings);
const styles = createAppStyles(theme);

export function UploadEdit({ mode, onClose }: { mode: ComposerMode; onClose: () => void }) {
  const editor = useRef<StructuredReplyComposerHandle>(null);
  const [snapshot, setSnapshot] = useState<ComposerSnapshot>();
  const [uploadId, setUploadId] = useState<string>();
  const [error, setError] = useState('');
  const [initialDocument] = useState(() => ({
    onReady() {
      void editor.current?.requestSnapshot().catch((cause) => setError(String(cause)));
    }
  }));

  async function advance() {
    const handle = editor.current;
    if (!handle) return;
    try {
      if (!uploadId) setUploadId(await handle.beginImageUpload());
      else {
        await handle.finishImageUpload(uploadId, image);
        setUploadId(undefined);
      }
    } catch (cause) {
      setError(String(cause));
    }
  }

  return (
    <ReaderStyleProvider value={{ settings, theme }}>
      <AppFrame styles={styles} dark={theme.dark}>
        <ComposerBottomSheet visible fixedContent presentation="fullscreen" dark={theme.dark} onOpenChange={onClose}>
          {(focusSignal) => (
            <>
              <View style={{ backgroundColor: theme.surface, flexDirection: 'row', alignItems: 'center', padding: 8 }}>
                <View style={{ flex: 1 }}>
                  {snapshot && focusSignal > 0 && (
                    <>
                      <Text style={{ color: theme.ink }}>模式：{snapshot.mode === 'rich' ? '富文本' : '源码'}</Text>
                      <Text style={{ color: theme.ink }}>结果：{snapshot.markdown.replace(image, '[图]')}</Text>
                    </>
                  )}
                  {error ? <Text style={{ color: theme.danger }}>{error}</Text> : null}
                </View>
                <Button title={uploadId ? '完成插图' : '开始插图'} disabled={!snapshot || !!error} onPress={advance} />
              </View>
              <StructuredReplyComposer
                ref={editor}
                intent={{ kind: 'create-topic', site: 'nodeseek', draftId: 'offline' }}
                presentation="fullscreen"
                visible
                actionBusy={false}
                content=""
                initialMode={mode}
                replacementDocument={initialDocument}
                focusSignal={uploadId ? focusSignal + 1 : focusSignal}
                pendingNodeSeekPolls={[]}
                title="离线插图"
                disabledReason="仅供本机编辑"
                onOpenChange={onClose}
                onSnapshot={setSnapshot}
              />
            </>
          )}
        </ComposerBottomSheet>
      </AppFrame>
    </ReaderStyleProvider>
  );
}
