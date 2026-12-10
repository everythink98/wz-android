import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export const ROOT_MODULES = ['app', 'domain', 'features', 'platform', 'sources', 'ui'];

const ROOT_MODULE_SET = new Set(ROOT_MODULES);
const PROVIDER_MODULES = new Set(['linuxdo', 'nodeimage', 'nodeseek', 'v2ex', 'yaohuo']);
const ALLOWED_DEPENDENCIES = {
  app: new Set(ROOT_MODULES),
  domain: new Set(['domain']),
  features: new Set(['domain', 'features', 'platform', 'sources', 'ui']),
  platform: new Set(['domain', 'platform']),
  sources: new Set(['domain', 'platform', 'sources']),
  ui: new Set(['domain', 'platform', 'ui'])
};
const CODE_EXTENSIONS = ['.ts', '.tsx', '.cjs'];
const METRO_RESOLUTION_EXTENSIONS = [
  ...CODE_EXTENSIONS.map((extension) => `.android${extension}`),
  ...CODE_EXTENSIONS.map((extension) => `.native${extension}`),
  ...CODE_EXTENSIONS
];
const APP_COMPOSITION_ALLOWED_INTERNAL_IMPORTS = new Set([
  '@/ui/navigation/startupPageLayout',
  './useAppStartupRuntime',
  './AppRoutes',
  './useAppRuntime',
  '@/platform/media/mediaSessionEpoch',
  '@/ui/theme/ReaderStyleProvider'
]);
const APP_ROUTES_ALLOWED_INTERNAL_IMPORTS = new Set([
  './AppNavigator',
  '@/features/feed/FeedRoute',
  '@/features/library/LibraryRoute',
  '@/features/library/LibraryRouteRuntime',
  '@/features/more/MoreRoute',
  '@/features/more/NetworkSettingsRoute',
  '@/features/more/NodeSeekCreditsRoute',
  '@/features/more/LinuxDoCreditRoute',
  '@/features/more/MoreRouteRuntime',
  '@/features/notifications/NotificationRoute',
  '@/features/notifications/NotificationRouteRuntime',
  '@/features/search/SearchRoute',
  '@/features/search/SearchRouteRuntime',
  '@/features/topic/TopicRoute',
  '@/features/topic/TopicRouteRuntime',
  '@/features/topic-composer/TopicComposerRoute',
  '@/features/topic-composer/TopicComposerRouteRuntime',
  '@/features/user/UserRoute',
  '@/features/user/UserRouteRuntime'
]);
const FORBIDDEN_RAW_STATE_HOOKS = new Set(['useCallback', 'useEffect', 'useRef', 'useState']);
const FORBIDDEN_DOMAIN_IO_GLOBALS = new Set(['AbortSignal', 'RequestInit', 'XMLHttpRequest', 'WebSocket', 'fetch']);
const FORBIDDEN_DOMAIN_EXTERNAL_IMPORT =
  /^(?:react(?:-native|-dom)?(?:\/|$)|expo(?:[-/]|$)|@expo\/|@react-native|@react-navigation\/|@tanstack\/|@shopify\/|react-native-|lucide-react(?:-native)?(?:\/|$)|@gorhom\/portal(?:\/|$))/;
const FORBIDDEN_SOURCES_EXTERNAL_IMPORT =
  /^(?:react(?:-native|-dom)?(?:\/|$)|react-native-webview(?:\/|$)|@react-navigation\/|@shopify\/|react-native-|lucide-react(?:-native)?(?:\/|$)|@gorhom\/portal(?:\/|$)|expo-(?:blur|image|video)(?:\/|$))/;
const COOKIE_CLEAR_ALLOWED_FILES = new Set([
  'features/account/useSessionController.ts',
  'platform/network/managedCookies.ts',
  'platform/network/networkProxy.ts'
]);
const WEBVIEW_HOST_ALLOWED_FILES = new Set([
  'features/topic/components/LinuxDoPacketPage.tsx',
  'features/topic/rendering/contentMediaRenderers.tsx',
  'ui/composer/StructuredReplyComposer.tsx',
  'ui/content/CompatibleSvgDocumentView.tsx',
  'ui/content/LinuxDoPacketCover.tsx'
]);
const SECURE_STORE_ALLOWED_FILES = new Set([
  'features/account/useLocalIdentityRestore.ts',
  'features/account/useSessionController.ts',
  'platform/network/networkProxy.ts',
  'platform/storage/connectLevelSnapshot.ts',
  'platform/storage/yaohuoPollChoice.ts',
  'platform/storage/credentialVault.ts',
  'platform/storage/legacyCookieSnapshotMigration.ts',
  'sources/nodeimage/credentials.ts',
  'sources/notificationBackgroundAccess.ts'
]);
const ASYNC_STORAGE_ALLOWED_FILES = new Set([
  'features/search/searchHistoryStorage.ts',
  'platform/notifications/notificationStore.ts',
  'platform/persistence/nodeSeekPollJournal.ts',
  'platform/storage/accountSessionStore.ts',
  'platform/storage/readerDataStore.ts',
  'platform/update/appUpdateDownload.ts',
  'sources/linuxdo/level.ts',
  'ui/composer/StructuredReplyComposer.tsx'
]);
const FORBIDDEN_PAPER_PRIMITIVES = new Set(['Button', 'IconButton', 'TextInput', 'Switch']);
const THEME_PALETTE_HEX_PATTERN =
  /#(?:1677ff|0958d9|5b9cff|18191b|f9f9fb|111113|1c2024|edeef0|60646c|b0b4ba|e8e8ec|2e3135|ce2c31|ff9592)\b/i;
