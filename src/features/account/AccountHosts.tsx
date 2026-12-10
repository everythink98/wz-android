import { useCallback, useMemo, type RefObject } from 'react';
import type { WebView, WebViewMessageEvent } from 'react-native-webview';
import type { LoginNavigationRequest } from '@/domain/session/loginNavigation';
import type { Stage2ResultMessage } from '@/platform/network/customLoginScripts';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { AccountHost } from './AccountHost';
import { HiddenBrowserHost } from './HiddenBrowserHost';
import { createAccountHostStyles } from './accountHostStyles';
import { SiteLoginHost } from './components/SiteLoginHost';
import { LinuxDoCreditAuthModal } from './components/LinuxDoCreditAuthModal';
import { UnifiedLoginModal } from './components/UnifiedLoginModal';
import { CleanAuthSubmitWebView, type CleanAuthSubmitRequest } from './components/CleanAuthSubmitWebView';
import type { useAccountController } from './useAccountController';
import type { useAccountCredentialController } from './useAccountCredentialController';
import type { useAccountStatusController } from './useAccountStatusController';
import type { CustomLoginController } from './useCustomLoginController';
import type { useNodeImageAuthController } from './useNodeImageAuthController';
import type { useLinuxDoCreditAuthController } from './useLinuxDoCreditAuthController';
import type { useSessionController } from './useSessionController';
import type { useVerificationController } from './useVerificationController';

type AccountHostsView = {
  recoveryPanel: import('./useVerificationController').LinuxDoRecoveryPanel;
  inlineRecovery?: import('@/ui/navigation/LoginWebViewModal').InlineLoginWebView;
  checking: boolean;
  checkNodeSeekLoginAndRetry: () => unknown;
  checkYaohuoLoginAndClose: () => unknown;
  hasPendingNodeSeekRecovery: boolean;
  changeNodeSeekLoginPanel: (visible: boolean) => void;
  changeYaohuoLoginPanel: (visible: boolean) => void;
  handleLinuxDoBrowserFetchMessage: (event: WebViewMessageEvent) => void;
  handleNodeSeekBrowserFetchMessage: (event: WebViewMessageEvent) => void;
  linuxDoBrowserWebViewRef: RefObject<WebView | null>;
  linuxDoWebViewError: string;
  linuxDoWebViewKey: number;
  linuxDoWebViewRef: RefObject<WebView | null>;
  linuxDoWebViewUserAgent: string;
  loadingLinuxDoPage: boolean;
  loadingLoginPage: boolean;
  loadingYaohuoLoginPage: boolean;
  mountLinuxDoWebView: boolean;
  nodeSeekBrowserWebViewRef: RefObject<WebView | null>;
  nodeSeekWebViewUserAgent: string;
  setLoadingLoginPage: (value: boolean) => void;
  setLoadingYaohuoLoginPage: (value: boolean) => void;
  showLinuxDoPanel: boolean;
  showLoginPanel: boolean;
  showYaohuoLoginPanel: boolean;
  webViewRef: RefObject<WebView | null>;
  yaohuoLoginPrompt: string;
  yaohuoWebViewRef: RefObject<WebView | null>;
};

export type AccountHostsProps = {
  authSurfaceBlockMessages?: Partial<Record<'nodeseek' | 'linuxdo' | 'yaohuo', string>>;
  account: ReturnType<typeof useAccountController>;
  blockedMessage: string;
  credentials: ReturnType<typeof useAccountCredentialController>;
  customLogin?: CustomLoginController;
  logout?: {
    request: CleanAuthSubmitRequest;
    onResult: (result: Stage2ResultMessage) => void;
    canSubmit: () => boolean;
  };
  loginNavigation: Record<
    'linuxdo' | 'nodeimage' | 'nodeseek' | 'yaohuo',
    (request: LoginNavigationRequest) => boolean
  > & {
    linuxdoOAuth?: (request: LoginNavigationRequest) => boolean;
  };
  nodeImage: ReturnType<typeof useNodeImageAuthController>;
  linuxDoCredit: ReturnType<typeof useLinuxDoCreditAuthController>;
  session: ReturnType<typeof useSessionController>;
  status: ReturnType<typeof useAccountStatusController>;
  verification: ReturnType<typeof useVerificationController>;
  view: AccountHostsView;
};

