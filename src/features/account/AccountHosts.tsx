import { ManagedWebViewSession } from '@/ui/AppWebView';
import { Modal } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import {
  AccountVerificationPage,
  type AccountVerificationPageProps,
  type VerificationBrowser
} from './components/AccountVerificationPage';
import { memo, useCallback, type RefObject } from 'react';
import type { WebView } from 'react-native-webview';
import type { LoginNavigationHandlers } from '@/domain/session/loginNavigation';
import type { Stage2ResultMessage } from './customLoginScripts';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { MemoizedLinuxDoVerifyModal } from './components/LinuxDoVerifyModal';
import { NodeImageAuthModal } from './components/NodeImageAuthModal';
import { HiddenBrowserHost } from './HiddenBrowserHost';
import { useHiddenBrowserFetchController } from './useHiddenBrowserFetchController';
import { createAccountHostStyles } from './accountHostStyles';
import { NodeSeekLoginHost } from './components/NodeSeekLoginHost';
import { LinuxDoCreditAuthModal } from './components/LinuxDoCreditAuthModal';
import { StoreWebViewModal } from './components/StoreWebViewModal';
import { UnifiedLoginModal } from './components/UnifiedLoginModal';
import { CleanAuthSubmitWebView, type CleanAuthSubmitRequest } from './components/CleanAuthSubmitWebView';
import type { useNodeSeekLoginPanel } from './useNodeSeekLoginPanel';
import type { useLoginClearCommands } from './useLoginClearCommands';
import type { useAccountCredentialController } from './useAccountCredentialController';
import type { useAccountStatusController } from './useAccountStatusController';
import type { CustomLoginController } from './useCustomLoginController';
import type { useNodeImageAuthController } from './useNodeImageAuthController';
import type { useLinuxDoCreditAuthController } from './useLinuxDoCreditAuthController';
import type { useStoreAccess } from './useStoreAccess';
import type { useSessionController } from './useSessionController';
import type { useVerificationController } from './useVerificationController';

const MemoizedLinuxDoCreditAuthModal = memo(LinuxDoCreditAuthModal);
const MemoizedNodeImageAuthModal = memo(NodeImageAuthModal);

type AccountHostsView = {
  recoveryPanel: import('./linuxDoOperation').LinuxDoRecoveryPanel;
  inlineRecovery?: import('@/ui/navigation/LoginWebViewModal').InlineLoginWebView;
  nodeSeekChecking: boolean;
  checkNodeSeekLoginAndRetry: () => unknown;
  hasPendingNodeSeekRecovery: boolean;
  changeNodeSeekLoginPanel: (visible: boolean) => void;
  linuxDoBrowserWebViewRef: RefObject<WebView | null>;
  linuxDoWebViewError: string;
  linuxDoWebViewKey: number;
  linuxDoWebViewRef: RefObject<WebView | null>;
  linuxDoWebViewUserAgent: string;
  commitLinuxDoWebViewUserAgent?: (value: string) => void;
  commitNodeSeekWebViewUserAgent?: (value: string) => void;
  loadingLinuxDoPage: boolean;
  loadingLoginPage: boolean;
  mountLinuxDoWebView: boolean;
  nodeSeekBrowserWebViewRef: RefObject<WebView | null>;
  nodeSeekWebViewUserAgent: string;
  setLoadingLoginPage: (value: boolean) => void;
  showLinuxDoPanel: boolean;
  showLoginPanel: boolean;
  webViewRef: RefObject<WebView | null>;
  yaohuoDocumentRef: RefObject<WebView | null>;
};

export type AccountHostsProps = {
  authSurfaceBlockMessages?: Partial<Record<'nodeseek' | 'linuxdo' | 'yaohuo', string>>;
  nodeSeekLogin: Pick<
    ReturnType<typeof useNodeSeekLoginPanel>,
    'handleLoginMessage' | 'recordNodeSeekLoginWebViewState'
  >;
  loginClear: ReturnType<typeof useLoginClearCommands>;
  blockedMessage: string;
  encryptedDns?: boolean;
  credentials: ReturnType<typeof useAccountCredentialController>;
  openWebLogin: (site: 'linuxdo' | 'nodeseek', fill: boolean) => void;
  customLogin?: CustomLoginController;
  verificationPage?: AccountVerificationPageProps;
  logouts?: {
    request: CleanAuthSubmitRequest;
    onResult: (result: Stage2ResultMessage) => void;
    canSubmit: () => boolean | 'already-sent';
  }[];
  loginNavigation: LoginNavigationHandlers;
  nodeImage: ReturnType<typeof useNodeImageAuthController>;
  linuxDoCredit: ReturnType<typeof useLinuxDoCreditAuthController>;
  storePanel?: ReturnType<typeof useStoreAccess>['panel'];
  session: ReturnType<typeof useSessionController>;
  status: ReturnType<typeof useAccountStatusController>;
  verification: ReturnType<typeof useVerificationController>;
  view: AccountHostsView;
};