const STRICT_DOMAIN_MODEL_FILES = new Set(['domain/forum/models.ts', 'domain/notifications/models.ts']);
const NAVIGATION_CONTAINER_ALLOWED_FILES = new Set(['app/AppNavigator.tsx', 'app/appNavigation.ts']);
const PASSWORD_ACCESS_ALLOWED_FILES = new Set([
  'domain/network/proxyScope.ts',
  'features/account/useAccountCredentialController.ts',
  'features/more/components/NetworkProxyScreen.tsx',
  'platform/network/networkProxy.ts',
  'platform/network/useNetworkProxyRuntime.ts',
  'platform/storage/credentialVault.ts'
]);
const URL_PASSWORD_RECEIVER_NAMES = new Set([
  'actual',
  'documentUrl',
  'hrefUrl',
  'messageUrl',
  'nextUrl',
  'originUrl',
  'page',
  'pageUrl',
  'parsed',
  'parsedUrl',
  'requestUrl',
  'targetUrl',
  'url'
]);
const LEGACY_FEATURE_SOURCE_INTERNAL_IMPORTS = new Set([
  'features/account/HiddenBrowserHost.tsx -> sources/linuxdo/browserFallback.ts',
  'features/account/HiddenBrowserHost.tsx -> sources/nodeseek/browserFallback.ts',
  'features/account/useAccountController.ts -> sources/linuxdo/level.ts',
  'features/account/useAccountRuntime.ts -> sources/nodeseek/attendanceQuery.ts',
  'features/account/useAccountStatusController.ts -> sources/linuxdo/accountStatus.ts',
  'features/account/useAccountStatusController.ts -> sources/nodeseek/accountStatus.ts',
  'features/account/useAccountStatusController.ts -> sources/yaohuo/accountStatus.ts',
  'features/account/useHiddenBrowserFetchController.ts -> sources/nodeseek/protocol.ts',
  'features/account/useLinuxDoReadingRuntime.ts -> sources/linuxdo/reading.ts',
  'features/account/useNodeImageAuthController.ts -> sources/nodeimage/authFlow.ts',
  'features/account/useNodeImageAuthController.ts -> sources/nodeimage/credentials.ts',
  'features/account/useNodeSeekCheckInController.ts -> sources/nodeseek/actionClient.ts',
  'features/account/useNodeSeekCheckInController.ts -> sources/nodeseek/actionRequest.ts',
  'features/account/useSessionController.ts -> sources/linuxdo/browserFallback.ts',
  'features/account/useSessionController.ts -> sources/nodeseek/browserFallback.ts',
  'features/feed/useFeedController.ts -> sources/linuxdo/reader.ts',
  'features/feed/useFeedController.ts -> sources/yaohuo/protocol.ts',
  'features/more/components/LinuxDoLevelPanel.tsx -> sources/discourse/level.ts',
  'features/more/components/LinuxDoLevelPanel.tsx -> sources/linuxdo/level.ts',
  'features/more/components/MoreAccountPanel.tsx -> sources/discourse/level.ts',
  'features/more/components/MoreAccountPanel.tsx -> sources/linuxdo/level.ts',
  'features/more/forumConnectivity.ts -> sources/nodeseek/protocol.ts',
  'features/more/useAccountOverview.ts -> sources/nodeseek/attendanceQuery.ts',
  'features/notifications/MessageReplyComposerSheet.tsx -> sources/discourse/reactions.ts',
  'features/notifications/MessageReplyComposerSheet.tsx -> sources/linuxdo/templates.ts',
  'features/notifications/NotificationRoute.tsx -> sources/discourse/reactions.ts',
  'features/notifications/NotificationRoute.tsx -> sources/discourse/retryEmojiCatalog.ts',
  'features/notifications/NotificationRoute.tsx -> sources/nodeimage/credentials.ts',
  'features/notifications/NotificationRoute.tsx -> sources/nodeimage/upload.ts',
  'features/notifications/NotificationScreens.tsx -> sources/discourse/reactions.ts',
  'features/notifications/NotificationScreens.tsx -> sources/linuxdo/templates.ts',
  'features/topic-composer/topicCreationActions.ts -> sources/discourse/actionRequest.ts',
  'features/topic-composer/topicCreationActions.ts -> sources/linuxdo/actionClient.ts',
  'features/topic-composer/topicCreationActions.ts -> sources/linuxdo/protocol.ts',
  'features/topic-composer/topicCreationActions.ts -> sources/nodeimage/upload.ts',
  'features/topic-composer/topicCreationActions.ts -> sources/yaohuo/imageUpload.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/linuxdo/pollCapabilities.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/linuxdo/templates.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/linuxdo/topicCreation.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/linuxdo/topicEditing.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/linuxdo/uploadUrls.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/nodeimage/credentials.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/nodeseek/actionClient.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/nodeseek/actionRequest.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/nodeseek/pendingPolls.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/nodeseek/topicCreation.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/nodeseek/topicEditing.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/yaohuo/topicCreation.ts',
  'features/topic-composer/useTopicComposerController.ts -> sources/yaohuo/topicEditing.ts',
  'features/topic-composer/useTopicDraftContext.ts -> sources/discourse/retryEmojiCatalog.ts',
  'features/topic/TopicScreen.tsx -> sources/discourse/reactions.ts',
  'features/topic/TopicScreen.tsx -> sources/discourse/retryEmojiCatalog.ts',
  'features/topic/actions/actionHelpers.ts -> sources/nodeseek/markdown.ts',
  'features/topic/actions/actionHelpers.ts -> sources/nodeseek/topicParser.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/discourse/actionRequest.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/discourse/model.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/discourse/permissions.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/linuxdo/actionClient.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/linuxdo/boosts.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/linuxdo/policy.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/linuxdo/pollCapabilities.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/linuxdo/protocol.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/linuxdo/reader.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/linuxdo/templates.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/linuxdo/uploadUrls.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/nodeimage/credentials.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/nodeimage/upload.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/nodeseek/actionClient.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/nodeseek/actionRequest.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/nodeseek/pendingPolls.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/nodeseek/stardust.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/yaohuo/actionClient.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/yaohuo/actionRequest.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/yaohuo/imageUpload.ts',
  'features/topic/actions/useTopicActionsController.ts -> sources/yaohuo/protocol.ts',
  'features/topic/components/LinuxDoPostInteractions.tsx -> sources/discourse/reactions.ts',
  'features/topic/components/NodeSeekStardustCard.tsx -> sources/nodeseek/protocol.ts',
  'features/topic/components/NodeSeekStardustCard.tsx -> sources/nodeseek/stardust.ts',
  'features/topic/components/NodeSeekStardustPaymentsSheet.tsx -> sources/nodeseek/stardust.ts',
  'features/topic/components/ReplyComposerSheet.tsx -> sources/discourse/reactions.ts',
  'features/topic/components/ReplyComposerSheet.tsx -> sources/linuxdo/templates.ts',
  'features/topic/components/ReplyItem.tsx -> sources/discourse/reactions.ts',
  'features/topic/components/ReplyItem.tsx -> sources/linuxdo/reactions.ts',
  'features/topic/components/TopicContentList.tsx -> sources/discourse/reactions.ts',
  'features/topic/components/TopicContentList.tsx -> sources/linuxdo/reactions.ts',
  'features/topic/useTopicController.ts -> sources/nodeseek/topicParser.ts'
]);
const SECRET_ENV_PATTERN =
  /(?:WZ_ANDROID_KEYSTORE|WZ_ANDROID_KEY_ALIAS|KEYSTORE_PASSWORD|KEY_PASSWORD|\.env\.release\.local)/;
