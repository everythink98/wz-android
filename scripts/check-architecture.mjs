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
  '@/ui/controls/AppDialogHost',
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
  '@/features/more/ReadingSettingsRoute',
  '@/features/more/NetworkSettingsRoute',
  '@/features/more/NodeSeekCreditsRoute',
  '@/features/more/LinuxDoCreditRoute',
  '@/features/store/StoreRoute',
  '@/features/store/StoreRouteRuntime',
  '@/features/more/MoreRouteRuntime',
  '@/features/notifications/NotificationRoute',
  '@/features/notifications/NotificationDetailRoute',
  '@/features/notifications/NotificationSettingsRoute',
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
  'platform/storage/nodeImageCredentials.ts',
  'platform/storage/storeCredentials.ts',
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
  'platform/storage/composerPreferences.ts'
]);
const FORBIDDEN_PAPER_PRIMITIVES = new Set(['Button', 'IconButton', 'TextInput', 'Switch']);
const THEME_PALETTE_HEX_PATTERN =
  /#(?:1677ff|0958d9|5b9cff|18191b|f9f9fb|111113|1c2024|edeef0|60646c|b0b4ba|e8e8ec|2e3135|ce2c31|ff9592)\b/i;
const STRICT_DOMAIN_MODEL_FILES = new Set(['domain/forum/models.ts', 'domain/notifications/models.ts']);
const STORE_ORDER_STORAGE = 'platform/storage/storeOrderJournal';
const STORE_OWNERS = new Map([
  ['platform/storage/storeCredentials', 'sources/storeAuthorization.ts'],
  [STORE_ORDER_STORAGE, 'sources/linuxdo/storeOrders.ts'],
  ['sources/storeAuthorization', 'features/account']
]);
const NAVIGATION_CONTAINER_ALLOWED_FILES = new Set(['app/AppNavigator.tsx']);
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
  'linuxDoCredit',
  'store'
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

function violation(code, message) {
  return { code, message };
}

