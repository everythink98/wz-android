import { useRef, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { WebView } from 'react-native-webview';
import { projectTestAccountSessions, createSiteSessionStates } from '../../../../helpers/accountSessions';
import { linuxDoConnectHtml } from '../../../../fixtures/linuxDoConnectEvidence';
import { sourceCatalog } from '@/domain/forum/sourceCatalog';
import {
  createCustomLoginState,
  createUnknownAuthBaseline,
  reduceCustomLoginState
} from '@/domain/session/customLoginMachine';
import type { SessionSite, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { createAccountHostStyles } from '@/features/account/accountHostStyles';
import { CustomLoginFormView } from '@/features/account/components/CustomLoginFormView';
import { LinuxDoVerifyModal } from '@/features/account/components/LinuxDoVerifyModal';
import { LoginFormHeader } from '@/features/account/components/LoginFormLayout';
import { SiteLoginWebViewSurface } from '@/features/account/components/SiteLoginWebViewSurface';
import { NodeSeekLoginHost } from '@/features/account/components/NodeSeekLoginHost';
import { TwoFactorStepView } from '@/features/account/components/TwoFactorStepView';
import { AccountCenterPanel } from '@/features/more/components/AccountCenterPanel';
import { LinuxDoLevelPanel } from '@/features/more/components/LinuxDoLevelPanel';
import { NodeSeekServicesPanel } from '@/features/more/components/NodeSeekServicesPanel';
import { createMoreScreenStyles } from '@/features/more/styles';
import { emptyCredentialSummaries, type CredentialSummaries } from '@/platform/storage/credentialVault';
import { buildDiscourseLevelProfileFromSummary } from '@/sources/discourse/level';
import { parseLinuxDoConnectProgress } from '@/sources/linuxdo/connectLevel';
import type { LinuxDoLevelProfile } from '@/domain/forum/discourseLevel';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { VisualScenarioDefinition } from '../../types';

const FIXED_TIME = '2026-08-29T08:00:00.000Z';
const noop = () => undefined;
const noopAsync = async () => undefined;
const loginScenarioStyles = StyleSheet.create({ surface: { flex: 1 } });

function createAnonymousSessions() {
  return projectTestAccountSessions(createSiteSessionStates());
}

function createLoggedInSessions() {
  return projectTestAccountSessions(
    createSiteSessionStates({
      nodeseek: {
        site: 'nodeseek',
        status: 'logged-in',
        cookieSummary: [],
        isVerifying: false,
        currentUser: {
          source: 'nodeseek',
          id: '42',
          username: 'visual-user',
          displayName: '示例用户',
          url: 'https://account.visual.invalid/nodeseek/users/42'
        }
      },
      linuxdo: {
        site: 'linuxdo',
        status: 'logged-in',
        cookieSummary: [],
        isVerifying: false,
        currentUser: {
          source: 'linuxdo',
          id: 'visual-linuxdo',
          username: 'visual-linuxdo',
          displayName: '示例用户',
          url: 'https://account.visual.invalid/linuxdo/users/visual-linuxdo'
        }
      },
      yaohuo: {
        site: 'yaohuo',
        status: 'expired',
        cookieSummary: [],
        isVerifying: false
      }
    })
  );
}

function createMixedSessions() {
  return projectTestAccountSessions(
    createSiteSessionStates({
      nodeseek: {
        site: 'nodeseek',
        status: 'logged-in',
        cookieSummary: [],
        isVerifying: false,
        currentUser: {
          source: 'nodeseek',
          id: '42',
          username: 'visual-user',
          displayName: '示例用户',
          url: 'https://account.visual.invalid/nodeseek/users/42'
        }
      },
      linuxdo: {
        site: 'linuxdo',
        status: 'verification-required',
        cookieSummary: [],
        isVerifying: false,
        lastError: '需要完成站点验证'
      },
      yaohuo: {
        site: 'yaohuo',
        status: 'expired',
        cookieSummary: [],
        isVerifying: false
      }
    })
  );
}

function deviceProtectedSummaries(): CredentialSummaries {
  return {
    ...emptyCredentialSummaries(),
    yaohuo: {
      site: 'yaohuo',
      state: 'saved',
      hasCredential: true,
      protection: 'device'
    }
  };
}

function AccountCenterScenario({
  credentials = emptyCredentialSummaries(),
  enabledSessionSources = ['nodeseek', 'linuxdo', 'yaohuo'],
  nodeSeekUserId = null,
  sessions = createAnonymousSessions(),
  statusBusy = false
}: {
  credentials?: CredentialSummaries;
  enabledSessionSources?: readonly SessionSite[];
  nodeSeekUserId?: number | null;
  sessions?: SiteSessionViewModels;
  statusBusy?: boolean;
}) {
  const { styles, theme } = useReaderThemeStyles(createMoreScreenStyles);
  return (
    <AccountCenterPanel
      credentials={credentials}
      enabledSessionSources={enabledSessionSources}
      active
      nodeSeekUserId={nodeSeekUserId}
      sessions={sessions}
      siteContent={{}}
      statusBusy={statusBusy}
      styles={styles}
      theme={theme}
      onCommand={noopAsync}
    />
  );
}

function NodeSeekServicesScenario() {
  const { theme } = useReaderThemeStyles(createMoreScreenStyles);
  return (
    <NodeSeekServicesPanel
      apiKeyAuthorized={false}
      apiKeyBusy={false}
      apiKeySaved={false}
      recoveryThreshold={2}
      theme={theme}
      onAuthorizeApiKey={noop}
      onClearApiKey={noop}
      onRecoveryThresholdChange={noop}
      onSaveApiKey={async () => false}
    />
  );
}

function createLinuxDoLevelProfile(): LinuxDoLevelProfile {
  const summary = buildDiscourseLevelProfileFromSummary({
    username: 'visual-linuxdo',
    trust_level: 3,
    days_visited: 9,
    topics_entered: 36,
    posts_read_count: 248,
    time_read: 6420,
    likes_given: 7,
    likes_received: 3,
    post_count: 6,
    topic_count: 2
  });
  const { requirements, achievedCount, sameAccount } = parseLinuxDoConnectProgress(
    linuxDoConnectHtml.replace('<div>信任级别 3</div>', '<div>@visual-linuxdo · 信任级别 3</div>'),
    summary
  );
  return {
    ...summary,
    source: 'connect',
    estimate: false,
    connectAccountVerified: sameAccount,
    requirements,
    achievedCount,
    totalCount: requirements.length,
    fetchedAt: FIXED_TIME
  };
}

function LinuxDoLevelScenario() {
  const { styles } = useReaderThemeStyles(createMoreScreenStyles);
  const sessions = createLoggedInSessions();
  return (
    <LinuxDoLevelPanel
      active
      busy={false}
      error=""
      profile={createLinuxDoLevelProfile()}
      siteSession={sessions.linuxdo}
      styles={styles}
      onOpenLogin={noop}
      onRefresh={noop}
    />
  );
}

function LinuxDoVerificationScenario({ state }: { state: 'checking' | 'result' | 'completed' | 'blocked' }) {
  const { styles } = useReaderThemeStyles(createAccountHostStyles);
  const webViewRef = useRef<WebView | null>(null);
  const [visible, setVisible] = useState(true);
  return (
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 0, right: 0, bottom: 0, left: 0 }
      }}
    >
      <LinuxDoVerifyModal
        recoveryPanel={{
          phase: state === 'checking' ? 'checking' : 'result',
          dedicated: true,
          results:
            state === 'checking'
              ? [{ kind: 'reading', outcome: 'pending' }]
              : state === 'completed'
                ? [
                    { kind: 'page', outcome: 'completed' },
                    { kind: 'reading', outcome: 'completed' }
                  ]
                : state === 'blocked'
                  ? [{ kind: 'page', outcome: 'verification-required' }]
                  : [
                      { kind: 'page', outcome: 'completed' },
                      { kind: 'reading', outcome: 'stale' }
                    ]
        }}
        checking={state === 'checking'}
        credentialAttempt={0}
        credentialFillPending={false}
        credentialSaved={false}
        loginFormMode={false}
        linuxDoSession={createLoggedInSessions().linuxdo}
        linuxDoWebViewError=""
        linuxDoWebViewKey={0}
        linuxDoWebViewRef={webViewRef}
        loadingLinuxDoPage={false}
        mountLinuxDoWebView={false}
        showLinuxDoPanel={visible}
        styles={styles}
        webViewBlockMessage=""
        handleLinuxDoNavigation={() => false}
        onCheckLinuxDoCookie={noop}
        onClearLinuxDoCookie={noop}
        onHandleLinuxDoMessage={noop}
        onLoginFormMessage={() => false}
        onRequestCredentialFill={noop}
        onResetLinuxDoWebView={noop}
        onSetLinuxDoWebViewError={noop}
        onSetLoadingLinuxDoPage={noop}
        onShowLinuxDoPanelChange={setVisible}
      />
    </SafeAreaProvider>
  );
}