const RETIRED_USER_FACING_TERMS = ['生物凭证', '生物认证', '身份识别保护', '身份安全识别'];
const ACCOUNT_RUNTIME_READ_CAPABILITIES = new Set([
  'accountSessionViewModels',
  'forumSessionEpochs',
  'getLinuxDoUserAgent',
  'getNodeSeekUserAgent',
  'notificationFetcher',
  'notificationPrivateAccessAllowed',
  'readGateway',
  'reconcileAccountStatus',
  'sessionsReady',
  'statusBusy'
]);
const ACCOUNT_RUNTIME_WRITE_CAPABILITIES = new Set([
  'ensureNodeImageApiKey',
  'ensureWritableSession',
  'isWritableSessionTicketCurrent',
  'onSessionExpired',
  'requestAccountRecheck'
]);
const ACCOUNT_RUNTIME_CENTER_CAPABILITIES = new Set([
  'account',
  'nodeSeek',
  'credentials',
  'handleAccountCenterCommand',
  'nodeImage',
  'linuxDoCredit'
]);
const ACCOUNT_RUNTIME_HOST_CAPABILITIES = new Set([
  'beginLinuxDoPacketAuthorization',
  'closePanels',
  'closeTopmostSurface',
  'element',
  'startupRecovery',
  'linuxDoVerificationVisible',
  'requestNodeSeekVerification',
  'showLinuxDoVerification',
  'showYaohuoLogin',
  'surfaces'
]);
const ACCOUNT_RUNTIME_GROUP_CAPABILITIES = new Map([
  ['read', ACCOUNT_RUNTIME_READ_CAPABILITIES],
  ['write', ACCOUNT_RUNTIME_WRITE_CAPABILITIES],
  ['center', ACCOUNT_RUNTIME_CENTER_CAPABILITIES],
  ['hosts', ACCOUNT_RUNTIME_HOST_CAPABILITIES]
]);
const FORBIDDEN_ACCOUNT_ESCAPE_MEMBER =
  /^(?:forumFetch.*|read.*Snapshot|session|sessionRuntime|sessionSnapshot|set[A-Z].*|update.*Session)$|Ref$/;
const FORBIDDEN_ACCOUNT_CENTER_WRITE_MEMBER = new Set(['ensure', 'ensureNodeImageApiKey']);

function accountSnapshotOwnershipIssues(sourceFile, fromFile) {
  const sourceText = sourceFile.text;
  const issues = [];
  if (sourceText.includes('setSiteSessionStates')) {
    issues.push({ code: 'account-snapshot-owner', message: `${fromFile} 不得恢复 workflow session 镜像` });
  }
  if (
    fromFile !== 'features/account/useAccountStatusController.ts' &&
    /setQueryData(?:<[^>]+>)?\s*\(\s*accountQueryKeys\.snapshot\s*\(/s.test(sourceText)
  ) {
    issues.push({ code: 'account-snapshot-owner', message: `${fromFile} 不得绕过 Account snapshot commit seam` });
  }
  if (fromFile === 'platform/query/serverState.ts') {
    const declaration = sourceFile.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => statement.declarationList.declarations)
      .find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === 'accountQueryKeys');
    const keyText = declaration?.initializer?.getText(sourceFile) || '';
    if (!keyText.includes("['account', source, 'snapshot']") || keyText.includes('sessionEpoch')) {
      issues.push({
        code: 'account-query-key',
        message: `${fromFile} 的 Account snapshot key 必须稳定且不得包含 sessionEpoch`
      });
    }
  }
  return issues;
}

function normalizedPath(filePath) {
  return path.resolve(filePath).toLowerCase();
}

function relativePath(srcDir, filePath) {
  return path.relative(srcDir, filePath).replaceAll('\\', '/');
}

function listCodeFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return listCodeFiles(entryPath);
    return CODE_EXTENSIONS.some((extension) => entry.name.endsWith(extension)) ? [entryPath] : [];
  });
}