function accountSnapshotOwnershipIssues(sourceFile, fromFile) {
  const sourceText = sourceFile.text;
  const issues = [];
  if (sourceText.includes('setSiteSessionStates')) {
    issues.push(violation('account-snapshot-owner', `${fromFile} 不得恢复 workflow session 镜像`));
  }
  if (
    fromFile !== 'features/account/useAccountStatusController.ts' &&
    /setQueryData(?:<[^>]+>)?\s*\(\s*accountQueryKeys\.snapshot\s*\(/s.test(sourceText)
  ) {
    issues.push(violation('account-snapshot-owner', `${fromFile} 不得绕过 Account snapshot commit seam`));
  }
  if (fromFile === 'platform/query/serverState.ts') {
    const declaration = sourceFile.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => statement.declarationList.declarations)
      .find((candidate) => ts.isIdentifier(candidate.name) && candidate.name.text === 'accountQueryKeys');
    const keyText = declaration?.initializer?.getText(sourceFile) || '';
    if (!keyText.includes("['account', source, 'snapshot']") || keyText.includes('sessionEpoch')) {
      issues.push(
        violation('account-query-key', `${fromFile} 的 Account snapshot key 必须稳定且不得包含 sessionEpoch`)
      );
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

function collectModuleImports(sourceFile, inspectNode) {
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
    inspectNode?.(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function isGlobalReference(node, checker) {
  const parent = node.parent;
  const isGlobalObject = (value) =>
    value &&
    ts.isIdentifier(value) &&
    ['globalThis', 'global', 'window', 'self'].includes(value.text) &&
    !checker.getSymbolAtLocation(value)?.declarations?.length;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return isGlobalObject(parent.expression);
  if (ts.isBindingElement(parent) && (parent.propertyName ?? parent.name) === node) {
    const declaration = parent.parent.parent;
    return isGlobalObject(declaration.initializer);
  }
  const symbol = ts.isShorthandPropertyAssignment(parent)
    ? checker.getShorthandAssignmentValueSymbol(parent)
    : checker.getSymbolAtLocation(node);
  return !symbol?.declarations?.length;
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
  if (matchesPackage(specifier, 'react-native/Libraries/Alert')) {
    issues.push(violation('app-dialog-required', `${fromFile} 请通过 AppDialog 显示提示和确认`));
  }
  if (fromFile.startsWith('domain/') && FORBIDDEN_DOMAIN_EXTERNAL_IMPORT.test(specifier)) {
    issues.push(violation('domain-external-boundary', `${fromFile} 的 domain 层不得依赖 UI/平台外部包：${specifier}`));
  }
  if (fromFile.startsWith('sources/') && FORBIDDEN_SOURCES_EXTERNAL_IMPORT.test(specifier)) {
    issues.push(violation('sources-no-ui-runtime', `${fromFile} 的 sources 层不得依赖 React/UI 运行时：${specifier}`));
  }
  if (
    matchesPackage(specifier, 'react-native-webview') &&
    !fromFile.startsWith('features/account/') &&
    !WEBVIEW_HOST_ALLOWED_FILES.has(fromFile)
  ) {
    issues.push(violation('webview-host-owner', `${fromFile} 不得直接创建未授权的 WebView 宿主`));
  }
  if (matchesPackage(specifier, 'expo-blur') && fromFile !== 'ui/navigation/NavigationGlass.tsx') {
    issues.push(violation('glass-owner', `${fromFile} 不得绕过 NavigationGlass 直接依赖 expo-blur`));
  }
  if (
    matchesPackage(specifier, 'expo-sqlite') &&
    !fromFile.startsWith('platform/storage/') &&
    !fromFile.startsWith('platform/persistence/')
  ) {
    issues.push(violation('storage-owner-boundary', `${fromFile} 不得绕过 platform 存储 owner 直接依赖 expo-sqlite`));
  }
  if (matchesPackage(specifier, 'expo-secure-store') && !SECURE_STORE_ALLOWED_FILES.has(fromFile)) {
    issues.push(
      violation('storage-owner-boundary', `${fromFile} 不得绕过凭据/代理存储 owner 直接依赖 expo-secure-store`)
    );
  }
  if (
    matchesPackage(specifier, '@react-native-async-storage/async-storage') &&
    !ASYNC_STORAGE_ALLOWED_FILES.has(fromFile)
  ) {
    issues.push(violation('storage-owner-boundary', `${fromFile} 不得绕过持久化存储 owner 直接依赖 AsyncStorage`));
  }
  return issues;
}

function isUrlReceiver(expression) {
  return (
    (ts.isIdentifier(expression) && URL_PASSWORD_RECEIVER_NAMES.has(expression.text)) ||
    (ts.isNewExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === 'URL')
  );
}

function isPasswordDestructuringElement(node) {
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
}

function readsPassword(node) {
  return (
    (ts.isPropertyAccessExpression(node) && node.name.text === 'password') ||
    (ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === 'password')
  );
}

function collectPasswordAlias(node, names) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    const init = node.initializer;
    if (readsPassword(init) && !isUrlReceiver(init.expression)) names.add(node.name.text);
  } else if (isPasswordDestructuringElement(node) && ts.isIdentifier(node.name)) names.add(node.name.text);
}

// Stop at the import or re-export that names the external module. Its
// declarations are intentionally outside the local architecture program.
function bindingDeclaration(symbol, checker) {
  const seen = new Set();
  while (symbol && symbol.flags & ts.SymbolFlags.Alias && !seen.has(symbol)) {
    seen.add(symbol);
    const next = checker.getImmediateAliasedSymbol(symbol);
    if (!next?.declarations?.length) break;
    symbol = next;
  }
  const declaration = symbol?.declarations?.[0];
  if (!declaration) return;
  // The binder uses the assignment for module.exports and its left side for named exports.
  const assignment = ts.isBinaryExpression(declaration) ? declaration : declaration.parent;
  if (
    !assignment ||
    !ts.isBinaryExpression(assignment) ||
    assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
    (assignment !== declaration && assignment.left !== declaration)
  )
    return declaration;
  let root = assignment.left;
  while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = root.expression;
  if (!ts.isIdentifier(root) || (root.text !== 'module' && root.text !== 'exports')) return declaration;
  // CommonJS supplies synthetic bindings. A local declaration with the same name is unrelated.
  const binding = checker.resolveName(root.text, root, ts.SymbolFlags.Value, true);
  if (binding?.declarations?.some((item) => !ts.isSourceFile(item) && !ts.isIdentifier(item))) return;
  return assignment.right;
}

const NATIVE_LOADERS = new Set([
  'expo.requireNativeModule',
  'expo.requireOptionalNativeModule',
  'expo-modules-core.requireNativeModule',
  'expo-modules-core.requireOptionalNativeModule',
  'react-native.TurboModuleRegistry.get',
  'react-native.TurboModuleRegistry.getEnforcing'
]);
const NATIVE_REGISTRIES = new Set([
  'expo.modules',
  'global.expo.modules',
  'globalThis.expo.modules',
  'react-native.NativeModules',
  'expo-modules-core.NativeModulesProxy'
]);

// Follow the same declarations for loader functions, registries and their string keys.
// External libraries stay outside the program, so only their native API paths are relevant.
function createNativeOrderCheck(checker, localModule) {
  const nativePaths = new Set();
  for (const api of [...NATIVE_LOADERS, ...NATIVE_REGISTRIES]) {
    const parts = api.split('.');
    while (parts.length) {
      nativePaths.add(parts.join('.'));
      parts.pop();
    }
  }
  const native = (name) => (nativePaths.has(name) ? { binding: name } : undefined);
  function moduleReference(node, specifier, seen) {
    if (!specifier) return;
    if (!isInternalSpecifier(specifier)) return native(specifier);
    const source = localModule(node.getSourceFile().fileName, specifier);
    if (source) return value(source, seen);
  }

  function member(base, key, seen) {
    if (!base || !key) return;
    if (base.binding) return native(`${base.binding}.${key}`);
    if (base.object) {
      const property = checker.getPropertyOfType(checker.getTypeAtLocation(base.object), key);
      return value(bindingDeclaration(property, checker), seen);
    }
    const source = base.source;
    const owner = base.enumType ?? (source && checker.getSymbolAtLocation(source));
    const exported = owner && checker.getExportsOfModule(owner).find((item) => item.name === key);
    if (exported) return value(bindingDeclaration(exported, checker), seen);
    if (!source) return;
    // TypeScript cannot enumerate external star exports without loading their declarations.
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || statement.exportClause || statement.isTypeOnly || seen.has(statement))
        continue;
      const branch = new Set(seen).add(statement);
      const target = moduleReference(statement, statement.moduleSpecifier?.text, branch);
      const forwarded = member(target, key, branch);
      if (forwarded) return forwarded;
    }
  }

  function selection(node, seen) {
    // A destructuring declaration and an assignment have different ASTs.
    // Follow the source expression through nested object patterns in either form.
    if (ts.isBindingElement(node) || ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const declaration = node.parent.parent;
      let owner;
      if (ts.isBindingElement(node)) owner = ts.isBindingElement(declaration) ? declaration : declaration.initializer;
      else if (
        ts.isBinaryExpression(declaration) &&
        declaration.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        declaration.left === node.parent
      )
        owner = declaration.right;
      else if (
        ts.isPropertyAssignment(declaration) &&
        declaration.initializer === node.parent &&
        selection(declaration, seen)
      )
        owner = declaration;
      else return;
      const property = ts.isBindingElement(node) ? (node.propertyName ?? node.name) : node.name;
      const key = ts.isComputedPropertyName(property)
        ? value(property.expression, new Set(seen))?.literal
        : property.text;
      return { owner, key };
    }
    if (ts.isPropertyAccessExpression(node)) return { owner: node.expression, key: node.name.text };
    if (ts.isElementAccessExpression(node)) {
      return { owner: node.expression, key: value(node.argumentExpression, new Set(seen))?.literal };
    }
  }

  function value(node, seen = new Set()) {
    node = unwrapProjection(node);
    if (!node || seen.has(node)) return;
    seen.add(node);
    const resolve = (expression) => value(expression, seen);
    if (ts.isStringLiteralLike(node)) return { literal: node.text };
    if (ts.isIdentifier(node)) {
      const declaration = bindingDeclaration(checker.getSymbolAtLocation(node), checker);
      return declaration ? resolve(declaration) : native(node.text);
    }
    if (ts.isSourceFile(node)) {
      const assignment = checker.getSymbolAtLocation(node)?.exports?.get(ts.InternalSymbolName.ExportEquals);
      return assignment ? resolve(bindingDeclaration(assignment, checker)) : { source: node };
    }
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const declaration = ts.isImportSpecifier(node) ? node.parent.parent.parent : node.parent.parent;
      return member(
        moduleReference(node, declaration.moduleSpecifier?.text, seen),
        (node.propertyName ?? node.name).text,
        seen
      );
    }
    if (ts.isNamespaceImport(node)) return moduleReference(node, node.parent.parent.moduleSpecifier.text, seen);
    if (ts.isNamespaceExport(node) || ts.isImportClause(node))
      return moduleReference(node, node.parent.moduleSpecifier?.text, seen);
    if (ts.isVariableDeclaration(node)) return resolve(node.initializer);
    if (ts.isEnumDeclaration(node)) return { enumType: checker.getSymbolAtLocation(node.name) };
    if (ts.isEnumMember(node)) {
      const constant = checker.getConstantValue(node);
      if (typeof constant === 'string') return { literal: constant };
    }
    const selected = selection(node, seen);
    if (selected) return member(resolve(selected.owner), selected.key, seen);
    if (ts.isPropertyAssignment(node)) return resolve(node.initializer);
    if (ts.isObjectLiteralExpression(node)) return { object: node };
    if (ts.isShorthandPropertyAssignment(node))
      return resolve(bindingDeclaration(checker.getShorthandAssignmentValueSymbol(node), checker));
    if (ts.isAwaitExpression(node) || ts.isExportAssignment(node)) return resolve(node.expression);

    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require' &&
          isGlobalReference(node.expression, checker)))
    )
      return moduleReference(node, resolve(node.arguments[0])?.literal, seen);
  }

  return (node) => {
    if (ts.isCallExpression(node) && value(node.arguments[0])?.literal === 'StoreOrderJournal')
      return NATIVE_LOADERS.has(value(node.expression)?.binding);
    const selected = selection(node);
    return selected?.key === 'StoreOrderJournal' && NATIVE_REGISTRIES.has(value(selected.owner)?.binding);
  };
}

