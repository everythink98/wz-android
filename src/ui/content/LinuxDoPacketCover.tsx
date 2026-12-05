import {
  createContext,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  type Ref
} from 'react';
import { StyleSheet, Text, View, type ViewStyle } from 'react-native';
import { WebView } from 'react-native-webview';
import {
  MAX_PACKET_PNG_CHARACTERS,
  packetCoverDocument,
  type DisplayedPacketCover
} from '@/platform/media/linuxDoPacketDocument';
import { LINUX_DO_PACKET_ORIGIN, linuxDoPacketActivityPath } from '@/domain/forum/linuxDoPacket';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

export const LinuxDoPacketViewer = createContext({ active: true, username: '', revision: 0, scope: '' });
export const LinuxDoPacketRefreshes = createContext<ReadonlyMap<string, number>>(new Map());

export function useLinuxDoPacketRevision(cover: string) {
  const { revision } = useContext(LinuxDoPacketViewer);
  const refreshes = useContext(LinuxDoPacketRefreshes);
  const activity = linuxDoPacketActivityPath(cover);
  return revision + (refreshes.get('/') ?? 0) + (activity ? (refreshes.get(activity) ?? 0) : 0);
}

export function LinuxDoPacketCover({
  cover,
  dimensions,
  exportRef,
  settle
}: {
  cover: string;
  dimensions: ViewStyle;
  exportRef?: Ref<DisplayedPacketCover>;
  settle: (outcome: 'displayed' | 'error') => void;
}) {
  const viewer = useContext(LinuxDoPacketViewer);
  const coverRevision = useLinuxDoPacketRevision(cover);
  const source = useMemo(() => packetCoverDocument(cover, viewer.username), [cover, viewer.username]);
  const webview = useRef<WebView>(null);
  const documentScope = JSON.stringify([cover, viewer.active, coverRevision, viewer.scope, viewer.username]);
  const currentScope = useCommittedRef(documentScope);
  const sequence = useRef(0);
  const pending = useRef<{ command: string; finish: (result?: string) => void } | null>(null);
  useLayoutEffect(() => () => pending.current?.finish(), [documentScope]);
  useImperativeHandle(exportRef, () => {
    return {
      cover,
      readPng: (signal: AbortSignal) =>
        new Promise<string>((resolve, reject) => {
          const failed = () => new Error('当前红包封面无法保存，请重新打开图片后重试。');
          const documentView = webview.current;
          if (!documentView || documentScope !== currentScope.current || signal.aborted || pending.current) {
            reject(failed());
            return;
          }
          const command = `packet-save-${++sequence.current}`;
          const finish = (data?: string) => {
            if (pending.current?.command !== command) return;
            pending.current = null;
            clearTimeout(timeout);
            signal.removeEventListener('abort', cancel);
            if (
              data &&
              data.length <= MAX_PACKET_PNG_CHARACTERS &&
              data.startsWith('data:image/png;base64,iVBORw0KGgo')
            )
              resolve(data);
            else reject(failed());
          };
          const cancel = () => finish();
          const timeout = setTimeout(cancel, 5_000);
          pending.current = { command, finish };
          signal.addEventListener('abort', cancel, { once: true });
          try {
            documentView.postMessage(command);
          } catch {
            cancel();
          }
        })
    };
  }, [cover, currentScope, documentScope]);
  const revision = useRef(coverRevision);
  useEffect(() => {
    if (revision.current !== coverRevision) webview.current?.postMessage('refresh');
    revision.current = coverRevision;
  }, [coverRevision]);
  const failCover = () => {
    pending.current?.finish();
    settle('error');
  };
  return (
    <View testID="topic-image-frame" pointerEvents="none" style={dimensions}>
      {viewer.active ? (
        <WebView
          ref={webview}
          key={JSON.stringify([cover, viewer.username, viewer.scope])}
          testID="linuxdo-packet-cover"
          source={source}
          style={styles.cover}
          containerStyle={styles.cover}
          androidLayerType="hardware"
          originWhitelist={['*']}
          onShouldStartLoadWithRequest={({ url }) =>
            url === source.baseUrl || url === LINUX_DO_PACKET_ORIGIN || url === 'about:blank'
          }
          cacheMode="LOAD_NO_CACHE"
          sharedCookiesEnabled
          thirdPartyCookiesEnabled={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          javaScriptCanOpenWindowsAutomatically={false}
          scrollEnabled={false}
          onMessage={({ nativeEvent }) => {
            if (nativeEvent.data === 'error') failCover();
            else if (nativeEvent.data === 'displayed') settle('displayed');
            else {
              const request = pending.current;
              const prefix = request && request.command + ':';
              if (request && prefix && nativeEvent.data.startsWith(prefix)) {
                request.finish(
                  nativeEvent.data.length <= prefix.length + MAX_PACKET_PNG_CHARACTERS
                    ? nativeEvent.data.slice(prefix.length)
                    : undefined
                );
              }
            }
          }}
          onError={failCover}
          onRenderProcessGone={failCover}
          renderError={() => <Text>红包封面加载失败</Text>}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({ cover: { backgroundColor: 'transparent' } });