function importedModuleSpecifiers(sourceFile) {
  const specifiers = new Set();
  const addStringLiteral = (node) => {
    if (node && ts.isStringLiteralLike(node)) specifiers.add(node.text);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addStringLiteral(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      addStringLiteral(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')
      ) {
        addStringLiteral(node.arguments[0]);
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      addStringLiteral(node.argument.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...specifiers];
}

function domainIoIssues(sourceFile, relativeFile) {
  if (!relativeFile.startsWith('domain/')) return [];
  const globals = new Set();
  const visit = (node) => {
    if (ts.isIdentifier(node) && FORBIDDEN_DOMAIN_IO_GLOBALS.has(node.text)) globals.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...globals].map((name) => ({
    code: 'domain-io',
    message: `${relativeFile} 的 domain model 不得依赖网络 I/O 全局：${name}`
  }));
}

function isProductionSourceFile(relativeFile) {
  return !/\.test\.[^/]+$/.test(relativeFile);
}

function matchesPackage(specifier, packageName) {
  return specifier === packageName || specifier.startsWith(`${packageName}/`);
}

function externalBoundaryIssues(fromFile, specifier) {
  if (isInternalSpecifier(specifier) || !isProductionSourceFile(fromFile)) return [];
  const issues = [];
  if (fromFile.startsWith('domain/') && FORBIDDEN_DOMAIN_EXTERNAL_IMPORT.test(specifier)) {
    issues.push({
      code: 'domain-external-boundary',
      message: `${fromFile} 的 domain 层不得依赖 UI/平台外部包：${specifier}`
    });
  }
  if (fromFile.startsWith('sources/') && FORBIDDEN_SOURCES_EXTERNAL_IMPORT.test(specifier)) {
    issues.push({
      code: 'sources-no-ui-runtime',
      message: `${fromFile} 的 sources 层不得依赖 React/UI 运行时：${specifier}`
    });
  }
  if (
    matchesPackage(specifier, 'react-native-webview') &&
    !fromFile.startsWith('features/account/') &&
    !WEBVIEW_HOST_ALLOWED_FILES.has(fromFile)
  ) {
    issues.push({
      code: 'webview-host-owner',
      message: `${fromFile} 不得直接创建未授权的 WebView 宿主`
    });
  }
  if (matchesPackage(specifier, 'expo-blur') && fromFile !== 'ui/navigation/NavigationGlass.tsx') {
    issues.push({
      code: 'glass-owner',
      message: `${fromFile} 不得绕过 NavigationGlass 直接依赖 expo-blur`
    });
  }
  if (
    matchesPackage(specifier, 'expo-sqlite') &&
    !fromFile.startsWith('platform/storage/') &&
    !fromFile.startsWith('platform/persistence/')
  ) {
    issues.push({
      code: 'storage-owner-boundary',
      message: `${fromFile} 不得绕过 platform 存储 owner 直接依赖 expo-sqlite`
    });
  }
  if (matchesPackage(specifier, 'expo-secure-store') && !SECURE_STORE_ALLOWED_FILES.has(fromFile)) {
    issues.push({
      code: 'storage-owner-boundary',
      message: `${fromFile} 不得绕过凭据/代理存储 owner 直接依赖 expo-secure-store`
    });
  }
  if (
    matchesPackage(specifier, '@react-native-async-storage/async-storage') &&
    !ASYNC_STORAGE_ALLOWED_FILES.has(fromFile)
  ) {
    issues.push({
      code: 'storage-owner-boundary',
      message: `${fromFile} 不得绕过持久化存储 owner 直接依赖 AsyncStorage`
    });
  }
  return issues;
}

function productionOwnerAstIssues(sourceFile, fromFile) {
  const issues = [];
  const sourceText = sourceFile.text;
  for (const term of RETIRED_USER_FACING_TERMS) {
    if (sourceText.includes(term)) {
      issues.push({
        code: 'retired-user-facing-terms',
        message: `${fromFile} 禁止旧用户可见术语：${term}`
      });
    }
  }
  if (!isProductionSourceFile(fromFile)) return issues;

  let reportedQueryClient = false;
  const queryClientNames = new Set(['QueryClient']);
  const reportQueryClient = () => {
    if (reportedQueryClient) return;
    reportedQueryClient = true;
    issues.push({
      code: 'single-query-client',
      message: `${fromFile} 不得创建第二个 QueryClient 实例`
    });
  };

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.isTypeOnly) continue;

    if (fromFile.startsWith('features/') && matchesPackage(specifier, 'react-native-paper')) {
      if (specifier !== 'react-native-paper') {
        issues.push({
          code: 'paper-primitive-owner',
          message: `${fromFile} 不得通过子路径导入绕过共用控件限制：${specifier}`
        });
      } else {
        if (clause?.name) {
          issues.push({
            code: 'paper-primitive-owner',
            message: `${fromFile} 不得通过默认导入绕过共用控件限制：react-native-paper`
          });
        }
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          issues.push({
            code: 'paper-primitive-owner',
            message: `${fromFile} 不得通过命名空间导入绕过共用控件限制：react-native-paper`
          });
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue;
            const importedName = element.propertyName?.text || element.name.text;
            if (FORBIDDEN_PAPER_PRIMITIVES.has(importedName)) {
              issues.push({
                code: 'paper-primitive-owner',
                message: `${fromFile} 不得直接导入 react-native-paper ${importedName}，请复用 @/ui/controls`
              });
            }
          }
        }
      }
    }

    if (fromFile !== 'platform/query/serverState.ts' && matchesPackage(specifier, '@tanstack/react-query')) {
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = element.propertyName?.text || element.name.text;
          if (importedName === 'QueryClient') {
            queryClientNames.add(element.name.text);
            reportQueryClient();
          }
        }
      }
    }
  }

  let reportedCookieClear = false;
  let reportedNavContainer = false;
  let reportedSecretEnv = false;
  let reportedUntypedModel = false;
  let reportedPaperDynamic = false;
  let reportedPasswordOwner = false;
  let reportedPasswordKeyOrJson = false;
  const reportedHexes = new Set();
  const checkHexes =
    (fromFile.startsWith('features/') || fromFile.startsWith('ui/')) && fromFile !== 'ui/theme/tokens.ts';
  const checkUntypedModel = STRICT_DOMAIN_MODEL_FILES.has(fromFile);
  const allowPasswordOwner = PASSWORD_ACCESS_ALLOWED_FILES.has(fromFile);
  const isTextChunk = (node) =>
    ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
  const isUrlReceiver = (expression) =>
    (ts.isIdentifier(expression) && URL_PASSWORD_RECEIVER_NAMES.has(expression.text)) ||
    (ts.isNewExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === 'URL');
  const isJsonStringifyCall = (node) =>
    ts.isCallExpression(node) &&
    ((ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'JSON' &&
      node.expression.name.text === 'stringify') ||
      (ts.isElementAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'JSON' &&
        node.expression.argumentExpression &&
        ts.isStringLiteralLike(node.expression.argumentExpression) &&
        node.expression.argumentExpression.text === 'stringify'));
  const passwordAliasNames = new Set();
  const collectPasswordAliases = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      const readsPasswordProp =
        ts.isPropertyAccessExpression(init) && init.name.text === 'password' && !isUrlReceiver(init.expression);
      const readsPasswordElem =
        ts.isElementAccessExpression(init) &&
        init.argumentExpression &&
        ts.isStringLiteralLike(init.argumentExpression) &&
        init.argumentExpression.text === 'password' &&
        !isUrlReceiver(init.expression);
      if (readsPasswordProp || readsPasswordElem) passwordAliasNames.add(node.name.text);
    } else if (isPasswordDestructuringElement(node) && ts.isIdentifier(node.name)) {
      passwordAliasNames.add(node.name.text);
    }
    ts.forEachChild(node, collectPasswordAliases);
  };
  const isPasswordValueIdentifier = (node) => {
    if (!ts.isIdentifier(node) || (node.text !== 'password' && !passwordAliasNames.has(node.text))) return false;
    const parent = node.parent;
    if (!parent) return false;
    if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
    if (ts.isMethodDeclaration(parent) && parent.name === node) return false;
    if (ts.isPropertySignature(parent) && parent.name === node) return false;
    if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
    return true;
  };
  const isPasswordDestructuringElement = (node) => {
    if (!ts.isBindingElement(node) || !ts.isObjectBindingPattern(node.parent)) return false;
    const propertyKey = node.propertyName
      ? ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)
        ? node.propertyName.text
        : null
      : ts.isIdentifier(node.name)
        ? node.name.text
        : null;
    if (propertyKey !== 'password') return false;
    const container = node.parent.parent;
    if (ts.isVariableDeclaration(container) && container.initializer && isUrlReceiver(container.initializer)) {
      return false;
    }
    return true;
  };
  collectPasswordAliases(sourceFile);

  const visit = (node, inJsxKey = false, inJsonStringify = false) => {
    const nextInJsxKey = inJsxKey || (ts.isJsxAttribute(node) && node.name.getText(sourceFile) === 'key');
    const nextInJsonStringify = inJsonStringify || isJsonStringifyCall(node);
    const isPasswordProp = ts.isPropertyAccessExpression(node) && node.name.text === 'password';
    const isPasswordElem =
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === 'password';
    const isPasswordBind = isPasswordDestructuringElement(node);

    if (
      !reportedPasswordOwner &&
      !allowPasswordOwner &&
      (((isPasswordProp || isPasswordElem) && !isUrlReceiver(node.expression)) || isPasswordBind)
    ) {
      reportedPasswordOwner = true;
      issues.push({
        code: 'proxy-credential-boundary',
        message: `${fromFile} 不得在凭据/代理 owner 外读取 .password，派生代理作用域键请使用 @/domain/network/proxyScope`
      });
    }
    if (
      !reportedPasswordKeyOrJson &&
      (nextInJsxKey || nextInJsonStringify) &&
      (isPasswordProp || isPasswordElem || isPasswordBind || isPasswordValueIdentifier(node))
    ) {
      reportedPasswordKeyOrJson = true;
      issues.push({
        code: 'proxy-credential-boundary',
        message: `${fromFile} 不得将 .password 写入 JSX key 或 JSON.stringify，请使用 @/domain/network/proxyScope`
      });
    }
    if (
      fromFile.startsWith('features/') &&
      !reportedPaperDynamic &&
      ts.isCallExpression(node) &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      matchesPackage(node.arguments[0].text, 'react-native-paper') &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      reportedPaperDynamic = true;
      issues.push({
        code: 'paper-primitive-owner',
        message: `${fromFile} 不得通过动态导入绕过共用控件限制：${node.arguments[0].text}`
      });
    }
    if (
      !reportedQueryClient &&
      fromFile !== 'platform/query/serverState.ts' &&
      ts.isNewExpression(node) &&
      ((ts.isIdentifier(node.expression) && queryClientNames.has(node.expression.text)) ||
        (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'QueryClient'))
    ) {
      reportQueryClient();
    }
    if (
      !reportedCookieClear &&
      !COOKIE_CLEAR_ALLOWED_FILES.has(fromFile) &&
      ts.isIdentifier(node) &&
      node.text === 'clearManagedLoginCookies'
    ) {
      reportedCookieClear = true;
      issues.push({
        code: 'cookie-clear-owner',
        message: `${fromFile} 不得绕过 Account 清除事务调用 clearManagedLoginCookies`
      });
    }
    if (
      !reportedNavContainer &&
      !NAVIGATION_CONTAINER_ALLOWED_FILES.has(fromFile) &&
      ts.isIdentifier(node) &&
      node.text === 'NavigationContainer'
    ) {
      reportedNavContainer = true;
      issues.push({
        code: 'single-navigation-container',
        message: `${fromFile} 不得在 AppNavigator 外使用 NavigationContainer`
      });
    }
    if (
      !reportedSecretEnv &&
      ((ts.isIdentifier(node) && SECRET_ENV_PATTERN.test(node.text)) ||
        (isTextChunk(node) && SECRET_ENV_PATTERN.test(node.text)))
    ) {
      reportedSecretEnv = true;
      issues.push({
        code: 'no-secret-env-in-src',
        message: `${fromFile} 不得引用发布签名密钥环境变量或 .env.release.local`
      });
    }
    if (checkHexes && isTextChunk(node)) {
      const match = THEME_PALETTE_HEX_PATTERN.exec(node.text);
      if (match && !reportedHexes.has(match[0].toLowerCase())) {
        reportedHexes.add(match[0].toLowerCase());
        issues.push({
          code: 'no-theme-hex-literals',
          message: `${fromFile} 不得硬编码主题色板字面量 ${match[0]}，请使用 theme token`
        });
      }
    }
    if (checkUntypedModel && !reportedUntypedModel) {
      const isUntypedRecord =
        ts.isTypeReferenceNode(node) &&
        lastEntityName(node.typeName) === 'Record' &&
        node.typeArguments?.length === 2 &&
        node.typeArguments[0].kind === ts.SyntaxKind.StringKeyword &&
        (node.typeArguments[1].kind === ts.SyntaxKind.UnknownKeyword ||
          node.typeArguments[1].kind === ts.SyntaxKind.AnyKeyword);
      const isUntypedIndexSignature =
        ts.isIndexSignatureDeclaration(node) &&
        node.parameters.length === 1 &&
        node.parameters[0].type?.kind === ts.SyntaxKind.StringKeyword &&
        (node.type?.kind === ts.SyntaxKind.UnknownKeyword || node.type?.kind === ts.SyntaxKind.AnyKeyword);
      if (isUntypedRecord || isUntypedIndexSignature) {
        reportedUntypedModel = true;
        issues.push({
          code: 'no-untyped-domain-models',
          message: `${fromFile} 不得使用无类型 Record<string, unknown|any> 或索引签名绕过领域模型边界`
        });
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextInJsxKey, nextInJsonStringify));
  };
  visit(sourceFile, false, false);
  return issues;
}