function productionOwnerAstIssues(sourceFile, fromFile, passwordAliasNames, checker, readsNativeOrderJournal) {
  const issues = [];
  const sourceText = sourceFile.text;
  for (const term of RETIRED_USER_FACING_TERMS) {
    if (sourceText.includes(term)) {
      issues.push(violation('retired-user-facing-terms', `${fromFile} 禁止旧用户可见术语：${term}`));
    }
  }
  if (!isProductionSourceFile(fromFile)) return issues;

  let reportedQueryClient = false;
  const queryClientNames = new Set(['QueryClient']);
  const reportQueryClient = () => {
    if (reportedQueryClient) return;
    reportedQueryClient = true;
    issues.push(violation('single-query-client', `${fromFile} 不得创建第二个 QueryClient 实例`));
  };

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.isTypeOnly) continue;

    if (fromFile.startsWith('features/') && matchesPackage(specifier, 'react-native-paper')) {
      if (specifier !== 'react-native-paper') {
        issues.push(violation('paper-primitive-owner', `${fromFile} 不得通过子路径导入绕过共用控件限制：${specifier}`));
      } else {
        if (clause?.name) {
          issues.push(
            violation('paper-primitive-owner', `${fromFile} 不得通过默认导入绕过共用控件限制：react-native-paper`)
          );
        }
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          issues.push(
            violation('paper-primitive-owner', `${fromFile} 不得通过命名空间导入绕过共用控件限制：react-native-paper`)
          );
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue;
            const importedName = element.propertyName?.text || element.name.text;
            if (FORBIDDEN_PAPER_PRIMITIVES.has(importedName)) {
              issues.push(
                violation(
                  'paper-primitive-owner',
                  `${fromFile} 不得直接导入 react-native-paper ${importedName}，请复用 @/ui/controls`
                )
              );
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
  let reportedNativeOrderJournal = false;
  let reportedNavContainer = false;
  let reportedSecretEnv = false;
  let reportedUntypedModel = false;
  let reportedPaperDynamic = false;
  let reportedPasswordOwner = false;
  let reportedPasswordKeyOrJson = false;
  const reportedHexes = new Set();
  const checkHexes =
    (fromFile.startsWith('features/') || fromFile.startsWith('ui/')) && fromFile !== 'ui/theme/tokens.ts';
  const checkUntypedModel = STRICT_DOMAIN_MODEL_FILES.has(fromFile) || fromFile.startsWith('domain/store/');
  const allowPasswordOwner = PASSWORD_ACCESS_ALLOWED_FILES.has(fromFile);
  const isTextChunk = (node) =>
    ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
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

  const checkDialog = createDialogCheck(sourceFile, fromFile, issues, checker);
  const visit = (node, inJsxKey = false, inJsonStringify = false) => {
    checkDialog(node);
    if (!reportedNativeOrderJournal && fromFile !== `${STORE_ORDER_STORAGE}.ts` && readsNativeOrderJournal(node)) {
      reportedNativeOrderJournal = true;
      issues.push(violation('store-owner-boundary', `${fromFile} 不得绕过 ${STORE_ORDER_STORAGE} 读取原生订单模块`));
    }
    const nextInJsxKey = inJsxKey || (ts.isJsxAttribute(node) && node.name.getText(sourceFile) === 'key');
    const nextInJsonStringify = inJsonStringify || isJsonStringifyCall(node);
    const isPasswordRead = readsPassword(node);
    const isPasswordBind = isPasswordDestructuringElement(node);

    if (
      !reportedPasswordOwner &&
      !allowPasswordOwner &&
      ((isPasswordRead && !isUrlReceiver(node.expression)) || isPasswordBind)
    ) {
      reportedPasswordOwner = true;
      issues.push(
        violation(
          'proxy-credential-boundary',
          `${fromFile} 不得在凭据/代理 owner 外读取 .password，派生代理作用域键请使用 @/domain/network/proxyScope`
        )
      );
    }
    if (
      !reportedPasswordKeyOrJson &&
      (nextInJsxKey || nextInJsonStringify) &&
      (isPasswordRead || isPasswordBind || isPasswordValueIdentifier(node))
    ) {
      reportedPasswordKeyOrJson = true;
      issues.push(
        violation(
          'proxy-credential-boundary',
          `${fromFile} 不得将 .password 写入 JSX key 或 JSON.stringify，请使用 @/domain/network/proxyScope`
        )
      );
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
      issues.push(
        violation('paper-primitive-owner', `${fromFile} 不得通过动态导入绕过共用控件限制：${node.arguments[0].text}`)
      );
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
      issues.push(
        violation('cookie-clear-owner', `${fromFile} 不得绕过 Account 清除事务调用 clearManagedLoginCookies`)
      );
    }
    if (
      !reportedNavContainer &&
      !NAVIGATION_CONTAINER_ALLOWED_FILES.has(fromFile) &&
      ts.isIdentifier(node) &&
      node.text === 'NavigationContainer'
    ) {
      reportedNavContainer = true;
      issues.push(
        violation('single-navigation-container', `${fromFile} 不得在 AppNavigator 外使用 NavigationContainer`)
      );
    }
    if (
      !reportedSecretEnv &&
      ((ts.isIdentifier(node) && SECRET_ENV_PATTERN.test(node.text)) ||
        (isTextChunk(node) && SECRET_ENV_PATTERN.test(node.text)))
    ) {
      reportedSecretEnv = true;
      issues.push(violation('no-secret-env-in-src', `${fromFile} 不得引用发布签名密钥环境变量或 .env.release.local`));
    }
    if (checkHexes && isTextChunk(node)) {
      const match = THEME_PALETTE_HEX_PATTERN.exec(node.text);
      if (match && !reportedHexes.has(match[0].toLowerCase())) {
        reportedHexes.add(match[0].toLowerCase());
        issues.push(
          violation('no-theme-hex-literals', `${fromFile} 不得硬编码主题色板字面量 ${match[0]}，请使用 theme token`)
        );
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
        issues.push(
          violation(
            'no-untyped-domain-models',
            `${fromFile} 不得使用无类型 Record<string, unknown|any> 或索引签名绕过领域模型边界`
          )
        );
      }
    }
    ts.forEachChild(node, (child) => visit(child, nextInJsxKey, nextInJsonStringify));
  };
  visit(sourceFile, false, false);
  return issues;
}

function createDialogCheck(sourceFile, fromFile, issues, checker) {
  const hostNames = new Set();
  const nativeNamespaces = new Set();
  let mounts = 0;
  let nativeAlert = false;
  let extraHost = false;
  const isNativeModule = (expr) =>
    (ts.isIdentifier(expr) && nativeNamespaces.has(expr.text)) ||
    (ts.isCallExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      expr.expression.text === 'require' &&
      expr.arguments[0]?.text === 'react-native');
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (statement.moduleSpecifier.text === 'react-native') {
      if (statement.importClause?.name) nativeNamespaces.add(statement.importClause.name.text);
      if (bindings && ts.isNamespaceImport(bindings)) nativeNamespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings))
        nativeAlert ||= bindings.elements.some(
          (item) => !item.isTypeOnly && (item.propertyName ?? item.name).text === 'Alert'
        );
    }
    if (statement.moduleSpecifier.text === '@/ui/controls/AppDialogHost' && bindings) {
      if (ts.isNamespaceImport(bindings)) {
        hostNames.add(`${bindings.name.text}.AppDialogHost`);
      } else {
        for (const item of bindings.elements)
          if ((item.propertyName ?? item.name).text === 'AppDialogHost') hostNames.add(item.name.text);
      }
    }
  }
  return (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer && isNativeModule(node.initializer)) {
      if (ts.isIdentifier(node.name)) nativeNamespaces.add(node.name.text);
      if (ts.isObjectBindingPattern(node.name))
        nativeAlert ||= node.name.elements.some((item) => (item.propertyName ?? item.name).text === 'Alert');
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : node.argumentExpression?.text;
      nativeAlert ||=
        (key === 'Alert' && isNativeModule(node.expression)) ||
        (key === 'alert' &&
          ts.isIdentifier(node.expression) &&
          ['window', 'globalThis', 'global'].includes(node.expression.text) &&
          isGlobalReference(node.expression, checker));
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'alert' &&
      isGlobalReference(node.expression, checker)
    )
      nativeAlert = true;
    if (nativeAlert) {
      issues.push(violation('app-dialog-required', `${fromFile} 请通过 AppDialog 显示提示和确认`));
      nativeAlert = false;
    }
    if (
      hostNames.size &&
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      hostNames.has(node.tagName.getText(sourceFile))
    )
      mounts++;
    if (
      !extraHost &&
      (mounts > 1 ||
        (ts.isIdentifier(node) &&
          node.text === 'attachDialogHost' &&
          fromFile !== 'ui/controls/AppDialogHost.tsx' &&
          fromFile !== 'ui/controls/appDialog.ts'))
    ) {
      extraHost = true;
      issues.push(violation('single-dialog-host', `${fromFile} 只有 AppComposition 可挂载唯一的 AppDialogHost`));
    }
  };
}