function LoginBlockedScenario({ site }: { site: 'nodeseek' | 'yaohuo' }) {
  const { styles } = useReaderThemeStyles(createAccountHostStyles);
  const webViewRef = useRef<WebView | null>(null);
  const [visible, setVisible] = useState(true);
  const props = {
    checking: false,
    credentialAttempt: 0,
    credentialFillPending: false,
    credentialSaved: true,
    loginFormMode: false,
    loading: false,
    session: createAnonymousSessions()[site],
    styles,
    visible,
    webViewBlockMessage: '代理设置正在应用，请稍候再试。',
    webViewRef,
    onCheck: noop,
    onClear: noop,
    onClose: () => setVisible(false),
    onLoginFormMessage: () => false,
    onNavigation: () => false,
    onRequestCredentialFill: noop,
    onSetLoading: noop,
    onWebViewState: noop
  };
  return (
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width: 390, height: 844 },
        insets: { top: 0, right: 0, bottom: 0, left: 0 }
      }}
    >
      {site === 'nodeseek' ? (
        <NodeSeekLoginHost {...props} />
      ) : visible ? (
        <SiteLoginWebViewSurface
          state={{ phase: 'site_login_webview', site, notice: null }}
          sessionSummary={props.session.summaryLabel}
          loading={false}
          checking={false}
          error={props.webViewBlockMessage}
          canFill={false}
          onBack={props.onClose}
          onClose={props.onClose}
          onFill={noop}
          onOpenSitePage={noop}
          onClear={noop}
          onCheck={noop}
          onRefresh={noop}
        />
      ) : null}
    </SafeAreaProvider>
  );
}