function globalWebViewStateIssues(sourceFile, relativeFile) {
  const webViewNames = new Set();
  const webViewNamespaces = new Set();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== 'react-native-webview') continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) webViewNames.add(clause.name.text);
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      webViewNamespaces.add(clause.namedBindings.name.text);
    } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        if ((element.propertyName || element.name).text === 'WebView') webViewNames.add(element.name.text);
      }
    }
  }
  const isWebViewTag = (tagName) =>
    (ts.isIdentifier(tagName) && webViewNames.has(tagName.text)) ||
    (ts.isPropertyAccessExpression(tagName) &&
      ts.isIdentifier(tagName.expression) &&
      webViewNamespaces.has(tagName.expression.text) &&
      tagName.name.text === 'WebView');
  const issues = [];
  const processGlobalCleanupMethods = new Set(['deleteAllData', 'removeAllCookies', 'removeSessionCookies']);
  const calledMethodName = (expression) => {
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
    if (
      ts.isElementAccessExpression(expression) &&
      expression.argumentExpression &&
      ts.isStringLiteralLike(expression.argumentExpression)
    ) {
      return expression.argumentExpression.text;
    }
    return ts.isIdentifier(expression) ? expression.text : null;
  };
  const visit = (node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && isWebViewTag(node.tagName)) {
      for (const attribute of node.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attribute)) {
          issues.push({
            code: 'global-webview-state-owner',
            message: `${relativeFile} 不得向功能 WebView 透传可能包含全局清理能力的 props`
          });
          continue;
        }
        if (!ts.isJsxAttribute(attribute) || attribute.name.getText(sourceFile) !== 'incognito') continue;
        const explicitlyFalse =
          attribute.initializer &&
          ts.isJsxExpression(attribute.initializer) &&
          attribute.initializer.expression?.kind === ts.SyntaxKind.FalseKeyword;
        if (!explicitlyFalse) {
          issues.push({
            code: 'global-webview-state-owner',
            message: `${relativeFile} 不得让功能 WebView 通过 incognito 清理进程级 Cookie 与缓存`
          });
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const methodName = calledMethodName(node.expression);
      const clearsSharedState = methodName && processGlobalCleanupMethods.has(methodName);
      const clearsSharedCache = methodName === 'clearCache' && node.arguments[0]?.kind !== ts.SyntaxKind.FalseKeyword;
      if (clearsSharedState || clearsSharedCache) {
        issues.push({
          code: 'global-webview-state-owner',
          message: `${relativeFile} 不得调用进程级 WebView 清理能力：${methodName}`
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return issues;
}

function globalWebViewPluginIssues(projectRoot) {
  const nativeRoots = ['plugins', 'modules', 'patches'].map((name) => path.join(projectRoot, name)).filter(existsSync);
  const forbidden = [
    /\bremoveAllCookies\s*\(/g,
    /\bremoveSessionCookies\s*\(/g,
    /\bdeleteAllData\s*\(/g,
    /\.clearCache\s*\(\s*true\s*\)/g
  ];
  const pluginFiles = (directory, extension) =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory())
        return ['build', 'node_modules', '.gradle'].includes(entry.name) ? [] : pluginFiles(entryPath, extension);
      return entry.isFile() && extension.test(entry.name) ? [entryPath] : [];
    });
  return nativeRoots
    .flatMap((root) => pluginFiles(root, path.basename(root) === 'patches' ? /\.patch$/ : /\.(js|kt|java)$/))
    .flatMap((pluginPath) => {
      const contents = readFileSync(pluginPath, 'utf8');
      const sourceText = pluginPath.endsWith('.patch')
        ? contents
            .split(/\r?\n/)
            .filter((line) => line.startsWith('+') && !line.startsWith('+++ '))
            .map((line) => line.slice(1))
            .join('\n')
        : contents;
      const pluginFile = path.relative(projectRoot, pluginPath).replaceAll('\\', '/');
      return forbidden.flatMap((pattern) =>
        [...sourceText.matchAll(pattern)].map(() => ({
          code: 'global-webview-state-owner',
          message: `${pluginFile} 不得调用进程级 WebView 清理能力`
        }))
      );
    });
}

function importedRawStateHooks(sourceFile) {
  const hooks = new Set();
  const reactNamespaces = new Set();

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== 'react') continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) reactNamespaces.add(clause.name.text);
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      reactNamespaces.add(clause.namedBindings.name.text);
    } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        const importedName = element.propertyName?.text || element.name.text;
        if (FORBIDDEN_RAW_STATE_HOOKS.has(importedName)) hooks.add(importedName);
      }
    }
  }

  const visit = (node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      reactNamespaces.has(node.expression.text) &&
      FORBIDDEN_RAW_STATE_HOOKS.has(node.name.text)
    ) {
      hooks.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...hooks];
}