function createWebViewStateCheck(sourceFile, relativeFile, issues) {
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
  return (node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && isWebViewTag(node.tagName)) {
      for (const attribute of node.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attribute)) {
          issues.push(
            violation(
              'global-webview-state-owner',
              `${relativeFile} 不得向功能 WebView 透传可能包含全局清理能力的 props`
            )
          );
          continue;
        }
        if (!ts.isJsxAttribute(attribute) || attribute.name.getText(sourceFile) !== 'incognito') continue;
        const explicitlyFalse =
          attribute.initializer &&
          ts.isJsxExpression(attribute.initializer) &&
          attribute.initializer.expression?.kind === ts.SyntaxKind.FalseKeyword;
        if (!explicitlyFalse) {
          issues.push(
            violation(
              'global-webview-state-owner',
              `${relativeFile} 不得让功能 WebView 通过 incognito 清理进程级 Cookie 与缓存`
            )
          );
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const methodName = calledMethodName(node.expression);
      const clearsSharedState = methodName && processGlobalCleanupMethods.has(methodName);
      const clearsSharedCache = methodName === 'clearCache' && node.arguments[0]?.kind !== ts.SyntaxKind.FalseKeyword;
      if (clearsSharedState || clearsSharedCache) {
        issues.push(
          violation('global-webview-state-owner', `${relativeFile} 不得调用进程级 WebView 清理能力：${methodName}`)
        );
      }
    }
  };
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
        [...sourceText.matchAll(pattern)].map(() =>
          violation('global-webview-state-owner', `${pluginFile} 不得调用进程级 WebView 清理能力`)
        )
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
      issues.push(violation('app-runtime-presentation-import', `${fromFile} 不得依赖 Screen/component：${specifier}`));
    }
    const namedImports = statement.importClause?.namedBindings;
    const typeOnlyImport =
      statement.importClause?.isTypeOnly ||
      (namedImports && ts.isNamedImports(namedImports) && namedImports.elements.every((element) => element.isTypeOnly));
    if (/^@\/features\/[^/]+\/[^/]*Route$/.test(specifier) && !typeOnlyImport) {
      issues.push(
        violation('app-runtime-route-value-import', `${fromFile} 对 route entry 只允许 type import：${specifier}`)
      );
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
      issues.push(
        violation('route-runtime-screen-projection', `${fromFile} 的 ${ownerName} 不得投影 Screen ComponentProps`)
      );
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

function readsRawAccountSession(node, sourceFile) {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    if (!ts.isIdentifier(node.expression) || node.expression.text !== 'accountRuntime') return false;
    return ts.isPropertyAccessExpression(node)
      ? node.name.text === 'session'
      : ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'session';
  }
  return (
    ts.isVariableDeclaration(node) &&
    node.initializer &&
    ts.isIdentifier(node.initializer) &&
    node.initializer.text === 'accountRuntime' &&
    ts.isObjectBindingPattern(node.name) &&
    node.name.elements.some((element) => (element.propertyName || element.name).getText(sourceFile) === 'session')
  );
}