function LoginFormScenario({ site, twoFactor }: { site: SessionSite; twoFactor?: boolean }) {
  const { theme } = useReaderThemeStyles(createAccountHostStyles);
  const sessionId = 'visual-login';
  const form = reduceCustomLoginState(
    createCustomLoginState({
      site,
      sessionId,
      entryMode: 'account',
      baseline: createUnknownAuthBaseline(site)
    }),
    { type: 'prepare-ready', sessionId }
  );
  const state =
    site === 'yaohuo'
      ? reduceCustomLoginState(form, { type: 'select-yaohuo-engine', sessionId, engine: 'engagelab' })
      : form;
  return (
    <View style={[loginScenarioStyles.surface, { backgroundColor: theme.surface }]}>
      <LoginFormHeader
        title={`登录 ${sourceCatalog[site].label}`}
        subtitle={twoFactor ? undefined : '未登录'}
        compact={twoFactor}
        onBack={twoFactor ? noop : undefined}
        onClose={noop}
      />
      <ScrollView keyboardShouldPersistTaps="handled">
        {twoFactor ? (
          <TwoFactorStepView
            challenge={{ site: 'linuxdo', enteredAccount: '', availableMethods: [1, 2] }}
            codeValue=""
            onCodeChange={noop}
            onSubmit={noop}
            onOpenSiteLogin={noop}
          />
        ) : (
          <CustomLoginFormView
            state={state}
            form={{
              accountValue: '',
              secretValue: '',
              credentialSaved: true,
              credentialFillBusy: false,
              proxyEnabled: false,
              browserOtpBlockMessage: '',
              webViewBlockMessage: '',
              inlineCaptchaNonce: '',
              shouldMountInlineStage1: false,
              onAccountChange: noop,
              onSecretChange: noop,
              onFillSavedCredential: noop,
              onSelectYaohuoEngine: noop,
              onStage1Token: noop,
              onStage1Expired: noop,
              onStage1Error: noop,
              onInlineCaptchaReset: noop,
              onSubmitForm: noop,
              onStartBrowserOtp: noop,
              onReopenBrowserOtp: noop,
              onSwitchBrowserOtpToGitHub: noop,
              onCancelBrowserOtpWait: noop,
              onOpenGitHubPathA: noop,
              onOpenSiteLoginWebView: noop,
              onConfirmAmbiguousAccount: noopAsync,
              onRetryAmbiguousAccount: noop
            }}
          />
        )}
      </ScrollView>
    </View>
  );
}

