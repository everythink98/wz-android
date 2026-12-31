import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { testOnlyImports } from './startup-imports.mjs';
import { generatedSourceGraph } from './build-composer-editor.mjs';

export const ROOT_MODULES = ['app', 'domain', 'features', 'forum', 'platform', 'sources', 'ui'];

const ROOT_MODULE_SET = new Set(ROOT_MODULES);
const PROVIDER_MODULES = new Set(['linuxdo', 'nodeimage', 'nodeseek', 'v2ex', 'yaohuo']);
const ALLOWED_DEPENDENCIES = {
  app: new Set(ROOT_MODULES),
  domain: new Set(['domain']),
  features: new Set(['domain', 'features', 'forum', 'platform', 'sources', 'ui']),
  forum: new Set(['domain', 'forum', 'platform', 'sources']),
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
const WEBVIEW_COMPONENT = 'ui/AppWebView.tsx';
const WEBVIEW_HOST_ALLOWED_FILES = new Set([
  WEBVIEW_COMPONENT,
  'features/topic/components/LinuxDoPacketPage.tsx',
  'features/topic/rendering/contentMediaRenderers.tsx',
  'ui/composer/StructuredReplyComposer.tsx',
  'ui/content/CompatibleSvgDocumentView.tsx',
  'ui/content/LinuxDoPacketCover.tsx'
]);
const SECURE_STORE_ALLOWED_FILES = new Set([
  'features/account/useSessionController.ts',
  'platform/network/networkProxy.ts',
  'platform/storage/connectLevelSnapshot.ts',
  'platform/storage/yaohuoPollChoice.ts',
  'platform/storage/credentialVault.ts',
  'platform/storage/legacyCookieSnapshotMigration.ts',
  'platform/storage/nodeImageCredentials.ts',
  'platform/storage/storeCredentials.ts',
  'platform/storage/webViewUserAgent.ts'
]);
const ASYNC_STORAGE_ALLOWED_FILES = new Set([
  'features/search/searchHistoryStorage.ts',
  'platform/notifications/notificationStore.ts',
  'platform/persistence/nodeSeekPollJournal.ts',
  'platform/storage/accountSessionStore.ts',
  'platform/storage/readerDataStore.ts',
  'platform/update/appUpdateDownload.ts',
  'platform/storage/linuxDoLevelSnapshot.ts',
  'platform/storage/composerPreferences.ts'
]);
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
  'platform/storage/credentialVault.ts'
]);
const SECRET_ENV_PATTERN =
  /(?:WZ_ANDROID_KEYSTORE|WZ_ANDROID_KEY_ALIAS|KEYSTORE_PASSWORD|KEY_PASSWORD|\.env\.release\.local)/;
const ACCOUNT_RUNTIME_GROUPS = ['read', 'write', 'center', 'hosts'];
const FORBIDDEN_ACCOUNT_ESCAPE_MEMBER =
  /^(?:forumFetch.*|read.*Snapshot|session|sessionRuntime|sessionSnapshot|set[A-Z].*|update.*Session)$|Ref$/;
const FORBIDDEN_ACCOUNT_CENTER_WRITE_MEMBER = new Set(['ensure', 'ensureNodeImageApiKey']);