function unwrapProjection(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isExpressionWithTypeArguments(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node))
  ) {
    node = node.expression;
  }
  return node;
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
    return [violation('account-runtime-groups', `${fromFile} 必须直接返回 AccountRuntime 四能力组`)];
  }
  const runtimeProperties = runtimeReturn.expression.properties;
  const locals = new Map();
  for (const statement of accountRuntime.body.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer)
        locals.set(declaration.name.text, unwrapProjection(declaration.initializer));
    }
  }
  const runtimePropertyNames = runtimeProperties
    .map((property) => property.name?.getText(sourceFile).replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
  if (
    runtimeProperties.some(ts.isSpreadAssignment) ||
    runtimePropertyNames.length !== ACCOUNT_RUNTIME_GROUP_CAPABILITIES.size ||
    runtimePropertyNames.some((name) => !ACCOUNT_RUNTIME_GROUP_CAPABILITIES.has(name)) ||
    [...ACCOUNT_RUNTIME_GROUP_CAPABILITIES.keys()].some((name) => !runtimePropertyNames.includes(name))
  ) {
    issues.push(violation('account-runtime-groups', `${fromFile} 顶层只允许 read/write/center/hosts`));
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
    const inspected = new Set();
    const visitNested = (node) => {
      if (inspected.has(node)) return;
      inspected.add(node);
      // Follow local object projections and aliases, but don't inspect the internals of hooks or callbacks.
      const value = ts.isShorthandPropertyAssignment(node)
        ? node.name
        : ts.isPropertyAssignment(node)
          ? unwrapProjection(node.initializer)
          : undefined;
      if (value && ts.isIdentifier(value)) {
        let target = locals.get(value.text);
        while (target && ts.isIdentifier(target) && !inspected.has(target)) {
          inspected.add(target);
          target = locals.get(target.text);
        }
        if (target && ts.isObjectLiteralExpression(target)) visitNested(target);
      }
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

function isFixturePath(argument, filePath, projectRoot) {
  if (!argument) return false;
  let target;
  if (ts.isStringLiteralLike(argument)) {
    target = path.resolve(projectRoot, argument.text);
  } else if (ts.isCallExpression(argument) && ts.isPropertyAccessExpression(argument.expression)) {
    const method = argument.expression.name.text;
    if (method !== 'join' && method !== 'resolve') return false;
    const parts = argument.arguments.map((part) => {
      if (ts.isStringLiteralLike(part)) return part.text;
      if (ts.isIdentifier(part) && part.text === '__dirname') return path.dirname(filePath);
    });
    if (parts.includes(undefined)) return false;
    target =
      method === 'resolve' ? path.resolve(projectRoot, ...parts) : path.resolve(projectRoot, path.join(...parts));
  }
  return target && relativePath(projectRoot, target).startsWith('tests/fixtures/');
}

function readsOutsideFixtures(sourceFile, projectRoot, checker) {
  const readers = new Set();
  const namespaces = new Set();
  const isReader = (name) => name === 'readFile' || name === 'readFileSync';
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !/^(node:)?fs(\/promises)?$/.test(statement.moduleSpecifier.text))
      continue;
    const clause = statement.importClause;
    if (clause?.name) namespaces.add(checker.getSymbolAtLocation(clause.name));
    const bindings = clause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(checker.getSymbolAtLocation(bindings.name));
      continue;
    }
    for (const element of bindings.elements) {
      const imported = element.propertyName?.text ?? element.name.text;
      if (isReader(imported)) readers.add(checker.getSymbolAtLocation(element.name));
      if (imported === 'promises') namespaces.add(checker.getSymbolAtLocation(element.name));
    }
  }
  const referencesReader = (node) => {
    if (ts.isIdentifier(node)) return readers.has(checker.getSymbolAtLocation(node));
    if (!ts.isPropertyAccessExpression(node) || !isReader(node.name.text)) return false;
    const owner = node.expression;
    const root = ts.isPropertyAccessExpression(owner) && owner.name.text === 'promises' ? owner.expression : owner;
    return namespaces.has(checker.getSymbolAtLocation(root));
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return;
    if (referencesReader(node)) {
      const call = node.parent;
      if (
        !ts.isCallExpression(call) ||
        call.expression !== node ||
        !isFixturePath(call.arguments[0], sourceFile.fileName, projectRoot)
      )
        return true;
    }
    return ts.forEachChild(node, visit);
  };
  return visit(sourceFile);
}