export function AccountHosts({
  nodeSeekLogin,
  loginClear,
  authSurfaceBlockMessages = {},
  blockedMessage,
  encryptedDns,
  credentials,
  openWebLogin,
  customLogin,
  verificationPage,
  logouts,
  loginNavigation,
  linuxDoCredit,
  storePanel,
  nodeImage,
  session,
  status,
  verification,
  view
}: AccountHostsProps) {
  const { styles, theme } = useReaderThemeStyles(createAccountHostStyles);
  const accountSessionViewModels = status.accountSessionViewModels;
  const linuxDoBlock = blockedMessage || authSurfaceBlockMessages.linuxdo || '';
  const nodeSeekBlock = blockedMessage || authSurfaceBlockMessages.nodeseek || '';

  const { clearLinuxDoCookie, clearLogin } = loginClear;
  const { retireCredentialFillDocument } = credentials;
  const { changeNodeSeekLoginPanel, checkNodeSeekLoginAndRetry } = view;

  const handleClearLinuxDoCookie = useCallback(() => {
    void clearLinuxDoCookie();
  }, [clearLinuxDoCookie]);
  const handleLinuxDoLoginFormDocumentRetired = useCallback(
    (attempt: number) => retireCredentialFillDocument('linuxdo', attempt),
    [retireCredentialFillDocument]
  );
  const handleRequestLinuxDoCredentialFill = useCallback(() => openWebLogin('linuxdo', true), [openWebLogin]);

  const handleCheckNodeSeekLogin = useCallback(() => {
    void checkNodeSeekLoginAndRetry();
  }, [checkNodeSeekLoginAndRetry]);
  const handleClearNodeSeekLogin = useCallback(() => {
    void clearLogin();
  }, [clearLogin]);
  const handleCloseNodeSeekLogin = useCallback(() => changeNodeSeekLoginPanel(false), [changeNodeSeekLoginPanel]);
  const handleNodeSeekLoginFormDocumentRetired = useCallback(
    (attempt: number) => retireCredentialFillDocument('nodeseek', attempt),
    [retireCredentialFillDocument]
  );
  const handleRequestNodeSeekCredentialFill = useCallback(() => openWebLogin('nodeseek', true), [openWebLogin]);

  const browserMessages = useHiddenBrowserFetchController(session);

  const verificationBrowser = (target?: string): VerificationBrowser => ({
    encryptedDns,
    ...(target === 'yaohuo'
      ? { activeDocumentRef: view.yaohuoDocumentRef }
      : target === 'nodeseek'
        ? { userAgent: view.nodeSeekWebViewUserAgent, commitUserAgent: view.commitNodeSeekWebViewUserAgent }
        : { userAgent: view.linuxDoWebViewUserAgent, commitUserAgent: view.commitLinuxDoWebViewUserAgent })
  });
  const customLoginLinuxDoActive = Boolean(customLogin?.visible && customLogin.site === 'linuxdo');
  const customLoginNodeSeekActive = Boolean(customLogin?.visible && customLogin.site === 'nodeseek');
  const customLoginSessionSummary = customLogin?.site ? accountSessionViewModels[customLogin.site].summaryLabel : '';

  return (
    <ManagedWebViewSession.Provider value={Boolean(encryptedDns)}>
      {customLogin ? (
        <UnifiedLoginModal
          controller={customLogin}
          verificationBrowser={verificationBrowser(customLogin.site ?? undefined)}
          activeDocumentRef={customLogin.site === 'yaohuo' ? view.yaohuoDocumentRef : undefined}
          credentials={credentials}
          sessionSummary={customLoginSessionSummary}
        />
      ) : null}
      {verificationPage && (
        <Modal
          backdropColor={theme.surface}
          visible
          hardwareAccelerated
          animationType="slide"
          statusBarTranslucent
          navigationBarTranslucent
          onRequestClose={verificationPage.onClose}
        >
          <SafeAreaProvider style={styles.webView}>
            <AccountVerificationPage
              {...verificationPage}
              {...verificationBrowser(verificationPage.target)}
              blockMessage={blockedMessage}
            />
          </SafeAreaProvider>
        </Modal>
      )}
      {logouts?.map((logout) => (
        <CleanAuthSubmitWebView
          key={logout.request.attemptId}
          userAgent={verificationBrowser(logout.request.site).userAgent}
          action="logout"
          request={logout.request}
          onResult={logout.onResult}
          canSubmit={logout.canSubmit}
          testID="site-logout-webview"
        />
      ))}
      <MemoizedLinuxDoCreditAuthModal
        key={linuxDoCredit.panel.generation}
        panel={linuxDoCredit.panel}
        styles={styles}
        webViewBlockMessage={linuxDoBlock}
      />
      {storePanel && !linuxDoBlock && (
        <StoreWebViewModal key={storePanel.generation} panel={storePanel} styles={styles} />
      )}
      <HiddenBrowserHost
        blockedMessage={blockedMessage}
        failLinuxDoBrowserFetchById={session.failLinuxDoBrowserFetchById}
        failNodeSeekBrowserFetchById={session.failNodeSeekBrowserFetchById}
        {...browserMessages}
        linuxDoBrowserWebViewRef={view.linuxDoBrowserWebViewRef}
        nodeSeekBrowserWebViewRef={view.nodeSeekBrowserWebViewRef}
        requests={session.hiddenBrowserFetchRequests}
        linuxDoUserAgent={view.linuxDoWebViewUserAgent}
        nodeSeekUserAgent={view.nodeSeekWebViewUserAgent}
        onLinuxDoHttpErrorStatus={session.markLinuxDoBrowserFetchHttpError}
        onNodeSeekHttpErrorStatus={session.markNodeSeekBrowserFetchHttpError}
        onNodeSeekAccountHomeLoaded={session.markNodeSeekAccountHomeLoaded}
      />
      <MemoizedLinuxDoVerifyModal
        key={view.recoveryPanel.openingGeneration}
        encryptedDns={encryptedDns}
        userAgent={view.linuxDoWebViewUserAgent}
        onForumDocument={verification.observeLinuxDoForumDocument}
        onDocumentNavigation={verification.beginLinuxDoDocumentNavigation}
        onVerificationPageEvent={verification.recordLinuxDoVerificationPageEvent}
        recoveryPanel={view.recoveryPanel}
        inlineRecovery={view.inlineRecovery}
        onRetryRecovery={verification.retryLinuxDoRecovery}
        checking={verification.checking}
        credentialAttempt={
          credentials.credentialFillAttempt?.site === 'linuxdo' ? credentials.credentialFillAttempt.attempt : 0
        }
        credentialFillPending={credentials.pendingCredentialFillSite === 'linuxdo'}
        credentialSaved={credentials.credentialSummaries.linuxdo.hasCredential}
        loginFormMode={credentials.credentialLoginSite === 'linuxdo'}
        linuxDoSession={accountSessionViewModels.linuxdo}
        linuxDoWebViewError={view.linuxDoWebViewError}
        linuxDoWebViewKey={view.linuxDoWebViewKey}
        linuxDoWebViewRef={view.linuxDoWebViewRef}
        mountLinuxDoWebView={view.mountLinuxDoWebView}
        loadingLinuxDoPage={view.loadingLinuxDoPage}
        showLinuxDoPanel={view.showLinuxDoPanel && !customLoginLinuxDoActive}
        webViewBlockMessage={linuxDoBlock}
        styles={styles}
        onCheckLinuxDoCookie={verification.checkLinuxDoCookie}
        onClearLinuxDoCookie={handleClearLinuxDoCookie}
        handleLinuxDoNavigation={loginNavigation.linuxdo}
        onHandleLinuxDoMessage={verification.handleLinuxDoMessage}
        onLoginFormDocumentRetired={handleLinuxDoLoginFormDocumentRetired}
        onLoginFormMessage={credentials.handleCredentialLoginFormMessage}
        onRequestCredentialFill={handleRequestLinuxDoCredentialFill}
        onResetLinuxDoWebView={verification.resetLinuxDoWebView}
        onSetLinuxDoWebViewError={verification.setLinuxDoWebViewErrorForSession}
        onSetLoadingLinuxDoPage={verification.setLoadingLinuxDoPageForSession}
        onShowLinuxDoPanelChange={verification.changeLinuxDoPanel}
      />
      <MemoizedNodeImageAuthModal
        userAgent={view.nodeSeekWebViewUserAgent}
        panel={nodeImage.panel}
        styles={styles}
        webViewBlockMessage={nodeSeekBlock}
        onNavigation={loginNavigation.nodeimage}
      />
      <NodeSeekLoginHost
        userAgent={view.nodeSeekWebViewUserAgent}
        recoveryPending={view.hasPendingNodeSeekRecovery}
        checking={view.nodeSeekChecking}
        credentialAttempt={
          credentials.credentialFillAttempt?.site === 'nodeseek' ? credentials.credentialFillAttempt.attempt : 0
        }
        credentialFillPending={credentials.pendingCredentialFillSite === 'nodeseek'}
        credentialSaved={credentials.credentialSummaries.nodeseek.hasCredential}
        loginFormMode={credentials.credentialLoginSite === 'nodeseek'}
        loading={view.loadingLoginPage}
        session={accountSessionViewModels.nodeseek}
        styles={styles}
        visible={view.showLoginPanel && !customLoginNodeSeekActive}
        webViewBlockMessage={nodeSeekBlock}
        webViewRef={view.webViewRef}
        onCheck={handleCheckNodeSeekLogin}
        onClear={handleClearNodeSeekLogin}
        onClose={handleCloseNodeSeekLogin}
        onHandleMessage={nodeSeekLogin.handleLoginMessage}
        onLoginFormDocumentRetired={handleNodeSeekLoginFormDocumentRetired}
        onLoginFormMessage={credentials.handleCredentialLoginFormMessage}
        onNavigation={loginNavigation.nodeseek}
        onRequestCredentialFill={handleRequestNodeSeekCredentialFill}
        onSetLoading={view.setLoadingLoginPage}
        onWebViewState={nodeSeekLogin.recordNodeSeekLoginWebViewState}
      />
    </ManagedWebViewSession.Provider>
  );
}
