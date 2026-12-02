import { useRef, useState } from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { WebView } from 'react-native-webview';
import { projectTestAccountSessions } from '../../../../helpers/accountSessions';
import type { SessionSite, SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { createSiteSessionStates } from '@/domain/session/siteSessionState';
import { createAccountHostStyles } from '@/features/account/accountHostStyles';
import { LinuxDoVerifyModal } from '@/features/account/components/LinuxDoVerifyModal';
import { SiteLoginHost } from '@/features/account/components/SiteLoginHost';
import { AccountCenterPanel } from '@/features/more/components/AccountCenterPanel';
import { LinuxDoLevelPanel } from '@/features/more/components/LinuxDoLevelPanel';
import { NodeSeekServicesPanel } from '@/features/more/components/NodeSeekServicesPanel';
import { createMoreScreenStyles } from '@/features/more/styles';
import { emptyCredentialSummaries, type CredentialSummaries } from '@/platform/storage/credentialVault';
import type { LinuxDoLevelProfile } from '@/sources/linuxdo/level';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { VisualScenarioDefinition } from '../../types';

const FIXED_TIME = '2026-08-29T08:00:00.000Z';
const noop = () => undefined;
const noopAsync = async () => undefined;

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
  return {
    username: 'visual-linuxdo',
    currentLevel: 1,
    targetLevel: 2,
    source: 'connect',
    estimate: false,
    note: '示例进度，不连接站点。',
    requirements: [
      {
        key: 'days_visited',
        label: '访问天数',
        current: 9,
        required: 15,
        met: false,
        direction: 'minimum',
        ratio: 0.6,
        displayCurrent: '9',
        displayRequired: '15',
        displayChange: '较上次 +2'
      },
      {
        key: 'likes_received',
        label: '获赞',
        current: 3,
        required: 1,
        met: true,
        direction: 'minimum',
        ratio: 1,
        displayCurrent: '3',
        displayRequired: '1'
      },
      {
        key: 'connect:被举报帖子',
        label: '被举报帖子',
        current: 2,
        required: 5,
        met: true,
        direction: 'maximum',
        ratio: 0.4,
        displayCurrent: '2',
        displayRequired: '5',
        change: 1,
        displayChange: '较上次 +1'
      },
      {
        key: 'connect:被禁言',
        label: '被禁言',
        current: 0,
        required: 0,
        met: true,
        direction: 'maximum',
        ratio: 0,
        displayCurrent: '0',
        displayRequired: '已通过'
      },
      {
        key: 'connect:被封禁',
        label: '被封禁',
        current: 1,
        required: 0,
        met: false,
        direction: 'maximum',
        ratio: 1,
        displayCurrent: '1',
        displayRequired: '需为 0',
        change: 1,
        displayChange: '较上次 +1'
      }
    ],
    activity: {
      daysVisited: 9,
      topicsEntered: 36,
      postsReadCount: 248,
      timeRead: 6420,
      likesGiven: 7,
      likesReceived: 3,
      postCount: 6,
      topicCount: 2
    },
    achievedCount: 3,
    totalCount: 5,
    fetchedAt: FIXED_TIME
  };
}

function LinuxDoLevelScenario() {
  const { styles, theme } = useReaderThemeStyles(createMoreScreenStyles);
  const sessions = createLoggedInSessions();
  return (
    <LinuxDoLevelPanel
      active
      busy={false}
      error=""
      profile={createLinuxDoLevelProfile()}
      siteSession={sessions.linuxdo}
      styles={styles}
      theme={theme}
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
      <SiteLoginHost {...props} site={site} prompt="登录完成后，点击下方检测登录状态。" />
    </SafeAreaProvider>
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
    title: 'linux.do 等级·官方要求',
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