function behaviorTestSourceReadIssues(projectRoot, files, program) {
  const checker = program.getTypeChecker();
  return files
    .filter((file) => readsOutsideFixtures(program.getSourceFile(file), projectRoot, checker))
    .map((file) =>
      violation('behavior-test-source-read', `${relativePath(projectRoot, file)} 不得读取生产源码字符串证明行为`)
    );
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
    return violation(
      'app-composition-import',
      `${fromFile} 只能依赖深 runtime、全局 owner host 与 AppRoutes：${specifier}`
    );
  }
  if (fromFile === 'app/AppRoutes.tsx' && !APP_ROUTES_ALLOWED_INTERNAL_IMPORTS.has(specifier)) {
    return violation('app-routes-import', `${fromFile} 只能映射 feature route entry：${specifier}`);
  }
  if (fromFile === 'app/AppNavigator.tsx' && specifier.startsWith('@/features/')) {
    return violation('app-navigator-feature', `${fromFile} 不得依赖 feature：${specifier}`);
  }
  if (fromFile === 'app/useAppTheme.ts' && specifier.startsWith('@/features/')) {
    return violation('app-theme-feature-import', `${fromFile} 不得依赖 feature：${specifier}`);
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

  const direct = filesByPath.get(normalizedPath(basePath));
  if (direct) return direct;
  for (const prefix of [basePath, path.join(basePath, 'index')]) {
    for (const extension of METRO_RESOLUTION_EXTENSIONS) {
      const target = filesByPath.get(normalizedPath(prefix + extension));
      if (target) return target;
    }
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
    return violation('import-style', `${fromFile} 在同一模块内应使用相对路径导入 ${toFile}`);
  }
  if (!sameUnit && specifier.startsWith('.')) {
    return violation('import-style', `${fromFile} 跨模块应使用 @/ 导入 ${toFile}`);
  }
  return null;
}