export function AccountHosts({
  account,
  authSurfaceBlockMessages = {},
  blockedMessage,
  credentials,
  customLogin,
  logout,
  loginNavigation,
  linuxDoCredit,
  nodeImage,
  session,
  status,
  verification,
  view
}: AccountHostsProps) {
  const { styles } = useReaderThemeStyles(createAccountHostStyles);
  const accountSessionViewModels = status.accountSessionViewModels;
  const authBlock = (source: 'nodeseek' | 'linuxdo' | 'yaohuo') =>
    blockedMessage || authSurfaceBlockMessages[source] || '';

  const { clearLinuxDoCookie, clearLogin, clearYaohuoLogin } = account;
  const { openAccountLogin, retireCredentialFillDocument } = credentials;
  const { changeNodeSeekLoginPanel, changeYaohuoLoginPanel, checkNodeSeekLoginAndRetry, checkYaohuoLoginAndClose } =
    view;

  const handleClearLinuxDoCookie = useCallback(() => {
    void clearLinuxDoCookie();
  }, [clearLinuxDoCookie]);
  const handleLinuxDoLoginFormDocumentRetired = useCallback(
    (attempt: number) => retireCredentialFillDocument('linuxdo', attempt),
    [retireCredentialFillDocument]
  );
  const handleRequestLinuxDoCredentialFill = useCallback(() => openAccountLogin('linuxdo', true), [openAccountLogin]);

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
  const handleRequestNodeSeekCredentialFill = useCallback(() => openAccountLogin('nodeseek', true), [openAccountLogin]);

  const handleCheckYaohuoLogin = useCallback(() => {
    void checkYaohuoLoginAndClose();
  }, [checkYaohuoLoginAndClose]);
  const handleClearYaohuoLogin = useCallback(() => {
    void clearYaohuoLogin();
  }, [clearYaohuoLogin]);
  const handleCloseYaohuoLogin = useCallback(() => changeYaohuoLoginPanel(false), [changeYaohuoLoginPanel]);
  const handleYaohuoLoginFormDocumentRetired = useCallback(
    (attempt: number) => retireCredentialFillDocument('yaohuo', attempt),
    [retireCredentialFillDocument]
  );
  const handleRequestYaohuoCredentialFill = useCallback(() => openAccountLogin('yaohuo', true), [openAccountLogin]);

  const hiddenBrowserState = useMemo(
    () => ({
      linuxDo: {
        request: session.hiddenBrowserFetchRequests.linuxDo,
        userAgent: view.linuxDoWebViewUserAgent
      },
      nodeSeek: {
        request: session.hiddenBrowserFetchRequests.nodeSeek,
        userAgent: view.nodeSeekWebViewUserAgent
      }
    }),
    [
      session.hiddenBrowserFetchRequests.linuxDo,
      session.hiddenBrowserFetchRequests.nodeSeek,
      view.linuxDoWebViewUserAgent,
      view.nodeSeekWebViewUserAgent
    ]
  );

  const customLoginLinuxDoActive = Boolean(customLogin?.visible && customLogin.site === 'linuxdo');
  const customLoginNodeSeekActive = Boolean(customLogin?.visible && customLogin.site === 'nodeseek');
  const customLoginYaohuoActive = Boolean(customLogin?.visible && customLogin.site === 'yaohuo');
  const customLoginSessionSummary = customLogin?.site ? accountSessionViewModels[customLogin.site].summaryLabel : '';

  return (
    <>
      {customLogin ? (
        <UnifiedLoginModal
          controller={customLogin}
          credentials={credentials}
          sessionSummary={customLoginSessionSummary}
        />
      ) : null}
      {logout ? (
        <CleanAuthSubmitWebView
          request={logout.request}
          onResult={logout.onResult}
          canSubmit={logout.canSubmit}
          testID="site-logout-webview"
        />
      ) : null}
      <LinuxDoCreditAuthModal
        key={linuxDoCredit.panel.generation}
        panel={linuxDoCredit.panel}
        styles={styles}
        webViewBlockMessage={authBlock('linuxdo')}
      />
      <HiddenBrowserHost
        blockedMessage={blockedMessage}
        failLinuxDoBrowserFetchById={session.failLinuxDoBrowserFetchById}
        failNodeSeekBrowserFetchById={session.failNodeSeekBrowserFetchById}
        handleLinuxDoBrowserFetchMessage={view.handleLinuxDoBrowserFetchMessage}
        handleNodeSeekBrowserFetchMessage={view.handleNodeSeekBrowserFetchMessage}
        linuxDoBrowserWebViewRef={view.linuxDoBrowserWebViewRef}
        nodeSeekBrowserWebViewRef={view.nodeSeekBrowserWebViewRef}
        state={hiddenBrowserState}
        styles={styles}
        onLinuxDoHttpErrorStatus={session.markLinuxDoBrowserFetchHttpError}
        onNodeSeekHttpErrorStatus={session.markNodeSeekBrowserFetchHttpError}
        onNodeSeekAccountHomeLoaded={session.markNodeSeekAccountHomeLoaded}
      />
      <AccountHost
        onLinuxDoForumDocument={verification.observeLinuxDoForumDocument}
        onLinuxDoDocumentNavigation={verification.beginLinuxDoDocumentNavigation}
        onLinuxDoVerificationPageEvent={verification.recordLinuxDoVerificationPageEvent}
        recoveryPanel={view.recoveryPanel}
        inlineRecovery={view.inlineRecovery}
        retryLinuxDoRecovery={verification.retryLinuxDoRecovery}
        checking={view.checking}
        credentialFillAttempt={
          credentials.credentialFillAttempt?.site === 'linuxdo' ? credentials.credentialFillAttempt.attempt : 0
        }
        credentialFillPending={credentials.pendingCredentialFillSite === 'linuxdo'}
        checkLinuxDoCookie={verification.checkLinuxDoCookie}
        clearLinuxDoCookie={handleClearLinuxDoCookie}
        handleLinuxDoMessage={verification.handleLinuxDoMessage}
        handleLinuxDoNavigation={loginNavigation.linuxdo}
        handleCredentialLoginFormMessage={credentials.handleCredentialLoginFormMessage}
        onLinuxDoLoginFormDocumentRetired={handleLinuxDoLoginFormDocumentRetired}
        handleNodeImageAuthMessage={nodeImage.panel.handleMessage}
        handleNodeImageAuthNavigation={loginNavigation.nodeimage}
        linuxDoCredentialSaved={credentials.credentialSummaries.linuxdo.hasCredential}
        linuxDoLoginFormMode={credentials.credentialLoginSite === 'linuxdo'}
        linuxDoSession={accountSessionViewModels.linuxdo}
        linuxDoWebViewError={view.linuxDoWebViewError}
        linuxDoWebViewKey={view.linuxDoWebViewKey}
        linuxDoWebViewRef={view.linuxDoWebViewRef}
        loadingLinuxDoPage={view.loadingLinuxDoPage}
        loadingNodeImageAuthPage={nodeImage.panel.loading}
        mountLinuxDoWebView={view.mountLinuxDoWebView}
        nodeImageAuthDocument={nodeImage.panel.document}
        nodeImageAuthError={nodeImage.panel.error}
        nodeImageWebViewBlockMessage={authBlock('nodeseek')}
        nodeImageAuthWebViewRef={nodeImage.panel.webViewRef}
        resetLinuxDoWebView={verification.resetLinuxDoWebView}
        setLinuxDoWebViewErrorForSession={verification.setLinuxDoWebViewErrorForSession}
        setLoadingLinuxDoPageForSession={verification.setLoadingLinuxDoPageForSession}
        setLoadingNodeImageAuthPage={nodeImage.panel.setLoading}
        failNodeImageAuthPage={nodeImage.panel.fail}
        showLinuxDoPanel={view.showLinuxDoPanel && !customLoginLinuxDoActive}
        showNodeImageAuthPanel={nodeImage.panel.visible}
        styles={styles}
        webViewBlockMessage={authBlock('linuxdo')}
        changeLinuxDoPanel={verification.changeLinuxDoPanel}
        requestLinuxDoCredentialFill={handleRequestLinuxDoCredentialFill}
        closeNodeImageAuthPanel={nodeImage.panel.close}
      />
      <SiteLoginHost
        site="nodeseek"
        recoveryPending={view.hasPendingNodeSeekRecovery}
        checking={view.checking}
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
        webViewBlockMessage={authBlock('nodeseek')}
        webViewRef={view.webViewRef}
        onCheck={handleCheckNodeSeekLogin}
        onClear={handleClearNodeSeekLogin}
        onClose={handleCloseNodeSeekLogin}
        onHandleMessage={account.handleLoginMessage}
        onLoginFormDocumentRetired={handleNodeSeekLoginFormDocumentRetired}
        onLoginFormMessage={credentials.handleCredentialLoginFormMessage}
        onNavigation={loginNavigation.nodeseek}
        onRequestCredentialFill={handleRequestNodeSeekCredentialFill}
        onSetLoading={view.setLoadingLoginPage}
        onWebViewState={account.recordNodeSeekLoginWebViewState}
      />
      <SiteLoginHost
        site="yaohuo"
        checking={view.checking}
        credentialAttempt={
          credentials.credentialFillAttempt?.site === 'yaohuo' ? credentials.credentialFillAttempt.attempt : 0
        }
        credentialFillPending={credentials.pendingCredentialFillSite === 'yaohuo'}
        credentialSaved={credentials.credentialSummaries.yaohuo.hasCredential}
        loginFormMode={credentials.credentialLoginSite === 'yaohuo'}
        loading={view.loadingYaohuoLoginPage}
        prompt={view.yaohuoLoginPrompt}
        session={accountSessionViewModels.yaohuo}
        styles={styles}
        visible={view.showYaohuoLoginPanel && !customLoginYaohuoActive}
        webViewBlockMessage={authBlock('yaohuo')}
        webViewRef={view.yaohuoWebViewRef}
        onCheck={handleCheckYaohuoLogin}
        onClear={handleClearYaohuoLogin}
        onClose={handleCloseYaohuoLogin}
        onLoginFormDocumentRetired={handleYaohuoLoginFormDocumentRetired}
        onLoginFormMessage={credentials.handleCredentialLoginFormMessage}
        onNavigation={loginNavigation.yaohuo}
        onRequestCredentialFill={handleRequestYaohuoCredentialFill}
        onSetLoading={view.setLoadingYaohuoLoginPage}
        onWebViewState={account.recordYaohuoLoginWebViewState}
      />
    </>
  );
}