function appRuntimeImportIssues(sourceFile, fromFile) {
  if (fromFile !== 'app/useAppRuntime.ts' && fromFile !== 'app/useAppRuntime.tsx') return [];
  const issues = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!isInternalSpecifier(specifier)) continue;
    if (/(?:^|\/)components(?:\/|$)/.test(specifier) || /Screen$/.test(moduleName(specifier))) {
      issues.push({
        code: 'app-runtime-presentation-import',
        message: `${fromFile} 不得依赖 Screen/component：${specifier}`
      });
    }
    const namedImports = statement.importClause?.namedBindings;
    const typeOnlyImport =
      statement.importClause?.isTypeOnly ||
      (namedImports && ts.isNamedImports(namedImports) && namedImports.elements.every((element) => element.isTypeOnly));
    if (/^@\/features\/[^/]+\/[^/]*Route$/.test(specifier) && !typeOnlyImport) {
      issues.push({
        code: 'app-runtime-route-value-import',
        message: `${fromFile} 对 route entry 只允许 type import：${specifier}`
      });
    }
  }
  return issues;
}

function lastEntityName(name) {
  return ts.isIdentifier(name) ? name.text : name.name.text;
}

function routeRuntimeProjectionIssues(sourceFile, fromFile) {
  const issues = [];
  const visitRuntimeType = (node, ownerName) => {
    if (
      ts.isTypeReferenceNode(node) &&
      lastEntityName(node.typeName) === 'ComponentProps' &&
      node.typeArguments?.some(
        (argument) => ts.isTypeQueryNode(argument) && lastEntityName(argument.exprName).endsWith('Screen')
      )
    ) {
      issues.push({
        code: 'route-runtime-screen-projection',
        message: `${fromFile} 的 ${ownerName} 不得投影 Screen ComponentProps`
      });
    }
    ts.forEachChild(node, (child) => visitRuntimeType(child, ownerName));
  };
  for (const statement of sourceFile.statements) {
    if (
      (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) &&
      /RouteRuntime/.test(statement.name.text)
    ) {
      visitRuntimeType(statement, statement.name.text);
    }
  }
  return issues;
}

function rawAccountSessionIssues(sourceFile, fromFile) {
  const issues = [];
  const report = () => {
    if (issues.length === 0) {
      issues.push({ code: 'raw-account-session', message: `${fromFile} 不得读取 accountRuntime.session` });
    }
  };
  const visit = (node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'accountRuntime' &&
      node.name.text === 'session'
    ) {
      report();
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'accountRuntime' &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === 'session'
    ) {
      report();
    } else if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === 'accountRuntime' &&
      ts.isObjectBindingPattern(node.name) &&
      node.name.elements.some((element) => (element.propertyName || element.name).getText(sourceFile) === 'session')
    ) {
      report();
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return issues;
}

