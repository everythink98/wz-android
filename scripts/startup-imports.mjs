import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const RESOLUTION_EXTENSIONS = ['.android', '.native', ''].flatMap((platform) =>
  ['.ts', '.tsx', '.cjs', '.js'].map((extension) => platform + extension)
);

function resolveStartupModule(projectRoot, fromFile, specifier, resolutions) {
  let basePath;
  if (specifier.startsWith('@/')) {
    basePath = path.join(projectRoot, 'src', specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    basePath = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return { external: specifier };
  }
  if (!resolutions.has(basePath)) resolutions.set(basePath, findStartupFile(basePath));
  const file = resolutions.get(basePath);
  return file ? { file } : { missing: specifier };
}

function findStartupFile(basePath) {
  const isFile = (file) => existsSync(file) && statSync(file).isFile();
  if (isFile(basePath)) return basePath;
  for (const prefix of [basePath, path.join(basePath, 'index')]) {
    for (const extension of RESOLUTION_EXTENSIONS) {
      const file = prefix + extension;
      if (isFile(file)) return file;
    }
  }
}

function hasModifier(node, kind) {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false;
}

function unwrapParenthesizedExpression(expression) {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function extractRequireSpecifier(node) {
  const callee = unwrapParenthesizedExpression(node.expression);
  if (!ts.isIdentifier(callee) || callee.text !== 'require') return undefined;
  const firstArgument = node.arguments[0];
  if (!firstArgument || !ts.isStringLiteralLike(firstArgument)) return undefined;
  return firstArgument.text;
}

// Use the file's own bindings so that e.g. a parameter shadowing a helper does not invoke it.
function localCallTarget(callee, scope) {
  if (!ts.isIdentifier(callee) || callee.text === 'require') return callee;
  if (!scope.checker) {
    const source = callee.getSourceFile();
    const options = { allowJs: true, noResolve: true, noLib: true, types: [] };
    const host = ts.createCompilerHost(options);
    host.getSourceFile = (file) => (path.resolve(file) === path.resolve(source.fileName) ? source : undefined);
    scope.checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
  }
  const declaration = scope.checker.getSymbolAtLocation(callee)?.valueDeclaration;
  if (declaration && ts.isFunctionDeclaration(declaration)) return declaration;
  if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)
    return unwrapParenthesizedExpression(declaration.initializer);
  return callee;
}

function collectEagerTopLevelRequires(node, specifiers, scope) {
  if (
    ts.isTypeNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isTypeParameterDeclaration(node) ||
    hasModifier(node, ts.SyntaxKind.DeclareKeyword)
  ) {
    return;
  }

  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isConstructorDeclaration(node)
  ) {
    return;
  }

  if (
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isPropertyDeclaration(node)
  ) {
    if (ts.canHaveDecorators(node)) {
      for (const decorator of ts.getDecorators(node) ?? []) {
        collectEagerTopLevelRequires(decorator, specifiers, scope);
      }
    }
    if (ts.isComputedPropertyName(node.name)) {
      collectEagerTopLevelRequires(node.name.expression, specifiers, scope);
    }
    if (ts.isPropertyDeclaration(node) && hasModifier(node, ts.SyntaxKind.StaticKeyword) && node.initializer) {
      collectEagerTopLevelRequires(node.initializer, specifiers, scope);
    }
    return;
  }

  if (ts.isCallExpression(node)) {
    const requiredSpecifier = extractRequireSpecifier(node);
    if (requiredSpecifier) {
      specifiers.push(requiredSpecifier);
    }
    const callee = localCallTarget(unwrapParenthesizedExpression(node.expression), scope);
    if (
      (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee) || ts.isFunctionDeclaration(callee)) &&
      !callee.asteriskToken &&
      callee.body &&
      !scope.visited.has(callee)
    ) {
      scope.visited.add(callee);
      for (const parameter of callee.parameters) {
        if (parameter.initializer) collectEagerTopLevelRequires(parameter.initializer, specifiers, scope);
      }
      collectEagerTopLevelRequires(callee.body, specifiers, scope);
    }
  }

  ts.forEachChild(node, (child) => collectEagerTopLevelRequires(child, specifiers, scope));
}

