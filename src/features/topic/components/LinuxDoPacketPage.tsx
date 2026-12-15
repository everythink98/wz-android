import { packetFailure } from '../postStyles';
import { transparentBackground } from '@/ui/theme/layout';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ContextType,
  type ReactNode,
  type Ref,
  type SetStateAction
} from 'react';
import { View } from 'react-native';
import { RecoverableEmptyState } from '@/ui/controls/FeedbackStates';
import { LogIn } from 'lucide-react-native';
import { WebView } from 'react-native-webview';
import {
  allowLinuxDoPacketNavigation,
  LINUX_DO_PACKET_ORIGIN,
  linuxDoPacketActivityPath
} from '@/domain/forum/linuxDoPacket';
import { LinuxDoPacketRefreshes, LinuxDoPacketViewer } from '@/ui/content/LinuxDoPacketCover';
import { LoginWebViewAction, LoginWebViewModal } from '@/ui/navigation/LoginWebViewModal';
import { packetSessionDocument } from '@/platform/media/linuxDoPacketDocument';
import type { LinuxDoPacketAuthorization } from '@/domain/session/sessionContracts';

type PageState =
  | 'checking'
  | 'opening'
  | 'open'
  | 'mismatch'
  | 'failed'
  | { phase: 'preparing' | 'connecting'; authorization: LinuxDoPacketAuthorization }
  | {
      phase: 'settling';
      authorization: LinuxDoPacketAuthorization;
      reason: 'success' | 'cancel' | 'initialization-incomplete';
    };
const returnPath = '/?wz_packet_connected=1';
const returnUrl = LINUX_DO_PACKET_ORIGIN + returnPath;
const connectUrl = LINUX_DO_PACKET_ORIGIN + '/api/auth/login?returnTo=' + encodeURIComponent(returnPath);

export type TopicPacketPageHandle = { open: (url: string) => void };

export function TopicPacketPage({
  children,
  focused,
  scope,
  ref,
  viewer,
  ...props
}: Omit<ComponentProps<typeof LinuxDoPacketPage>, 'url' | 'onClose'> & {
  children: ReactNode;
  focused: boolean;
  scope: string;
  ref: Ref<TopicPacketPageHandle>;
  viewer: ContextType<typeof LinuxDoPacketViewer>;
}) {
  const [state, setState] = useState<{
    scope: string;
    page: { url: string } | null;
    refreshes: ReadonlyMap<string, number>;
  }>(() => ({ scope, page: null, refreshes: new Map() }));
  if (state.scope !== scope) setState({ scope, page: null, refreshes: new Map() });
  else if (!focused && state.page) setState({ ...state, page: null });

  useImperativeHandle(ref, () => ({ open: (url) => setState((current) => ({ ...current, page: { url } })) }), []);

  const page = state.page;
  return (
    <LinuxDoPacketViewer.Provider value={viewer}>
      <LinuxDoPacketRefreshes.Provider value={state.refreshes}>
        {children}
        {page ? (
          <LinuxDoPacketPage
            {...props}
            key={JSON.stringify([page.url, props.username, scope])}
            url={page.url}
            onClose={() => {
              const activity = linuxDoPacketActivityPath(page.url) ?? '/';
              setState((current) => {
                if (current.page !== page) return current;
                const refreshes = new Map(current.refreshes);
                refreshes.set(activity, (refreshes.get(activity) ?? 0) + 1);
                return { ...current, page: null, refreshes };
              });
            }}
          />
        ) : null}
      </LinuxDoPacketRefreshes.Provider>
    </LinuxDoPacketViewer.Provider>
  );
}

