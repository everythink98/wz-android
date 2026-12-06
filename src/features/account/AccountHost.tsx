import { useLayoutEffect, useRef, type RefObject } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { type InlineLoginWebView, LoginWebViewModal } from '@/ui/navigation/LoginWebViewModal';
import type { LoginNavigationRequest } from '@/domain/session/loginNavigation';
import { MemoizedLinuxDoVerifyModal } from './components/LinuxDoVerifyModal';
import type { SiteSessionViewModel } from '@/domain/session/siteSessionState';
import type { NodeImageAuthDocument } from './useNodeImageAuthController';
import type { AccountHostStyles } from './accountHostStyles';
import type { LoginFormMessageHandler } from './credentialFillSession';
import type {
  LinuxDoForumDocumentEvent,
  LinuxDoRecoveryPanel,
  LinuxDoVerificationPageEvent
} from './useVerificationController';

export function AccountHost({
  onLinuxDoForumDocument,
  onLinuxDoDocumentNavigation,
  onLinuxDoVerificationPageEvent,
  recoveryPanel,
  inlineRecovery,
  retryLinuxDoRecovery,
  checking,
  credentialFillAttempt,
  credentialFillPending,
  handleLinuxDoMessage,
  handleLinuxDoNavigation,
  linuxDoCredentialSaved,
  linuxDoLoginFormMode,
  linuxDoSession,
  linuxDoWebViewError,
  linuxDoWebViewKey,
  linuxDoWebViewRef,
  loadingLinuxDoPage,
  loadingNodeImageAuthPage,
  mountLinuxDoWebView,
  nodeImageAuthDocument,
  nodeImageAuthError,
  nodeImageWebViewBlockMessage,
  nodeImageAuthWebViewRef,
  resetLinuxDoWebView,
  checkLinuxDoCookie,
  clearLinuxDoCookie,
  handleNodeImageAuthMessage,
  handleNodeImageAuthNavigation,
  handleCredentialLoginFormMessage,
  onLinuxDoLoginFormDocumentRetired,
  setLinuxDoWebViewErrorForSession,
  setLoadingLinuxDoPageForSession,
  setLoadingNodeImageAuthPage,
  setNodeImageAuthError,
  showNodeImageAuthPanel,
  showLinuxDoPanel,
  changeLinuxDoPanel,
  requestLinuxDoCredentialFill,
  closeNodeImageAuthPanel,
  styles,
  webViewBlockMessage
}: {
  onLinuxDoForumDocument?: (webViewKey: number, event: LinuxDoForumDocumentEvent) => void;
  onLinuxDoDocumentNavigation?: (webViewKey: number, nextUrl?: string) => void;
  onLinuxDoVerificationPageEvent?: (event: LinuxDoVerificationPageEvent, webViewKey: number) => void;
  recoveryPanel?: LinuxDoRecoveryPanel;
  inlineRecovery?: InlineLoginWebView;
  retryLinuxDoRecovery?: () => void;
  checking: boolean;
  credentialFillAttempt: number;
  credentialFillPending: boolean;
  handleLinuxDoMessage: (event: WebViewMessageEvent, webViewKey?: number) => void;
  handleLinuxDoNavigation: (request: LoginNavigationRequest) => boolean;
  linuxDoCredentialSaved: boolean;
  linuxDoLoginFormMode: boolean;
  linuxDoSession: SiteSessionViewModel;
  linuxDoWebViewError: string;
  linuxDoWebViewKey: number;
  linuxDoWebViewRef: RefObject<WebView | null>;
  loadingLinuxDoPage: boolean;
  loadingNodeImageAuthPage: boolean;
  mountLinuxDoWebView: boolean;
  nodeImageAuthDocument: NodeImageAuthDocument | null;
  nodeImageAuthError: string;
  nodeImageWebViewBlockMessage: string;
  nodeImageAuthWebViewRef: RefObject<WebView | null>;
  resetLinuxDoWebView: () => void;
  checkLinuxDoCookie: () => void;
  clearLinuxDoCookie: () => void;
  handleNodeImageAuthMessage: (event: WebViewMessageEvent) => void;
  handleNodeImageAuthNavigation: (request: LoginNavigationRequest) => boolean;
  handleCredentialLoginFormMessage: LoginFormMessageHandler;
  onLinuxDoLoginFormDocumentRetired?: (attempt: number) => void;
  setLinuxDoWebViewErrorForSession: (value: string, webViewKey?: number, credentialAttempt?: number) => void;
  setLoadingLinuxDoPageForSession: (value: boolean, webViewKey?: number) => void;
  setLoadingNodeImageAuthPage: (value: boolean) => void;
  setNodeImageAuthError: (value: string) => void;
  showNodeImageAuthPanel: boolean;
  showLinuxDoPanel: boolean;
  changeLinuxDoPanel: (value: boolean) => void;
  requestLinuxDoCredentialFill: () => void;
  closeNodeImageAuthPanel: () => void;
  styles: AccountHostStyles;
  webViewBlockMessage: string;
}) {
  const nodeImageKey = showNodeImageAuthPanel && !nodeImageWebViewBlockMessage ? nodeImageAuthDocument?.key : undefined;
  const frame = useRef({ key: nodeImageKey, url: '', started: false, failed: false });
  useLayoutEffect(() => {
    frame.current = { key: nodeImageKey, url: '', started: false, failed: false };
  }, [nodeImageKey]);
  const activeNodeImageFrame = () => {
    const current = frame.current;
    return nodeImageKey && current.key === nodeImageKey ? current : undefined;
  };
  return (
    <>
      <MemoizedLinuxDoVerifyModal
        onForumDocument={onLinuxDoForumDocument}
        onDocumentNavigation={onLinuxDoDocumentNavigation}
        onVerificationPageEvent={onLinuxDoVerificationPageEvent}
        recoveryPanel={recoveryPanel}
        inlineRecovery={inlineRecovery}
        onRetryRecovery={retryLinuxDoRecovery}
        checking={checking}
        credentialAttempt={credentialFillAttempt}
        credentialFillPending={credentialFillPending}
        credentialSaved={linuxDoCredentialSaved}
        loginFormMode={linuxDoLoginFormMode}
        linuxDoSession={linuxDoSession}
        linuxDoWebViewError={linuxDoWebViewError}
        linuxDoWebViewKey={linuxDoWebViewKey}
        linuxDoWebViewRef={linuxDoWebViewRef}
        mountLinuxDoWebView={mountLinuxDoWebView}
        loadingLinuxDoPage={loadingLinuxDoPage}
        showLinuxDoPanel={showLinuxDoPanel}
        webViewBlockMessage={webViewBlockMessage}
        styles={styles}
        onCheckLinuxDoCookie={checkLinuxDoCookie}
        onClearLinuxDoCookie={clearLinuxDoCookie}
        handleLinuxDoNavigation={handleLinuxDoNavigation}
        onHandleLinuxDoMessage={handleLinuxDoMessage}
        onLoginFormDocumentRetired={onLinuxDoLoginFormDocumentRetired}
        onLoginFormMessage={handleCredentialLoginFormMessage}
        onRequestCredentialFill={requestLinuxDoCredentialFill}
        onResetLinuxDoWebView={resetLinuxDoWebView}
        onSetLinuxDoWebViewError={setLinuxDoWebViewErrorForSession}
        onSetLoadingLinuxDoPage={setLoadingLinuxDoPageForSession}
        onShowLinuxDoPanelChange={changeLinuxDoPanel}
      />
      <LoginWebViewModal
        visible={showNodeImageAuthPanel}
        title="NodeImage 授权"
        loading={!nodeImageWebViewBlockMessage && loadingNodeImageAuthPage}
        loadingText="正在打开 NodeImage..."
        error={nodeImageWebViewBlockMessage || nodeImageAuthError}
        onClose={closeNodeImageAuthPanel}
      >
        {showNodeImageAuthPanel && nodeImageAuthDocument && !nodeImageWebViewBlockMessage ? (
          <>
            <WebView
              style={styles.webView}
              key={nodeImageAuthDocument.key}
              ref={nodeImageAuthWebViewRef}
              source={{ uri: nodeImageAuthDocument.url }}
              injectedJavaScript={nodeImageAuthDocument.injectedJavaScript}
              javaScriptCanOpenWindowsAutomatically={false}
              sharedCookiesEnabled
              thirdPartyCookiesEnabled
              setSupportMultipleWindows={false}
              onMainFrameLoadStart={({ nativeEvent }) => {
                const nodeImageFrame = activeNodeImageFrame();
                if (!nodeImageFrame) return;
                const url = nativeEvent.url.split('#', 1)[0];
                const earlyFailure =
                  !nodeImageFrame.started &&
                  nodeImageFrame.failed &&
                  (!nodeImageFrame.url || nodeImageFrame.url === url);
                nodeImageFrame.started = true;
                nodeImageFrame.url = url;
                if (earlyFailure) return;
                nodeImageFrame.failed = false;
                setNodeImageAuthError('');
                setLoadingNodeImageAuthPage(true);
              }}
              onLoadEnd={({ nativeEvent }) => {
                const nodeImageFrame = activeNodeImageFrame();
                if (
                  !nodeImageFrame ||
                  (nodeImageFrame.url && nativeEvent.url && nodeImageFrame.url !== nativeEvent.url.split('#', 1)[0])
                )
                  return;
                setLoadingNodeImageAuthPage(false);
              }}
              onMessage={handleNodeImageAuthMessage}
              onError={(event) => {
                const nodeImageFrame = activeNodeImageFrame();
                if (!nodeImageFrame) return;
                const url = event.nativeEvent.url?.split('#', 1)[0];
                if (url && nodeImageFrame.url && nodeImageFrame.url !== url) return;
                nodeImageFrame.url = url || nodeImageFrame.url;
                nodeImageFrame.failed = true;
                setLoadingNodeImageAuthPage(false);
                setNodeImageAuthError(
                  `NodeImage 页面加载失败：${event.nativeEvent.description || '请检查网络后关闭重试。'}`
                );
              }}
              renderError={() => <View style={styles.webViewErrorPlaceholder} />}
              onRenderProcessGone={() => {
                if (!activeNodeImageFrame()) return;
                setLoadingNodeImageAuthPage(false);
                setNodeImageAuthError('NodeImage 授权页面已停止，请关闭后重试。');
              }}
              onShouldStartLoadWithRequest={handleNodeImageAuthNavigation}
            />
            <View
              testID="nodeimage-auth-touch-shield"
              accessible={false}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              pointerEvents="auto"
              style={StyleSheet.absoluteFill}
              onStartShouldSetResponder={() => true}
            />
          </>
        ) : null}
      </LoginWebViewModal>
    </>
  );
}