function rawAccountCapabilityProjectionIssues(sourceFile, fromFile) {
  if (fromFile !== 'features/account/useAccountRuntime.ts') return [];
  const issues = [];
  const accountRuntime = sourceFile.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'useAccountRuntime'
  );
  const runtimeReturn = accountRuntime?.body?.statements.find(
    (statement) => ts.isReturnStatement(statement) && ts.isObjectLiteralExpression(statement.expression)
  );
  if (
    !runtimeReturn ||
    !ts.isReturnStatement(runtimeReturn) ||
    !ts.isObjectLiteralExpression(runtimeReturn.expression)
  ) {
    return [{ code: 'account-runtime-groups', message: `${fromFile} 必须直接返回 AccountRuntime 四能力组` }];
  }
  const runtimeProperties = runtimeReturn.expression.properties;
  const runtimePropertyNames = runtimeProperties
    .map((property) => property.name?.getText(sourceFile).replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
  if (
    runtimeProperties.some(ts.isSpreadAssignment) ||
    runtimePropertyNames.length !== ACCOUNT_RUNTIME_GROUP_CAPABILITIES.size ||
    runtimePropertyNames.some((name) => !ACCOUNT_RUNTIME_GROUP_CAPABILITIES.has(name)) ||
    [...ACCOUNT_RUNTIME_GROUP_CAPABILITIES.keys()].some((name) => !runtimePropertyNames.includes(name))
  ) {
    issues.push({ code: 'account-runtime-groups', message: `${fromFile} 顶层只允许 read/write/center/hosts` });
  }
  for (const [group, allowed] of ACCOUNT_RUNTIME_GROUP_CAPABILITIES) {
    const property = runtimeProperties.find(
      (candidate) => candidate.name?.getText(sourceFile).replace(/^['"]|['"]$/g, '') === group
    );
    const code = `raw-account-${group === 'hosts' ? 'host' : group}-capability`;
    if (!property || !ts.isPropertyAssignment(property) || !ts.isObjectLiteralExpression(property.initializer)) {
      issues.push({ code, message: `${fromFile} 的 ${group} 必须内联显式能力投影` });
      continue;
    }
    for (const capability of property.initializer.properties) {
      const name = capability.name?.getText(sourceFile).replace(/^['"]|['"]$/g, '');
      if (ts.isSpreadAssignment(capability) || !name || !allowed.has(name)) {
        issues.push({
          code,
          message: `${fromFile} 的 ${group} 不得暴露 Account 内部状态：${name || 'spread'}`
        });
      }
    }
    const visitNested = (node) => {
      const name = node.name?.getText?.(sourceFile).replace(/^['"]|['"]$/g, '');
      if (
        (ts.isSpreadAssignment(node) ||
          (name && FORBIDDEN_ACCOUNT_ESCAPE_MEMBER.test(name)) ||
          (group === 'center' && name && FORBIDDEN_ACCOUNT_CENTER_WRITE_MEMBER.has(name))) &&
        node !== property
      ) {
        issues.push({ code, message: `${fromFile} 的 ${group} 不得嵌套 raw 状态或跨 owner 能力：${name || 'spread'}` });
      }
      ts.forEachChild(node, visitNested);
    };
    visitNested(property.initializer);
  }
  return issues;
}

function behaviorTestSourceReadIssues(projectRoot) {
  const issues = [];
  for (const relativeDirectory of ['tests/integration', 'tests/ui']) {
    const directory = path.join(projectRoot, relativeDirectory);
    for (const filePath of listCodeFiles(directory)) {
      const sourceText = readFileSync(filePath, 'utf8');
      const sourceFile = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      );
      const importsProductionSource = sourceFile.statements.some((statement) => {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) return false;
        if (!['fs', 'fs/promises', 'node:fs', 'node:fs/promises'].includes(statement.moduleSpecifier.text)) {
          return false;
        }
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) return /\breadFile(?:Sync)?\b/.test(sourceText);
        if (bindings && ts.isNamedImports(bindings)) {
          return bindings.elements.some((element) =>
            ['readFile', 'readFileSync'].includes(element.propertyName?.text || element.name.text)
          );
        }
        return /\breadFile(?:Sync)?\b/.test(sourceText);
      });
      if (importsProductionSource) {
        issues.push({
          code: 'behavior-test-source-read',
          message: `${path.relative(projectRoot, filePath).replaceAll('\\', '/')} 不得读取生产源码字符串证明行为`
        });
      }
    }
  }
  return issues;
}

function isInternalSpecifier(specifier) {
  return specifier.startsWith('@/') || specifier.startsWith('.');
}

function moduleName(modulePath) {
  const withoutExtension = modulePath.replace(/(?:\.android|\.native)?\.(?:tsx?|cjs)$/, '');
  return path.posix.basename(withoutExtension);
}

function compositionIssue(fromFile, specifier) {
  if (!isInternalSpecifier(specifier)) return null;
  if (fromFile === 'app/AppComposition.tsx' && !APP_COMPOSITION_ALLOWED_INTERNAL_IMPORTS.has(specifier)) {
    return {
      code: 'app-composition-import',
      message: `${fromFile} 只能依赖深 runtime、全局 owner host 与 AppRoutes：${specifier}`
    };
  }
  if (fromFile === 'app/AppRoutes.tsx' && !APP_ROUTES_ALLOWED_INTERNAL_IMPORTS.has(specifier)) {
    return {
      code: 'app-routes-import',
      message: `${fromFile} 只能映射 feature route entry：${specifier}`
    };
  }
  if (fromFile === 'app/AppNavigator.tsx' && specifier.startsWith('@/features/')) {
    return {
      code: 'app-navigator-feature',
      message: `${fromFile} 不得依赖 feature：${specifier}`
    };
  }
  if (fromFile === 'app/useAppTheme.ts' && specifier.startsWith('@/features/')) {
    return {
      code: 'app-theme-feature-import',
      message: `${fromFile} 不得依赖 feature：${specifier}`
    };
  }
  return null;
}

function resolveInternalModule(fromFile, specifier, srcDir, filesByPath) {
  let basePath;
  if (specifier.startsWith('@/')) {
    basePath = path.join(srcDir, specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    basePath = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }

  const candidates = [
    basePath,
    ...METRO_RESOLUTION_EXTENSIONS.map((extension) => `${basePath}${extension}`),
    ...METRO_RESOLUTION_EXTENSIONS.map((extension) => path.join(basePath, `index${extension}`))
  ];
  for (const candidate of candidates) {
    const target = filesByPath.get(normalizedPath(candidate));
    if (target) return target;
  }
  return null;
}

function moduleParts(relativeFile) {
  return relativeFile.split('/');
}

function ownershipUnit(relativeFile) {
  const [root, owner] = moduleParts(relativeFile);
  if (root === 'app') return root;
  return owner && relativeFile.includes('/') && moduleParts(relativeFile).length > 2 ? `${root}/${owner}` : root;
}

function importStyleIssue(fromFile, toFile, specifier) {
  const sameUnit = ownershipUnit(fromFile) === ownershipUnit(toFile);
  if (sameUnit && specifier.startsWith('@/')) {
    return {
      code: 'import-style',
      message: `${fromFile} 在同一模块内应使用相对路径导入 ${toFile}`
    };
  }
  if (!sameUnit && specifier.startsWith('.')) {
    return {
      code: 'import-style',
      message: `${fromFile} 跨模块应使用 @/ 导入 ${toFile}`
    };
  }
  return null;
}

function dependencyIssue(fromFile, toFile) {
  const fromParts = moduleParts(fromFile);
  const toParts = moduleParts(toFile);
  const fromRoot = fromParts[0];
  const toRoot = toParts[0];
  if (!ALLOWED_DEPENDENCIES[fromRoot]?.has(toRoot)) {
    return {
      code: 'dependency-direction',
      message: `${fromFile} 不得依赖 ${toFile}`
    };
  }
  if (fromRoot === 'features' && toRoot === 'features' && fromParts[1] !== toParts[1]) {
    return {
      code: 'cross-feature',
      message: `${fromFile} 不得跨 feature 依赖 ${toFile}`
    };
  }
  if (
    isProductionSourceFile(fromFile) &&
    fromRoot === 'features' &&
    toRoot === 'sources' &&
    toParts.length > 2 &&
    !LEGACY_FEATURE_SOURCE_INTERNAL_IMPORTS.has(`${fromFile} -> ${toFile}`)
  ) {
    return {
      code: 'features-no-source-internals',
      message: `${fromFile} 不得直接依赖 source adapter 内部模块 ${toFile}，请通过 @/domain/ 或 @/sources/<gateway> 共享契约`
    };
  }
  if (fromRoot === 'sources' && toRoot === 'sources') {
    const fromProvider = fromParts.length > 2 ? fromParts[1] : null;
    const toProvider = toParts.length > 2 ? toParts[1] : null;
    if (toProvider && PROVIDER_MODULES.has(toProvider) && fromProvider !== toProvider && fromProvider !== null) {
      return {
        code: 'cross-provider',
        message: `${fromFile} 不得横向依赖 provider ${toFile}`
      };
    }
  }
  return null;
}

export function findDependencyCycles(graph) {
  let nextIndex = 0;
  const indices = new Map();
  const lowLinks = new Map();
  const stack = [];
  const onStack = new Set();
  const cycles = [];

  const visit = (node) => {
    indices.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const dependency of graph.get(node) || []) {
      if (!indices.has(dependency)) {
        visit(dependency);
        lowLinks.set(node, Math.min(lowLinks.get(node), lowLinks.get(dependency)));
      } else if (onStack.has(dependency)) {
        lowLinks.set(node, Math.min(lowLinks.get(node), indices.get(dependency)));
      }
    }

    if (lowLinks.get(node) !== indices.get(node)) return;
    const component = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    if (component.length > 1 || graph.get(node)?.has(node)) cycles.push(component.sort());
  };

  for (const node of graph.keys()) {
    if (!indices.has(node)) visit(node);
  }
  return cycles;
}

export function analyzeArchitecture(srcDir) {
  const resolvedSrcDir = path.resolve(srcDir);
  const issues = [];
  const bootstrap = path.resolve(resolvedSrcDir, '..', 'App.tsx');
  if (existsSync(bootstrap)) {
    const source = ts.createSourceFile(bootstrap, readFileSync(bootstrap, 'utf8'), ts.ScriptTarget.Latest, true);
    for (const hook of importedRawStateHooks(source)) {
      issues.push({ code: 'app-root-state-hook', message: `App.tsx 不得持有 React 业务状态 hook：${hook}` });
    }
    for (const specifier of importedModuleSpecifiers(source)) {
      if (
        isInternalSpecifier(specifier) &&
        !['@/app/AppComposition', '@/platform/query/serverState'].includes(specifier)
      ) {
        issues.push({
          code: 'app-root-import',
          message: `App.tsx 只能直接装配 AppComposition 与 Query 客户端：${specifier}`
        });
      }
    }
  }
  const entries = existsSync(resolvedSrcDir) ? readdirSync(resolvedSrcDir, { withFileTypes: true }) : [];
  const rootDirectories = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));

  for (const requiredRoot of ROOT_MODULES) {
    if (!rootDirectories.has(requiredRoot)) {
      issues.push({ code: 'missing-root', message: `缺少 src/${requiredRoot}/` });
    }
  }
  for (const entry of entries) {
    if (entry.isFile()) {
      issues.push({ code: 'root-file', message: `src/ 根目录不得包含源码文件：${entry.name}` });
    } else if (entry.isDirectory() && !ROOT_MODULE_SET.has(entry.name)) {
      issues.push({ code: 'unexpected-root', message: `src/ 仅允许六类 ownership 目录：${entry.name}/` });
    }
  }

  const files = listCodeFiles(resolvedSrcDir);
  const filesByPath = new Map(files.map((file) => [normalizedPath(file), file]));
  const graph = new Map(files.map((file) => [relativePath(resolvedSrcDir, file), new Set()]));

  for (const file of files) {
    const sourceFile = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const fromFile = relativePath(resolvedSrcDir, file);
    if (/\/index\.(?:tsx?|cjs)$/.test(`/${fromFile}`)) {
      issues.push({ code: 'barrel', message: `禁止 barrel 文件：${fromFile}` });
    }
    if (fromFile === 'app/useAppRuntime.ts' || fromFile === 'app/useAppRuntime.tsx') {
      for (const hook of importedRawStateHooks(sourceFile)) {
        issues.push({ code: 'app-runtime-state-hook', message: `${fromFile} 不得持有 React 业务状态 hook：${hook}` });
      }
    }
    issues.push(...appRuntimeImportIssues(sourceFile, fromFile));
    issues.push(...routeRuntimeProjectionIssues(sourceFile, fromFile));
    issues.push(...rawAccountSessionIssues(sourceFile, fromFile));
    issues.push(...rawAccountCapabilityProjectionIssues(sourceFile, fromFile));
    issues.push(...accountSnapshotOwnershipIssues(sourceFile, fromFile));
    issues.push(...domainIoIssues(sourceFile, fromFile));
    issues.push(...productionOwnerAstIssues(sourceFile, fromFile));
    issues.push(...globalWebViewStateIssues(sourceFile, fromFile));
    for (const specifier of importedModuleSpecifiers(sourceFile)) {
      issues.push(...externalBoundaryIssues(fromFile, specifier));
      const appIssue = compositionIssue(fromFile, specifier);
      if (appIssue) issues.push(appIssue);
      const target = resolveInternalModule(file, specifier, resolvedSrcDir, filesByPath);
      if (!target) continue;
      const toFile = relativePath(resolvedSrcDir, target);
      if (fromFile === 'app/AppNavigator.tsx' && toFile.startsWith('features/')) {
        issues.push({ code: 'app-navigator-feature', message: `${fromFile} 不得依赖 feature：${toFile}` });
      }
      graph.get(fromFile).add(toFile);
      const styleIssue = importStyleIssue(fromFile, toFile, specifier);
      if (styleIssue) issues.push(styleIssue);
      const issue = dependencyIssue(fromFile, toFile);
      if (issue) issues.push(issue);
    }
  }

  issues.push(...behaviorTestSourceReadIssues(path.dirname(resolvedSrcDir)));
  issues.push(...globalWebViewPluginIssues(path.dirname(resolvedSrcDir)));

  for (const cycle of findDependencyCycles(graph)) {
    issues.push({ code: 'cycle', message: `检测到依赖环：${cycle.join(' -> ')}` });
  }

  return { files: files.map((file) => relativePath(resolvedSrcDir, file)), graph, issues };
}

export function findReverseImpact(graph, rawTargets) {
  const reverse = new Map();
  for (const [from, dependencies] of graph) {
    if (!reverse.has(from)) reverse.set(from, new Set());
    for (const to of dependencies) {
      if (!reverse.has(to)) reverse.set(to, new Set());
      reverse.get(to).add(from);
    }
  }
  const allModules = [...graph.keys()];
  const normalizedTargets = [];
  const missing = [];
  for (const raw of rawTargets) {
    const clean = raw
      .replaceAll('\\', '/')
      .replace(/^\.\//, '')
      .replace(/^src\//, '')
      .replace(/\/$/, '');
    if (graph.has(clean)) {
      normalizedTargets.push(clean);
      continue;
    }
    const prefix = `${clean}/`;
    const matched = allModules.filter((candidate) => candidate.startsWith(prefix));
    if (matched.length > 0) {
      normalizedTargets.push(...matched);
    } else {
      missing.push(raw);
    }
  }
  const targetSet = new Set(normalizedTargets);
  const direct = new Set();
  const transitive = new Set();
  const queue = [];
  for (const target of targetSet) {
    for (const caller of reverse.get(target) || []) {
      if (!targetSet.has(caller)) {
        direct.add(caller);
        if (!transitive.has(caller)) {
          transitive.add(caller);
          queue.push(caller);
        }
      }
    }
  }
  while (queue.length > 0) {
    const current = queue.shift();
    for (const caller of reverse.get(current) || []) {
      if (!targetSet.has(caller) && !transitive.has(caller)) {
        transitive.add(caller);
        queue.push(caller);
      }
    }
  }
  return {
    targets: [...targetSet].sort(),
    missing,
    direct: [...direct].sort(),
    transitive: [...transitive].sort()
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const impactIndex = args.indexOf('--impact');
  const result = analyzeArchitecture(path.join(process.cwd(), 'src'));
  if (impactIndex >= 0) {
    const asJson = args.includes('--json');
    const targets = args.slice(impactIndex + 1).filter((arg) => arg !== '--json');
    if (targets.length === 0) {
      console.error('Usage: node scripts/check-architecture.mjs --impact [--json] <src-relative-file-or-dir> ...');
      process.exitCode = 1;
    } else {
      const impact = findReverseImpact(result.graph, targets);
      if (asJson) {
        console.log(JSON.stringify(impact, null, 2));
      } else {
        console.log(`Targets (${impact.targets.length}): ${impact.targets.join(', ') || '(none)'}`);
        console.log(`Direct dependents (${impact.direct.length}):`);
        for (const file of impact.direct) console.log(`  ${file}`);
        console.log(`Transitive dependents (${impact.transitive.length}):`);
        for (const file of impact.transitive) console.log(`  ${file}`);
      }
      if (impact.missing.length > 0) {
        console.error(`Unknown module target(s): ${impact.missing.join(', ')}`);
        process.exitCode = 1;
      }
    }
  } else if (result.issues.length > 0) {
    for (const issue of result.issues) console.error(`[${issue.code}] ${issue.message}`);
    process.exitCode = 1;
  } else {
    console.log(`Architecture check passed (${result.files.length} modules).`);
  }
}