function violation(code, message) {
  return { code, message };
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

function isTypeReference(node) {
  if (ts.isImportTypeNode(node)) return true;
  const clause = ts.isImportDeclaration(node) ? node.importClause : node;
  if (clause?.isTypeOnly) return true;
  const bindings = ts.isImportDeclaration(node) ? clause?.namedBindings : node.exportClause;
  return (
    !clause?.name &&
    bindings &&
    (ts.isNamedImports(bindings) || ts.isNamedExports(bindings)) &&
    bindings.elements.every((item) => item.isTypeOnly)
  );
}

export function collectModuleImports(sourceFile, inspectNode, runtimeImports) {
  const specifiers = new Set();
  const addStringLiteral = (node, declaration) => {
    if (!node || !ts.isStringLiteralLike(node)) return;
    specifiers.add(node.text);
    if (runtimeImports && !isTypeReference(declaration)) runtimeImports.add(node.text);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addStringLiteral(node.moduleSpecifier, node);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      addStringLiteral(node.moduleReference.expression, node);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')
      ) {
        addStringLiteral(node.arguments[0], node);
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      addStringLiteral(node.argument.literal, node);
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

// The local program omits external libraries. Give the global URL type an
// identity so a variable rename can neither bypass nor trigger credential checks.
const urlTypes = 'architecture-url.d.ts';
function isUrlReceiver(expression, checker) {
  return checker
    .getTypeAtLocation(expression)
    .symbol?.declarations?.some((decl) => decl.getSourceFile().fileName === urlTypes);
}

function isPasswordDestructuringElement(node, checker) {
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
  if (ts.isVariableDeclaration(container) && container.initializer && isUrlReceiver(container.initializer, checker)) {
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

function collectPasswordAlias(node, names, checker) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    const init = node.initializer;
    if (readsPassword(init) && !isUrlReceiver(init.expression, checker)) names.add(node.name.text);
  } else if (isPasswordDestructuringElement(node, checker) && ts.isIdentifier(node.name)) names.add(node.name.text);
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

// Resolve local values through imports and aliases. External libraries stay outside this program.
function createOwnershipChecks(checker, localModule) {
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
    if (node.kind === ts.SyntaxKind.TrueKeyword) return { flag: true };
    if (ts.isArrayLiteralExpression(node)) return { array: node.elements };
    if (ts.isArrowFunction(node)) return { factory: node.body };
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
    if (selected?.key === 'setQueryData' || selected?.key === 'setQueriesData') return { writer: selected.key };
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
    if (ts.isCallExpression(node)) {
      const method = selection(node.expression, seen);
      return method?.key === 'bind' ? resolve(method.owner) : { call: node };
    }
  }

  function readsNativeOrderJournal(node) {
    if (ts.isCallExpression(node) && value(node.arguments[0])?.literal === 'StoreOrderJournal')
      return NATIVE_LOADERS.has(value(node.expression)?.binding);
    const selected = selection(node);
    return selected?.key === 'StoreOrderJournal' && NATIVE_REGISTRIES.has(value(selected.owner)?.binding);
  }

  function writesAccountSnapshot(node) {
    if (!ts.isCallExpression(node)) return false;
    const method = value(node.expression)?.writer;
    if (!method) return false;
    const first = value(node.arguments[0]);
    const bulk = method === 'setQueriesData';
    const key = bulk ? member(first, 'queryKey', new Set()) : first;
    const parts = (key?.call ? value(value(key.call.expression)?.factory) : key)?.array;
    if (!parts || value(parts[0])?.literal !== 'account') return false;
    if (parts.length < 3) return bulk && !member(first, 'exact', new Set())?.flag;
    return value(parts[2])?.literal === 'snapshot';
  }

  // Restrict acquisition of the actual context. Rendering it can take many
  // equivalent forms (JSX, a local alias, createElement, or a namespace).
  function importsManagedSession(node) {
    if (ts.isImportSpecifier(node)) {
      if (node.isTypeOnly || node.parent.parent.isTypeOnly) return false;
    } else if (!ts.isPropertyAccessExpression(node) || node.name.text !== 'ManagedWebViewSession') return false;
    const declaration = bindingDeclaration(checker.getSymbolAtLocation(node.name), checker);
    return (
      declaration?.name?.text === 'ManagedWebViewSession' &&
      declaration.getSourceFile() === localModule(node.getSourceFile().fileName, '@/ui/AppWebView')
    );
  }

  return { readsNativeOrderJournal, writesAccountSnapshot, importsManagedSession };
}

function productionOwnerAstIssues(sourceFile, fromFile, passwordAliasNames, checker, ownership) {
  const issues = [];
  if (!isProductionSourceFile(fromFile)) return issues;

  let reportedQueryClient = false;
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

    if (fromFile !== 'platform/query/serverState.ts' && matchesPackage(specifier, '@tanstack/react-query')) {
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = element.propertyName?.text || element.name.text;
          if (importedName === 'QueryClient') reportQueryClient();
        }
      }
    }
  }

  let reportedCookieClear = false;
  let reportedNativeOrderJournal = false;
  let reportedNavContainer = false;
  let reportedSecretEnv = false;
  let reportedUntypedModel = false;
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
  let reportedSnapshotWrite = fromFile === 'features/account/useAccountStatusController.ts';
  let reportedManagedSession = fromFile === 'features/account/AccountHosts.tsx';
  const visit = (node, inJsxKey = false, inJsonStringify = false) => {
    checkDialog(node);
    if (!reportedManagedSession && ownership.importsManagedSession(node)) {
      reportedManagedSession = true;
      issues.push(violation('webview-host-owner', `${fromFile} 只有账号宿主可启用受管网页会话`));
    }
    if (!reportedSnapshotWrite && ownership.writesAccountSnapshot(node)) {
      reportedSnapshotWrite = true;
      issues.push(violation('account-snapshot-owner', `${fromFile} 必须通过账号状态控制器提交快照`));
    }
    if (
      !reportedNativeOrderJournal &&
      fromFile !== `${STORE_ORDER_STORAGE}.ts` &&
      ownership.readsNativeOrderJournal(node)
    ) {
      reportedNativeOrderJournal = true;
      issues.push(violation('store-owner-boundary', `${fromFile} 不得绕过 ${STORE_ORDER_STORAGE} 读取原生订单模块`));
    }
    const nextInJsxKey = inJsxKey || (ts.isJsxAttribute(node) && node.name.getText(sourceFile) === 'key');
    const nextInJsonStringify = inJsonStringify || isJsonStringifyCall(node);
    const isPasswordRead = readsPassword(node);
    const isPasswordBind = isPasswordDestructuringElement(node, checker);

    if (
      !reportedPasswordOwner &&
      !allowPasswordOwner &&
      ((isPasswordRead && !isUrlReceiver(node.expression, checker)) || isPasswordBind)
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
      !reportedQueryClient &&
      fromFile !== 'platform/query/serverState.ts' &&
      ts.isNewExpression(node) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === 'QueryClient') ||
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

function createWebViewStateCheck(sourceFile, relativeFile, issues, resolveImport) {
  const webViewNames = new Set();
  const webViewNamespaces = new Set();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier.text;
    const native = matchesPackage(specifier, 'react-native-webview');
    if (!native && specifier !== '@/ui/AppWebView' && resolveImport(specifier) !== WEBVIEW_COMPONENT) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) webViewNames.add(clause.name.text);
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      webViewNamespaces.add(clause.namedBindings.name.text);
    } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        if ((element.propertyName || element.name).text === (native ? 'WebView' : 'AppWebView'))
          webViewNames.add(element.name.text);
      }
    }
  }
  const disablesIncognito = (prop) =>
    ts.isJsxAttribute(prop) &&
    prop.name.getText(sourceFile) === 'incognito' &&
    prop.initializer &&
    ts.isJsxExpression(prop.initializer) &&
    prop.initializer.expression?.kind === ts.SyntaxKind.FalseKeyword;
  const isWebViewTag = (tagName) =>
    (ts.isIdentifier(tagName) && webViewNames.has(tagName.text)) ||
    (ts.isPropertyAccessExpression(tagName) &&
      ts.isIdentifier(tagName.expression) &&
      webViewNamespaces.has(tagName.expression.text) &&
      ['WebView', 'AppWebView'].includes(tagName.name.text));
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
      const attributes = node.attributes.properties;
      for (const [index, attribute] of attributes.entries()) {
        if (ts.isJsxSpreadAttribute(attribute)) {
          if (relativeFile === WEBVIEW_COMPONENT && attributes.slice(index + 1).some(disablesIncognito)) continue;
          issues.push(
            violation(
              'global-webview-state-owner',
              `${relativeFile} 不得向功能 WebView 透传可能包含全局清理能力的 props`
            )
          );
          continue;
        }
        if (!ts.isJsxAttribute(attribute)) continue;
        const name = attribute.name.getText(sourceFile);
        if (relativeFile !== WEBVIEW_COMPONENT && (name === 'network' || name === 'encryptedDns')) {
          issues.push(violation('webview-network-policy', `${relativeFile} 网页只声明用途，网络线路由统一入口决定`));
        }
        if (name !== 'incognito') continue;
        if (!disablesIncognito(attribute)) {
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

function isAppRuntimeAssembly(fromFile) {
  return (
    fromFile === 'app/useAppRuntime.ts' || fromFile === 'app/useAppRuntime.tsx' || fromFile.startsWith('app/routes/')
  );
}

function appRuntimeImportIssues(sourceFile, fromFile) {
  if (!isAppRuntimeAssembly(fromFile)) return [];
  const issues = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!isInternalSpecifier(specifier)) continue;
    if (/(?:^|\/)components(?:\/|$)/.test(specifier) || /Screen$/.test(moduleName(specifier))) {
      issues.push(violation('app-runtime-presentation-import', `${fromFile} 不得依赖 Screen/component：${specifier}`));
    }
    if (/^@\/features\/[^/]+\/[^/]*Route$/.test(specifier) && !isTypeReference(statement)) {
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

function rawAccountCapabilityProjectionIssues(sourceFile, fromFile, checker) {
  if (fromFile !== 'features/account/useAccountRuntime.ts') return [];
  const issues = [];
  const declaration = sourceFile.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'useAccountRuntime'
  );
  const body = declaration?.body;
  const contract = declaration?.type && checker.getTypeAtLocation(declaration.type);
  const returns = [];
  const uses = new Map();
  const symbolFor = (node) =>
    ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
  function collect(node, nested = false) {
    if (ts.isTypeNode(node)) return;
    if (!nested && ts.isReturnStatement(node)) returns.push(node.expression);
    if (ts.isIdentifier(node) && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) {
      const symbol = symbolFor(node);
      if (symbol) uses.set(symbol, (uses.get(symbol) ?? 0) + 1);
    }
    ts.forEachChild(node, (child) => collect(child, nested || ts.isFunctionLike(node)));
  }
  if (body) collect(body);

  // Only single-use local const bindings can replace inline groups. An escaped object may be mutated.
  function projection(expression, exclusive) {
    let value = unwrapProjection(expression);
    const seen = new Set();
    while (value && (ts.isIdentifier(value) || ts.isCallExpression(value))) {
      const call = ts.isCallExpression(value);
      if (call && (value.arguments.length || !ts.isIdentifier(value.expression))) return;
      const symbol = symbolFor(call ? value.expression : value);
      const declaration = symbol?.valueDeclaration;
      if (
        !declaration ||
        !ts.isVariableDeclaration(declaration) ||
        seen.has(declaration) ||
        declaration.parent.parent.parent !== body
      )
        return;
      if (exclusive && (!(declaration.parent.flags & ts.NodeFlags.Const) || uses.get(symbol) !== 1)) return;
      seen.add(declaration);
      value = unwrapProjection(declaration.initializer);
      if (call) {
        if (!value || !ts.isArrowFunction(value) || value.parameters.length || value.modifiers?.length) return;
        value = unwrapProjection(value.body);
      }
    }
    return value && ts.isObjectLiteralExpression(value) ? value : undefined;
  }
  const propertyValue = (member) =>
    ts.isPropertyAssignment(member)
      ? member.initializer
      : ts.isShorthandPropertyAssignment(member)
        ? member.name
        : undefined;
  const nameOf = (member) => {
    const name = member.name;
    if (!name) return;
    if (!ts.isComputedPropertyName(name)) return name.text;
    const key = unwrapProjection(name.expression);
    if (ts.isStringLiteralLike(key)) return key.text;
  };
  const runtime = returns.length === 1 && projection(returns[0], true);
  if (!runtime) return [violation('account-runtime-groups', `${fromFile} 必须返回可核对的 AccountRuntime 四能力组`)];
  const members = new Map(runtime.properties.map((member) => [nameOf(member), member]));
  if (
    runtime.properties.length !== ACCOUNT_RUNTIME_GROUPS.length ||
    ACCOUNT_RUNTIME_GROUPS.some((group) => !members.has(group) || !contract?.getProperty(group))
  ) {
    issues.push(violation('account-runtime-groups', `${fromFile} 顶层只允许 read/write/center/hosts`));
  }
  for (const group of ACCOUNT_RUNTIME_GROUPS) {
    const field = contract?.getProperty(group);
    const allowed = field && checker.getTypeOfSymbolAtLocation(field, declaration);
    const property = members.get(group);
    const object = property && projection(propertyValue(property), true);
    const code = `raw-account-${group === 'hosts' ? 'host' : group}-capability`;
    const report = (detail) => issues.push(violation(code, `${fromFile} 的 ${group} ${detail}`));
    if (!object) {
      report('必须显式列出能力且不能被其他代码改写');
      continue;
    }
    const inspected = new Set();
    function visitNested(node) {
      if (inspected.has(node)) return;
      inspected.add(node);
      const value = unwrapProjection(propertyValue(node));
      if (value) {
        const local = projection(value, false);
        if (local) visitNested(local);
        const source = ts.isPropertyAccessExpression(value)
          ? value.name.text
          : ts.isElementAccessExpression(value) && ts.isStringLiteralLike(value.argumentExpression)
            ? value.argumentExpression.text
            : undefined;
        if (source && FORBIDDEN_ACCOUNT_ESCAPE_MEMBER.test(source)) report(`不得直接转交内部状态（${source}）`);
      }
      const member = ts.isObjectLiteralExpression(node.parent);
      const name = member && nameOf(node);
      if (
        ts.isSpreadAssignment(node) ||
        (member && node.name && ts.isComputedPropertyName(node.name) && !name) ||
        (name && FORBIDDEN_ACCOUNT_ESCAPE_MEMBER.test(name)) ||
        (group === 'center' && FORBIDDEN_ACCOUNT_CENTER_WRITE_MEMBER.has(name))
      ) {
        report(`不得嵌套 raw 状态或跨 owner 能力（${name || 'spread'}）`);
      }
      ts.forEachChild(node, visitNested);
    }
    for (const capability of object.properties) {
      const name = nameOf(capability);
      if (!name || !allowed?.getProperty(name)) report(`不得暴露 Account 内部状态（${name || 'spread'}）`);
      else visitNested(capability);
    }
  }
  return issues;
}

function staticReadPath(argument, filePath, projectRoot, checker) {
  if (!argument) return;
  function localValue(node) {
    const seen = new Set();
    node = unwrapProjection(node);
    while (node && ts.isIdentifier(node)) {
      const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (
        !declaration ||
        !ts.isVariableDeclaration(declaration) ||
        !(declaration.parent.flags & ts.NodeFlags.Const) ||
        declaration.getSourceFile().fileName !== filePath ||
        seen.has(declaration)
      )
        break;
      seen.add(declaration);
      node = unwrapProjection(declaration.initializer);
    }
    return node;
  }
  argument = localValue(argument);
  if (!argument) return;
  let target;
  if (ts.isStringLiteralLike(argument)) {
    target = path.resolve(projectRoot, argument.text);
  } else if (ts.isCallExpression(argument) && ts.isPropertyAccessExpression(argument.expression)) {
    const method = argument.expression.name.text;
    if (method !== 'join' && method !== 'resolve') return;
    const parts = argument.arguments.map((value) => {
      const part = localValue(value);
      if (!part) return;
      if (ts.isStringLiteralLike(part)) return part.text;
      if (ts.isIdentifier(part) && part.text === '__dirname') return path.dirname(filePath);
    });
    if (parts.includes(undefined)) return;
    target =
      method === 'resolve' ? path.resolve(projectRoot, ...parts) : path.resolve(projectRoot, path.join(...parts));
  }
  return target && relativePath(projectRoot, target);
}

function readsOutsideFixtures(sourceFile, projectRoot, checker) {
  const colocated = relativePath(projectRoot, sourceFile.fileName).startsWith('src/');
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
      const target =
        ts.isCallExpression(call) && call.expression === node
          ? staticReadPath(call.arguments[0], sourceFile.fileName, projectRoot, checker)
          : undefined;
      // Colocated storage and file tests also inspect temporary files and run native assets.
      if (
        colocated ? /^(src\/|docs\/|App\.tsx$|index\.ts$)/.test(target ?? '') : !target?.startsWith('tests/fixtures/')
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

function compositionIssue(fromFile, specifier, target) {
  if (!isInternalSpecifier(specifier)) return null;
  if (fromFile === 'app/AppComposition.tsx' && /^(?:features|sources|domain)\//.test(target ?? specifier.slice(2))) {
    return violation('app-composition-import', `${fromFile} 应通过 app 层装配业务能力：${specifier}`);
  }
  if (fromFile === 'app/AppRoutes.tsx' && target !== 'app/AppNavigator.tsx') {
    const [layer, feature, file, ...rest] = target?.split('/') ?? [];
    const entry = moduleName(file ?? '');
    if (layer === 'features' && feature && !rest.length && (entry.endsWith('Route') || entry.endsWith('RouteRuntime')))
      return null;
    return violation('app-routes-import', `${fromFile} 只能映射 feature route entry：${specifier}`);
  }
  if (fromFile === 'app/AppNavigator.tsx' && (specifier.startsWith('@/features/') || target?.startsWith('features/'))) {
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
    (fromRoot === 'features' || fromRoot === 'app' || fromRoot === 'forum') &&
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
      issues.push(violation('unexpected-root', `src/${entry.name}/ 不在允许的目录中（${ROOT_MODULES.join('、')}）`));
    }
  }

  const files = listCodeFiles(resolvedSrcDir);
  const projectRoot = path.dirname(resolvedSrcDir);
  const packagePath = path.join(projectRoot, 'package.json');
  const main = existsSync(packagePath) ? JSON.parse(readFileSync(packagePath, 'utf8')).main : undefined;
  const entry = main || 'index.ts';
  const bootstrapFiles = [...new Set(['App.tsx', entry].map((file) => path.resolve(projectRoot, file)))].filter(
    (file) => path.dirname(file) === projectRoot && existsSync(file)
  );
  const filesByPath = new Map(files.map((file) => [normalizedPath(file), file]));
  const behaviorReaders = ['tests/integration', 'tests/ui']
    .flatMap((directory) => listCodeFiles(path.join(projectRoot, directory)))
    .concat(files.filter((file) => !isProductionSourceFile(file)))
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
  const load = host.getSourceFile;
  host.getSourceFile = (file, ...args) =>
    file === urlTypes ? ts.createSourceFile(file, 'declare class URL {}', options.target) : load(file, ...args);
  host.resolveModuleNameLiterals = (names, fromFile) =>
    names.map(({ text }) => {
      const target = resolveInternalModule(fromFile, text, resolvedSrcDir, filesByPath);
      return { resolvedModule: target ? { resolvedFileName: target, extension: path.extname(target) } : undefined };
    });
  const program = ts.createProgram(
    [urlTypes, ...new Set([...files, ...behaviorReaders]), ...bootstrapFiles],
    options,
    host
  );
  const checker = program.getTypeChecker();
  if (main || existsSync(path.resolve(projectRoot, entry))) {
    for (const file of testOnlyImports(projectRoot, entry, program)) {
      issues.push(violation('test-only-import', `${entry} 不得直接或延迟引入测试或开发代码 ${file}`));
    }
  }
  const ownerChecks = createOwnershipChecks(checker, (file, specifier) => {
    const target = resolveInternalModule(file, specifier, resolvedSrcDir, filesByPath);
    return target && program.getSourceFile(target);
  });
  function inspectImports(sourceFile, fromFile, inspectNode) {
    const imports = new Map();
    function resolveImport(specifier) {
      if (!imports.has(specifier)) {
        const target = resolveInternalModule(sourceFile.fileName, specifier, resolvedSrcDir, filesByPath);
        imports.set(specifier, target && relativePath(resolvedSrcDir, target));
      }
      return imports.get(specifier);
    }
    const runtimeImports = new Set();
    const checkWebView = createWebViewStateCheck(sourceFile, fromFile, issues, resolveImport);
    const specifiers = collectModuleImports(
      sourceFile,
      (node) => {
        checkWebView(node);
        inspectNode?.(node);
      },
      runtimeImports
    );
    for (const specifier of specifiers) {
      issues.push(...externalBoundaryIssues(fromFile, specifier));
      const toFile = resolveImport(specifier);
      if (!isProductionSourceFile(fromFile)) continue;
      const rawWebView = matchesPackage(specifier, 'react-native-webview');
      if (rawWebView && fromFile !== WEBVIEW_COMPONENT && runtimeImports.has(specifier)) {
        issues.push(violation('webview-network-policy', `${fromFile} 请通过 AppWebView 声明网络用途`));
      }
      if (
        (rawWebView || toFile === WEBVIEW_COMPONENT || specifier === '@/ui/AppWebView') &&
        !fromFile.startsWith('features/account/') &&
        !WEBVIEW_HOST_ALLOWED_FILES.has(fromFile)
      ) {
        issues.push(violation('webview-host-owner', `${fromFile} 不得直接创建未授权的 WebView 宿主`));
      }
    }
    return { imports, runtimeImports };
  }
  for (const file of bootstrapFiles) {
    const bootstrapSource = program.getSourceFile(file);
    const fromFile = relativePath(projectRoot, file);
    issues.push(...productionOwnerAstIssues(bootstrapSource, fromFile, new Set(), checker, ownerChecks));
    for (const [specifier, toFile] of inspectImports(bootstrapSource, fromFile).imports) {
      const ownership = toFile && ownerImportIssue(fromFile, toFile);
      if (ownership) issues.push(ownership);
      if (
        fromFile === 'App.tsx' &&
        isInternalSpecifier(specifier) &&
        !/^(?:app|platform\/query)\//.test(toFile ?? specifier.slice(2))
      ) {
        issues.push(violation('app-root-import', `App.tsx 只能直接装配 app 层与 Query 客户端：${specifier}`));
      }
    }
  }
  const graph = new Map(files.map((file) => [relativePath(resolvedSrcDir, file), new Set()]));
  const generated = generatedSourceGraph(resolvedSrcDir);
  for (const [output, inputs] of generated) {
    graph.set(output, inputs);
    for (const input of inputs) if (!graph.has(input)) graph.set(input, new Set());
  }
  const sourceRuntime = new Map();

  for (const file of files) {
    const sourceFile = program.getSourceFile(file);
    const fromFile = relativePath(resolvedSrcDir, file);
    if (/\/index\.(?:tsx?|cjs)$/.test(`/${fromFile}`)) {
      issues.push(violation('barrel', `禁止 barrel 文件：${fromFile}`));
    }
    issues.push(...appRuntimeImportIssues(sourceFile, fromFile));
    issues.push(...routeRuntimeProjectionIssues(sourceFile, fromFile));
    const production = isProductionSourceFile(fromFile);
    const domainGlobals = production && fromFile.startsWith('domain/') ? new Set() : undefined;
    const passwordAliases = new Set();
    const { imports, runtimeImports } = inspectImports(sourceFile, fromFile, (node) => {
      if (production) collectPasswordAlias(node, passwordAliases, checker);
      if (
        domainGlobals &&
        ts.isIdentifier(node) &&
        FORBIDDEN_DOMAIN_IO_GLOBALS.has(node.text) &&
        isGlobalReference(node, checker)
      )
        domainGlobals.add(node.text);
    });
    issues.push(...rawAccountCapabilityProjectionIssues(sourceFile, fromFile, checker));
    for (const name of domainGlobals ?? []) {
      issues.push(violation('domain-io', `${fromFile} 的 domain model 不得依赖网络 I/O 全局：${name}`));
    }
    issues.push(...productionOwnerAstIssues(sourceFile, fromFile, passwordAliases, checker, ownerChecks));
    if (production && fromFile.startsWith('sources/')) sourceRuntime.set(fromFile, new Set());
    for (const [specifier, toFile] of imports) {
      const appIssue = compositionIssue(fromFile, specifier, toFile);
      if (appIssue) issues.push(appIssue);
      if (!toFile && (specifier.startsWith('.') || specifier.startsWith('@/'))) {
        const asset = specifier.startsWith('@/')
          ? specifier.slice(2)
          : path.posix.join(path.posix.dirname(fromFile), specifier);
        if (asset.endsWith('.less') && existsSync(path.join(resolvedSrcDir, asset))) graph.set(asset, new Set());
        if (generated.has(asset) || (asset.endsWith('.less') && graph.has(asset))) graph.get(fromFile).add(asset);
      }
      if (!toFile) continue;
      graph.get(fromFile).add(toFile);
      if (runtimeImports.has(specifier)) sourceRuntime.get(fromFile)?.add(toFile);
      if (!production) continue;
      const styleIssue = importStyleIssue(fromFile, toFile, specifier);
      if (styleIssue) issues.push(styleIssue);
      const issue = dependencyIssue(fromFile, toFile);
      if (issue) issues.push(issue);
    }
  }

  const callers = reverseImpactLookup(sourceRuntime);
  // Read orchestration also owns the operation budget when all adapters are injected.
  const dispatchers = new Set(
    [...sourceRuntime.keys()].filter((file) =>
      /^sources\/(readAggregation|readAttempt)(?:\.android|\.native)?\.(?:tsx?|cjs)$/.test(file)
    )
  );
  const reachesProvider = new Map();
  for (const provider of PROVIDER_MODULES) {
    for (const file of callers(['sources/' + provider]).transitive) {
      if (ownershipUnit(file) !== 'sources') continue;
      if (reachesProvider.has(file)) dispatchers.add(file);
      reachesProvider.set(file, provider);
    }
  }
  const { paths } = callers(dispatchers);
  // Going through a single-site facade must not bypass the direct provider boundary.
  for (const [from, imports] of sourceRuntime) {
    const owner = moduleParts(from)[1];
    if (!PROVIDER_MODULES.has(owner) || paths.has(from)) continue;
    for (const via of imports) {
      const provider = reachesProvider.get(via);
      if (provider && provider !== owner)
        issues.push(violation('cross-provider', `${from} 不得通过 ${via} 横向依赖 provider ${provider}`));
    }
  }
  for (const [file, chain] of paths) {
    if (PROVIDER_MODULES.has(moduleParts(file)[1])) {
      issues.push(
        violation('provider-dispatcher', `${file} 站点适配器不得反向依赖多站分发器：${chain.toReversed().join(' -> ')}`)
      );
    }
  }
  issues.push(...behaviorTestSourceReadIssues(projectRoot, behaviorReaders, program));
  issues.push(...globalWebViewPluginIssues(path.dirname(resolvedSrcDir)));

  for (const cycle of findDependencyCycles(graph)) {
    issues.push(violation('cycle', `存在循环依赖的文件：${cycle.join('、')}`));
  }

  return { files: files.map((file) => relativePath(resolvedSrcDir, file)), graph, issues };
}

export function findReverseImpact(graph, rawTargets) {
  const { targets, missing, direct, transitive } = reverseImpactLookup(graph)(rawTargets);
  return { targets, missing, direct, transitive };
}

// Reuse one reverse graph across a whole-project audit. Remember the shortest caller chain.
export function reverseImpactLookup(graph) {
  const reverse = new Map();
  for (const [from, dependencies] of graph) {
    if (!reverse.has(from)) reverse.set(from, new Set());
    for (const to of dependencies) {
      if (!reverse.has(to)) reverse.set(to, new Set());
      reverse.get(to).add(from);
    }
  }
  const allModules = [...graph.keys()];
  return (rawTargets) => {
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
    const paths = new Map([...targetSet].map((target) => [target, [target]]));
    // Map iteration visits appended callers in breadth-first order, once even across cycles.
    for (const [callee, chain] of paths) {
      for (const caller of reverse.get(callee) || []) if (!paths.has(caller)) paths.set(caller, [...chain, caller]);
    }
    const transitive = [...paths.keys()].filter((file) => !targetSet.has(file));
    const direct = transitive.filter((file) => paths.get(file).length === 2);
    return {
      targets: [...targetSet].sort(),
      missing,
      direct: [...direct].sort(),
      transitive: transitive.sort(),
      paths
    };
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