export const accountVisualScenarios: readonly VisualScenarioDefinition[] = [
  {
    capabilityIds: ['ACCOUNT-01'],
    id: 'account.center.anonymous',
    kind: 'rendered',
    tags: ['account', 'center', 'anonymous'],
    title: '账号中心·三站未登录',
    render: () => <AccountCenterScenario />
  },
  {
    capabilityIds: ['ACCOUNT-01', 'ACCOUNT-03', 'ACCOUNT-05'],
    id: 'account.center.mixed',
    kind: 'rendered',
    tags: ['account', 'center', 'mixed', 'credential-summary'],
    title: '账号中心·混合状态',
    render: () => (
      <AccountCenterScenario
        credentials={deviceProtectedSummaries()}
        nodeSeekUserId={42}
        sessions={createMixedSessions()}
      />
    )
  },
  {
    capabilityIds: ['ACCOUNT-03', 'ACCOUNT-05'],
    id: 'account.credentials.saved-summary',
    kind: 'rendered',
    tags: ['account', 'credential-summary', 'device-protected'],
    title: '自动填入·已使用本机加密',
    render: () => <AccountCenterScenario credentials={deviceProtectedSummaries()} enabledSessionSources={['yaohuo']} />
  },
  {
    capabilityIds: ['ACCOUNT-04'],
    id: 'account.services.nodeseek',
    kind: 'rendered',
    tags: ['account', 'nodeseek', 'services'],
    title: 'NodeSeek 站点服务',
    render: () => <NodeSeekServicesScenario />
  },
  {
    capabilityIds: ['ACCOUNT-04'],
    id: 'account.services.linuxdo-level',
    kind: 'rendered',
    tags: ['account', 'linuxdo', 'level', 'official-requirements'],
    title: 'linux.do 等级·保持 3 级',
    render: () => <LinuxDoLevelScenario />
  },
  {
    capabilityIds: ['ACCOUNT-02'],
    id: 'account.verification.checking',
    kind: 'rendered',
    tags: ['account', 'linuxdo', 'verification', 'checking', 'large-text'],
    title: '安全验证·正在检测',
    note: '仅渲染 App 检测状态与可取消主操作；不挂载 WebView，也不交接 Cookie。',
    render: () => <LinuxDoVerificationScenario state="checking" />
  },
  {
    capabilityIds: ['ACCOUNT-02'],
    id: 'account.verification.result',
    kind: 'rendered',
    tags: ['account', 'linuxdo', 'verification', 'result', 'large-text'],
    title: '安全验证·部分恢复与过期',
    note: '仅渲染页面已恢复、阅读请求过期的 App 结果；不连接网站或恢复真实请求。',
    render: () => <LinuxDoVerificationScenario state="result" />
  },
  {
    capabilityIds: ['ACCOUNT-02'],
    id: 'account.verification.completed',
    kind: 'rendered',
    tags: ['account', 'linuxdo', 'verification', 'completed', 'large-text'],
    title: '安全验证·访问与同步均已恢复',
    note: '仅渲染已完成结果，不连接网站或恢复真实请求。',
    render: () => <LinuxDoVerificationScenario state="completed" />
  },
  {
    capabilityIds: ['ACCOUNT-02'],
    id: 'account.verification.blocked',
    kind: 'rendered',
    tags: ['account', 'linuxdo', 'verification', 'blocked', 'large-text'],
    title: '安全验证·仍需验证',
    note: '仅渲染站点仍拦截的结果与重试入口，不打开网站。',
    render: () => <LinuxDoVerificationScenario state="blocked" />
  },
  {
    capabilityIds: ['ACCOUNT-02', 'ACCOUNT-03'],
    id: 'account.login.nodeseek.blocked',
    kind: 'rendered',
    tags: ['account', 'nodeseek', 'login', 'blocked', 'large-text'],
    title: 'NodeSeek 登录·页面暂不可用',
    note: '仅渲染 App 登录工具与底部操作，不挂载 WebView，不读取保存的登录信息。',
    render: () => <LoginBlockedScenario site="nodeseek" />
  },
  {
    capabilityIds: ['ACCOUNT-02', 'ACCOUNT-03'],
    id: 'account.login.yaohuo.blocked',
    kind: 'rendered',
    tags: ['account', 'yaohuo', 'login', 'blocked', 'large-text'],
    title: '妖火登录·页面暂不可用',
    note: '仅渲染 App 登录工具、操作说明与底部操作，不挂载 WebView，不读取保存的登录信息。',
    render: () => <LoginBlockedScenario site="yaohuo" />
  },
  ...(['nodeseek', 'linuxdo', 'yaohuo'] as const).map((site): VisualScenarioDefinition => ({
    capabilityIds: ['ACCOUNT-02', 'ACCOUNT-03'],
    id: `account.login.${site}.form`,
    kind: 'rendered',
    tags: ['account', site, 'login', 'form', 'large-text'],
    title: `${sourceCatalog[site].label} 登录表单`,
    note: '空表单与模拟验证状态，不挂载 WebView，也不读取保存的登录信息。',
    render: () => <LoginFormScenario site={site} />
  })),
  {
    capabilityIds: ['ACCOUNT-02'],
    id: 'account.login.linuxdo.two-factor',
    kind: 'rendered',
    tags: ['account', 'linuxdo', 'login', 'two-factor', 'large-text'],
    title: 'linux.do 二步验证',
    note: '只渲染空验证码输入和示例验证选项，不连接站点。',
    render: () => <LoginFormScenario site="linuxdo" twoFactor />
  },
  {
    capabilityIds: ['ACCOUNT-02'],
    id: 'account.webview.authentication',
    kind: 'device-only',
    note: '只评价 App 自有的弹层、加载、错误和关闭 framing；原站网页、Cookie 与登录结果必须在设备上验证。',
    tags: ['account', 'webview', 'authentication', 'privacy-boundary'],
    title: '站点登录与验证 WebView'
  },
  {
    capabilityIds: ['ACCOUNT-04'],
    id: 'account.nodeimage.connect',
    kind: 'device-only',
    note: 'NodeImage 授权、Connect 与签到依赖真实身份和站点终态；画廊不读取 Key，也不发起写入。',
    tags: ['account', 'nodeimage', 'connect', 'external-service'],
    title: 'NodeImage 授权与 NodeSeek Connect'
  },
  {
    capabilityIds: ['ACCOUNT-05'],
    id: 'account.credentials.system-auth',
    kind: 'device-only',
    note: '画廊可显示 App 自有的凭据摘要和提示；Android 用户身份认证 sheet 属于系统 UI。',
    tags: ['account', 'credential', 'system-auth'],
    title: '凭据保护·系统用户身份认证'
  },
  {
    capabilityIds: ['ACCOUNT-01'],
    id: 'account.session.persistence',
    kind: 'non-visual',
    note: 'AccountSessionSnapshot 冷启动恢复、epoch 和串行落盘是后台协议，不制造伪页面。',
    tags: ['account', 'session', 'persistence'],
    title: '账号终态恢复与持久化'
  },
  {
    capabilityIds: ['ACCOUNT-03', 'ACCOUNT-05'],
    id: 'account.credentials.secure-storage',
    kind: 'non-visual',
    note: '凭据隔离、SecureStore 保护和取消完整性由行为测试与设备验收负责；场景永不接收完整凭据对象。',
    tags: ['account', 'credential', 'secure-storage', 'privacy-boundary'],
    title: '凭据安全存储协议'
  }
];