function ownerImportIssue(fromFile, toFile) {
  if (isProductionSourceFile(fromFile)) {
    const target = toFile.replace(/(?:\.android|\.native)?\.(?:tsx?|cjs)$/, '');
    const owner = STORE_OWNERS.get(target);
    if (owner && fromFile !== owner && ownershipUnit(fromFile) !== owner)
      return violation('store-owner-boundary', `${fromFile} 不得直接依赖 ${toFile}，仅限 ${owner} 使用`);
    if (target === 'ui/controls/AppDialogHost' && fromFile !== 'app/AppComposition.tsx')
      return violation('single-dialog-host', `${fromFile} 只有 AppComposition 可挂载 AppDialogHost`);
  }
}

function dependencyIssue(fromFile, toFile) {
  const ownership = ownerImportIssue(fromFile, toFile);
  if (ownership) return ownership;
  const fromParts = moduleParts(fromFile);
  const toParts = moduleParts(toFile);
  const fromRoot = fromParts[0];
  const toRoot = toParts[0];
  if (!ALLOWED_DEPENDENCIES[fromRoot]?.has(toRoot)) {
    return violation('dependency-direction', `${fromFile} 不得依赖 ${toFile}`);
  }
  if (fromRoot === 'features' && toRoot === 'features' && fromParts[1] !== toParts[1]) {
    return violation('cross-feature', `${fromFile} 不得跨 feature 依赖 ${toFile}`);
  }
  if (
    isProductionSourceFile(fromFile) &&
    (fromRoot === 'features' || fromRoot === 'app') &&
    toRoot === 'sources' &&
    toParts.length > 2
  ) {
    return violation(
      fromRoot === 'app' ? 'app-no-source-internals' : 'features-no-source-internals',
      `${fromFile} 不得直接依赖 source adapter 内部模块 ${toFile}，请通过 @/domain/ 或 @/sources/<gateway> 共享契约`
    );
  }
  if (fromRoot === 'sources' && toRoot === 'sources') {
    const fromProvider = fromParts.length > 2 ? fromParts[1] : null;
    const toProvider = toParts.length > 2 ? toParts[1] : null;
    if (toProvider && PROVIDER_MODULES.has(toProvider) && fromProvider !== toProvider && fromProvider !== null) {
      return violation('cross-provider', `${fromFile} 不得横向依赖 provider ${toFile}`);
    }
  }
  return null;
}

