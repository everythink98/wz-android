import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const RESOLUTION_EXTENSIONS = ['.android', '.native', ''].flatMap((platform) =>
  ['.ts', '.tsx', '.cjs', '.js'].map((extension) => platform + extension)
);

function resolveStartupModule(projectRoot, fromFile, specifier) {
  let basePath;
  if (specifier.startsWith('@/')) {
    basePath = path.join(projectRoot, 'src', specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    basePath = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return { external: specifier };
  }
  const isFile = (file) => existsSync(file) && statSync(file).isFile();
  if (isFile(basePath)) return { file: basePath };
  for (const prefix of [basePath, path.join(basePath, 'index')]) {
    for (const extension of RESOLUTION_EXTENSIONS) {
      const file = prefix + extension;
      if (isFile(file)) return { file };
    }
  }
  return { missing: specifier };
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

function collectEagerTopLevelRequires(node, specifiers) {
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
        collectEagerTopLevelRequires(decorator, specifiers);
      }
    }
    if (ts.isComputedPropertyName(node.name)) {
      collectEagerTopLevelRequires(node.name.expression, specifiers);
    }
    if (ts.isPropertyDeclaration(node) && hasModifier(node, ts.SyntaxKind.StaticKeyword) && node.initializer) {
      collectEagerTopLevelRequires(node.initializer, specifiers);
    }
    return;
  }

  if (ts.isCallExpression(node)) {
    const requiredSpecifier = extractRequireSpecifier(node);
    if (requiredSpecifier) {
      specifiers.push(requiredSpecifier);
    }
    const callee = unwrapParenthesizedExpression(node.expression);
    if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) {
      for (const parameter of callee.parameters) {
        if (parameter.initializer) {
          collectEagerTopLevelRequires(parameter.initializer, specifiers);
        }
      }
      collectEagerTopLevelRequires(callee.body, specifiers);
      for (const argument of node.arguments) {
        collectEagerTopLevelRequires(argument, specifiers);
      }
      return;
    }
  }

  ts.forEachChild(node, (child) => collectEagerTopLevelRequires(child, specifiers));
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
      collectCalls(statement, specifiers);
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
 * @param {(node: ts.Node, specifiers: string[]) => void} collectCalls
 * @param {ts.Program} [program]
 */
function traceImports(projectRoot, entryRelativeFile, collectCalls, program) {
  const visited = new Map();
  const externals = new Set();
  const queue = new Set([path.join(projectRoot, entryRelativeFile)]);

  for (const filePath of queue) {
    const key = path.resolve(filePath).toLowerCase();
    if (visited.has(key)) continue;
    visited.set(key, path.relative(projectRoot, filePath).replaceAll('\\', '/'));

    for (const specifier of valueImportSpecifiers(startupSource(filePath, program), collectCalls)) {
      const resolved = resolveStartupModule(projectRoot, filePath, specifier);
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
export function diagnosticProofImports(root, entry, program) {
  const { files } = traceImports(root, entry, collectBundledCalls, program);
  return files.filter((file) => file.startsWith('dev/diagnostics-proof/'));
}