export function LinuxDoPacketPage({
  url,
  username,
  blockMessage,
  getUserAgent,
  beginAuthorization,
  onClose
}: {
  url: string;
  username: string;
  blockMessage: string;
  getUserAgent?: () => string;
  beginAuthorization?: () => LinuxDoPacketAuthorization | null;
  onClose: () => void;
}) {
  const [page, renderPage] = useState<PageState>('checking');
  const currentPage = useRef<PageState>('checking');
  const setState = useCallback((update: SetStateAction<PageState>) => {
    const next = typeof update === 'function' ? update(currentPage.current) : update;
    currentPage.current = next;
    renderPage(next);
  }, []);
  const state = typeof page === 'string' ? page : page.phase;
  const authorization = typeof page === 'object' ? page.authorization : null;
  const session = useMemo(() => packetSessionDocument(username), [username]);
  const checking = state === 'checking';
  const loading = !blockMessage && (checking || state === 'opening' || state === 'preparing' || state === 'settling');
  const [failure, setFailure] = useState('红包页加载失败，请重试。');
  useLayoutEffect(() => {
    if (!authorization) return;
    const revoked = () => {
      const current = currentPage.current;
      if (typeof current === 'string' || current.authorization !== authorization || current.phase === 'settling')
        return;
      setFailure('论坛账号或授权页面已变化，请重新核对。');
      setState('failed');
    };
    return authorization.onRevoked(revoked);
  }, [authorization, setState]);
  useLayoutEffect(
    () => () => {
      const current = currentPage.current;
      if (typeof current !== 'string' && current.authorization.isActive())
        void current.authorization.close('navigation-away');
    },
    []
  );
  useLayoutEffect(() => {
    if (state !== 'connecting' || !authorization || blockMessage) return;
    authorization.observeMount(true);
    return () => authorization.observeMount(false);
  }, [authorization, blockMessage, state]);
  useEffect(() => {
    if (typeof page === 'string') return;
    if (blockMessage && page.phase !== 'settling') {
      setState({ phase: 'settling', authorization: page.authorization, reason: 'cancel' });
      return;
    }
    if (page.phase === 'preparing') {
      void page.authorization.ready.then(
        () => {
          if (page.authorization.isActive())
            setState((current) => (current === page ? { ...page, phase: 'connecting' } : current));
        },
        () => {
          setFailure('未能准备论坛登录交接，请重试。');
          setState((current) =>
            current === page
              ? { phase: 'settling', authorization: page.authorization, reason: 'initialization-incomplete' }
              : current
          );
        }
      );
    } else if (page.phase === 'settling') {
      void page.authorization.close(page.reason).then((sameOwner) => {
        setState((current) =>
          current === page ? (page.reason === 'success' && sameOwner ? 'checking' : 'failed') : current
        );
      });
    }
  }, [blockMessage, page, setState]);
  const connect = () => {
    if (currentPage.current !== 'mismatch' && currentPage.current !== 'opening' && currentPage.current !== 'open')
      return;
    const receipt = beginAuthorization?.();
    if (!receipt) {
      setFailure('无法确认当前论坛账号，请先在「我的」核对登录。');
      setState('failed');
      return;
    }
    setState({ phase: 'preparing', authorization: receipt });
  };
  const mismatchMessage = username
    ? '红包站已登录其他账号。请用当前 LINUX DO 账号重新连接。'
    : '请先在「我的」登录领取红包时使用的 LINUX DO 账号。';
  const onReturned = (value: string) => {
    if (
      typeof page === 'string' ||
      page.phase !== 'connecting' ||
      !value.startsWith(LINUX_DO_PACKET_ORIGIN + '/') ||
      value.startsWith(LINUX_DO_PACKET_ORIGIN + '/api/auth/')
    )
      return false;
    setFailure(value === returnUrl ? '论坛账号未能核对或已变化，请重试。' : '账号连接未完成，请重试。');
    setState({
      phase: 'settling',
      authorization: page.authorization,
      reason: value === returnUrl ? 'success' : 'cancel'
    });
    return true;
  };
  const failPage = (message: string) => {
    setFailure(message);
    setState(authorization ? { phase: 'settling', authorization, reason: 'cancel' } : 'failed');
  };
  return (
    <LoginWebViewModal
      visible
      title="红包站"
      subtitle="使用领取时的 LINUX DO 账号登录，关闭后封面会刷新。"
      showContentWhileLoading
      loading={loading}
      loadingText={
        checking
          ? '正在核对红包站账号…'
          : state === 'preparing' || state === 'settling'
            ? '正在核对论坛登录…'
            : '正在打开红包页…'
      }
      error={blockMessage || (state === 'mismatch' ? mismatchMessage : '')}
      onClose={onClose}
      primaryAction={
        state === 'mismatch' && username && !blockMessage ? (
          <LoginWebViewAction icon={LogIn} primary label="连接当前账号" onPress={connect} />
        ) : undefined
      }
    >
      {!blockMessage && state === 'failed' ? (
        <View style={packetFailure}>
          <RecoverableEmptyState message={failure} actionLabel="重新加载" onAction={() => setState('checking')} />
        </View>
      ) : null}
      {!blockMessage && (checking || state === 'opening' || state === 'open' || state === 'connecting') ? (
        <WebView<unknown>
          userAgent={getUserAgent?.() || undefined}
          style={transparentBackground}
          containerStyle={{ backgroundColor: 'transparent', opacity: loading ? 0 : 1 }}
          importantForAccessibility={loading ? 'no-hide-descendants' : 'auto'}
          testID={checking ? 'linuxdo-packet-session' : 'linuxdo-packet-page'}
          source={checking ? session : { uri: state === 'connecting' ? connectUrl : url }}
          originWhitelist={['*']}
          onShouldStartLoadWithRequest={(request) => {
            if (checking)
              return (
                request.url === session.baseUrl ||
                request.url === LINUX_DO_PACKET_ORIGIN ||
                request.url === 'about:blank'
              );
            if (request.isTopFrame !== false && onReturned(request.url)) return false;
            if (
              (state === 'open' || state === 'opening') &&
              (request.url.split('?')[0] === LINUX_DO_PACKET_ORIGIN + '/api/auth/login' ||
                (allowLinuxDoPacketNavigation(request.url) && !request.url.startsWith(LINUX_DO_PACKET_ORIGIN + '/')))
            ) {
              if (request.isTopFrame !== false) connect();
              return false;
            }
            return (
              allowLinuxDoPacketNavigation(request.url) ||
              (request.isTopFrame === false && request.url.startsWith('https://challenges.cloudflare.com/'))
            );
          }}
          onNavigationStateChange={
            state === 'connecting'
              ? (event) => {
                  onReturned(event.url);
                }
              : undefined
          }
          onMessage={
            checking
              ? ({ nativeEvent }) => {
                  if (
                    nativeEvent.url !== LINUX_DO_PACKET_ORIGIN &&
                    nativeEvent.url !== session.baseUrl &&
                    nativeEvent.url !== 'about:blank'
                  )
                    return;
                  const status = nativeEvent.data;
                  if (status === 'matching' || status === 'anonymous') setState('opening');
                  else if (status === 'mismatch') setState('mismatch');
                  else if (status === 'error' || /^http:[45]\d{2}$/.test(status)) {
                    setFailure(
                      status === 'error'
                        ? '暂时无法核对红包站账号，请重试。'
                        : `红包站账号核对失败（HTTP ${status.slice(5)}），请稍后重试。`
                    );
                    setState('failed');
                  }
                }
              : undefined
          }
          sharedCookiesEnabled
          thirdPartyCookiesEnabled={false}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          mixedContentMode="never"
          javaScriptCanOpenWindowsAutomatically={false}
          setSupportMultipleWindows={false}
          onLoad={({ nativeEvent }) => {
            if (
              state === 'opening' &&
              nativeEvent.url !== session.baseUrl &&
              allowLinuxDoPacketNavigation(nativeEvent.url)
            )
              setState('open');
          }}
          onError={() => failPage('红包页加载失败，请重试。')}
          onRenderProcessGone={() => failPage('网页进程已停止，请重新加载红包页。')}
        />
      ) : null}
    </LoginWebViewModal>
  );
}