function findDependencyCycles(graph) {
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
  const entries = existsSync(resolvedSrcDir) ? readdirSync(resolvedSrcDir, { withFileTypes: true }) : [];
  const rootDirectories = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));

  for (const requiredRoot of ROOT_MODULES) {
    if (!rootDirectories.has(requiredRoot)) {
      issues.push(violation('missing-root', `缺少 src/${requiredRoot}/`));
    }
  }
  for (const entry of entries) {
    if (entry.isFile()) {
      issues.push(violation('root-file', `src/ 根目录不得包含源码文件：${entry.name}`));
    } else if (entry.isDirectory() && !ROOT_MODULE_SET.has(entry.name)) {
      issues.push(violation('unexpected-root', `src/ 仅允许六类 ownership 目录：${entry.name}/`));
    }
  }

  const files = listCodeFiles(resolvedSrcDir);
  const projectRoot = path.dirname(resolvedSrcDir);
  const packagePath = path.join(projectRoot, 'package.json');
  const main = existsSync(packagePath) ? JSON.parse(readFileSync(packagePath, 'utf8')).main : undefined;
  const bootstrapFiles = [
    ...new Set(['App.tsx', main || 'index.ts'].map((file) => path.resolve(projectRoot, file)))
  ].filter((file) => path.dirname(file) === projectRoot && existsSync(file));
  const filesByPath = new Map(files.map((file) => [normalizedPath(file), file]));
  const behaviorReaders = ['tests/integration', 'tests/ui']
    .flatMap((directory) => listCodeFiles(path.join(projectRoot, directory)))
    .filter((file) => /\breadFile(?:Sync)?\b/.test(readFileSync(file, 'utf8')));
  // Bind imports to the same local files the dependency graph uses, without loading node_modules.
  const options = {
    noLib: true,
    noResolve: true,
    types: [],
    allowJs: true,
    target: ts.ScriptTarget.Latest,
    moduleDetection: ts.ModuleDetectionKind.Force
  };
  const host = ts.createCompilerHost(options);
  host.resolveModuleNameLiterals = (names, fromFile) =>
    names.map(({ text }) => {
      const target = resolveInternalModule(fromFile, text, resolvedSrcDir, filesByPath);
      return { resolvedModule: target ? { resolvedFileName: target, extension: path.extname(target) } : undefined };
    });
  const program = ts.createProgram([...files, ...behaviorReaders, ...bootstrapFiles], options, host);
  const checker = program.getTypeChecker();
  const readsNativeOrderJournal = createNativeOrderCheck(checker, (file, specifier) => {
    const target = resolveInternalModule(file, specifier, resolvedSrcDir, filesByPath);
    return target && program.getSourceFile(target);
  });
  for (const file of bootstrapFiles) {
    const bootstrapSource = program.getSourceFile(file);
    const fromFile = relativePath(projectRoot, file);
    issues.push(...productionOwnerAstIssues(bootstrapSource, fromFile, new Set(), checker, readsNativeOrderJournal));
    if (fromFile === 'App.tsx') {
      for (const hook of importedRawStateHooks(bootstrapSource)) {
        issues.push(violation('app-root-state-hook', `App.tsx 不得持有 React 业务状态 hook：${hook}`));
      }
    }
    for (const specifier of collectModuleImports(bootstrapSource)) {
      issues.push(...externalBoundaryIssues(fromFile, specifier));
      const target = resolveInternalModule(file, specifier, resolvedSrcDir, filesByPath);
      const ownership = target && ownerImportIssue(fromFile, relativePath(resolvedSrcDir, target));
      if (ownership) issues.push(ownership);
      if (
        fromFile === 'App.tsx' &&
        isInternalSpecifier(specifier) &&
        !['@/app/AppComposition', '@/platform/query/serverState'].includes(specifier)
      ) {
        issues.push(violation('app-root-import', `App.tsx 只能直接装配 AppComposition 与 Query 客户端：${specifier}`));
      }
    }
  }
  const graph = new Map(files.map((file) => [relativePath(resolvedSrcDir, file), new Set()]));

  for (const file of files) {
    const sourceFile = program.getSourceFile(file);
    const fromFile = relativePath(resolvedSrcDir, file);
    if (/\/index\.(?:tsx?|cjs)$/.test(`/${fromFile}`)) {
      issues.push(violation('barrel', `禁止 barrel 文件：${fromFile}`));
    }
    if (fromFile === 'app/useAppRuntime.ts' || fromFile === 'app/useAppRuntime.tsx') {
      for (const hook of importedRawStateHooks(sourceFile)) {
        issues.push(violation('app-runtime-state-hook', `${fromFile} 不得持有 React 业务状态 hook：${hook}`));
      }
    }
    issues.push(...appRuntimeImportIssues(sourceFile, fromFile));
    issues.push(...routeRuntimeProjectionIssues(sourceFile, fromFile));
    const webViewIssues = [];
    const checkWebView = createWebViewStateCheck(sourceFile, fromFile, webViewIssues);
    const domainGlobals = fromFile.startsWith('domain/') ? new Set() : undefined;
    const passwordAliases = new Set();
    const production = isProductionSourceFile(fromFile);
    let rawAccountSession = false;
    const specifiers = collectModuleImports(sourceFile, (node) => {
      rawAccountSession ||= readsRawAccountSession(node, sourceFile);
      checkWebView(node);
      if (production) collectPasswordAlias(node, passwordAliases);
      if (
        domainGlobals &&
        ts.isIdentifier(node) &&
        FORBIDDEN_DOMAIN_IO_GLOBALS.has(node.text) &&
        isGlobalReference(node, checker)
      )
        domainGlobals.add(node.text);
    });
    if (rawAccountSession) {
      issues.push(violation('raw-account-session', `${fromFile} 不得读取 accountRuntime.session`));
    }
    issues.push(...rawAccountCapabilityProjectionIssues(sourceFile, fromFile));
    issues.push(...accountSnapshotOwnershipIssues(sourceFile, fromFile));
    for (const name of domainGlobals ?? []) {
      issues.push(violation('domain-io', `${fromFile} 的 domain model 不得依赖网络 I/O 全局：${name}`));
    }
    issues.push(...productionOwnerAstIssues(sourceFile, fromFile, passwordAliases, checker, readsNativeOrderJournal));
    issues.push(...webViewIssues);
    for (const specifier of specifiers) {
      issues.push(...externalBoundaryIssues(fromFile, specifier));
      const appIssue = compositionIssue(fromFile, specifier);
      if (appIssue) issues.push(appIssue);
      const target = resolveInternalModule(file, specifier, resolvedSrcDir, filesByPath);
      if (!target) continue;
      const toFile = relativePath(resolvedSrcDir, target);
      if (fromFile === 'app/AppNavigator.tsx' && toFile.startsWith('features/')) {
        issues.push(violation('app-navigator-feature', `${fromFile} 不得依赖 feature：${toFile}`));
      }
      graph.get(fromFile).add(toFile);
      const styleIssue = importStyleIssue(fromFile, toFile, specifier);
      if (styleIssue) issues.push(styleIssue);
      const issue = dependencyIssue(fromFile, toFile);
      if (issue) issues.push(issue);
    }
  }

  issues.push(...behaviorTestSourceReadIssues(projectRoot, behaviorReaders, program));
  issues.push(...globalWebViewPluginIssues(path.dirname(resolvedSrcDir)));

  for (const cycle of findDependencyCycles(graph)) {
    issues.push(violation('cycle', `检测到依赖环：${cycle.join(' -> ')}`));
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
  for (const target of targetSet) {
    for (const caller of reverse.get(target) || []) {
      if (!targetSet.has(caller)) direct.add(caller);
    }
  }
  // Set iterators also visit newly discovered callers once, including across cycles.
  const transitive = new Set(direct);
  for (const current of transitive) {
    for (const caller of reverse.get(current) || []) {
      if (!targetSet.has(caller)) transitive.add(caller);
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