function collectBundledCalls(node, specifiers) {
  if (ts.isTypeNode(node) || hasModifier(node, ts.SyntaxKind.DeclareKeyword)) return;
  if (ts.isCallExpression(node)) {
    const arg = node.arguments[0];
    const specifier =
      node.expression.kind === ts.SyntaxKind.ImportKeyword && arg && ts.isStringLiteralLike(arg)
        ? arg.text
        : extractRequireSpecifier(node);
    if (specifier) specifiers.push(specifier);
  }
  ts.forEachChild(node, (child) => collectBundledCalls(child, specifiers));
}

function valueImportSpecifiers(sourceFile, collectCalls) {
  const specifiers = [];
  const scope = { visited: new Set() };
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (!ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      if (
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((element) => element.isTypeOnly)
      ) {
        continue;
      }
      specifiers.push(statement.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly || !statement.moduleSpecifier || !ts.isStringLiteralLike(statement.moduleSpecifier)) {
        continue;
      }
      if (
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.length > 0 &&
        statement.exportClause.elements.every((element) => element.isTypeOnly)
      ) {
        continue;
      }
      specifiers.push(statement.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(statement)) {
      if (
        !statement.isTypeOnly &&
        ts.isExternalModuleReference(statement.moduleReference) &&
        ts.isStringLiteralLike(statement.moduleReference.expression)
      ) {
        specifiers.push(statement.moduleReference.expression.text);
      }
    } else {
      collectCalls(statement, specifiers, scope);
    }
  }
  return specifiers;
}

// Reuse the architecture program for production modules. Metro can also reach
// generated JS and files outside src, so those still need to be parsed here.
function startupSource(file, program) {
  return (
    program?.getSourceFile(file) ??
    ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    )
  );
}

/**
 * @param {string} projectRoot
 * @param {string} entryRelativeFile
 * @param {(node: ts.Node, specifiers: string[], scope: { visited: Set<ts.Node>, checker?: ts.TypeChecker }) => void} collectCalls
 * @param {ts.Program} [program]
 */
function traceImports(projectRoot, entryRelativeFile, collectCalls, program) {
  const visited = new Map();
  const resolutions = new Map();
  const externals = new Set();
  const queue = new Set([path.join(projectRoot, entryRelativeFile)]);

  for (const filePath of queue) {
    const key = path.resolve(filePath).toLowerCase();
    if (visited.has(key)) continue;
    visited.set(key, path.relative(projectRoot, filePath).replaceAll('\\', '/'));

    for (const specifier of valueImportSpecifiers(startupSource(filePath, program), collectCalls)) {
      const resolved = resolveStartupModule(projectRoot, filePath, specifier, resolutions);
      if ('external' in resolved && resolved.external) {
        externals.add(resolved.external);
      } else if ('file' in resolved && resolved.file) {
        queue.add(resolved.file);
      }
    }
  }

  return { files: [...visited.values()].sort(), externals: [...externals].sort() };
}

export function collectStaticStartupViolations(projectRoot, entryRelativeFile = 'index.ts') {
  const { files, externals } = traceImports(projectRoot, entryRelativeFile, collectEagerTopLevelRequires);
  const violations = [];
  for (const external of externals) {
    if (external.startsWith('@mathjax/') || external === 'expo-sharing') {
      violations.push(`eager startup external import: ${external}`);
    }
  }
  for (const relativeFile of files) {
    if (relativeFile.startsWith('src/ui/composer/generated/')) {
      violations.push(`eager startup generated composer import: ${relativeFile}`);
    }
    if (/Screen\.tsx?$/u.test(relativeFile) && relativeFile !== 'src/features/feed/FeedScreen.tsx') {
      violations.push(`eager startup non-Feed screen import: ${relativeFile}`);
    }
  }
  return violations;
}

/**
 * @param {string} root
 * @param {string} entry
 * @param {ts.Program} [program]
 */
export function testOnlyImports(root, entry, program) {
  const { files } = traceImports(root, entry, collectBundledCalls, program);
  return files.filter(
    (file) => file.startsWith('dev/') || file.startsWith('tests/') || /\.test\.[cm]?[jt]sx?$/.test(file)
  );
}
