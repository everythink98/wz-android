import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const rootDir = path.resolve(__dirname, '../..');
const RESOLUTION_EXTENSIONS = [
  '.android.ts',
  '.android.tsx',
  '.android.cjs',
  '.android.js',
  '.native.ts',
  '.native.tsx',
  '.native.cjs',
  '.native.js',
  '.ts',
  '.tsx',
  '.cjs',
  '.js'
];

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

function resolveStartupModule(projectRoot: string, fromFile: string, specifier: string) {
  let basePath: string;
  if (specifier.startsWith('@/')) {
    basePath = path.join(projectRoot, 'src', specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    basePath = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return { external: specifier };
  }
  const candidates = [
    basePath,
    ...RESOLUTION_EXTENSIONS.map((extension) => `${basePath}${extension}`),
    ...RESOLUTION_EXTENSIONS.map((extension) => path.join(basePath, `index${extension}`))
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { file: candidate };
    }
  }
  return { missing: specifier };
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false;
}

function unwrapParenthesizedExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function extractRequireSpecifier(node: ts.CallExpression): string | undefined {
  const callee = unwrapParenthesizedExpression(node.expression);
  if (!ts.isIdentifier(callee) || callee.text !== 'require') return undefined;
  const firstArgument = node.arguments[0];
  if (!firstArgument || !ts.isStringLiteralLike(firstArgument)) return undefined;
  return firstArgument.text;
}

function collectEagerTopLevelRequires(node: ts.Node, specifiers: string[]): void {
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

  if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    if (ts.canHaveDecorators(node)) {
      for (const decorator of ts.getDecorators(node) ?? []) {
        collectEagerTopLevelRequires(decorator, specifiers);
      }
    }
    if (ts.isComputedPropertyName(node.name)) {
      collectEagerTopLevelRequires(node.name.expression, specifiers);
    }
    return;
  }

  if (ts.isPropertyDeclaration(node)) {
    if (ts.canHaveDecorators(node)) {
      for (const decorator of ts.getDecorators(node) ?? []) {
        collectEagerTopLevelRequires(decorator, specifiers);
      }
    }
    if (ts.isComputedPropertyName(node.name)) {
      collectEagerTopLevelRequires(node.name.expression, specifiers);
    }
    if (hasModifier(node, ts.SyntaxKind.StaticKeyword) && node.initializer) {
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

function topLevelValueImportSpecifiers(filePath: string): string[] {
  const sourceText = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const specifiers: string[] = [];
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
      collectEagerTopLevelRequires(statement, specifiers);
    }
  }
  return specifiers;
}

function collectStaticStartupViolations(projectRoot: string, entryRelativeFile = 'index.ts'): string[] {
  const visited = new Map<string, string>();
  const externals = new Set<string>();
  const queue = [path.join(projectRoot, entryRelativeFile)];

  while (queue.length > 0) {
    const filePath = queue.shift()!;
    const key = path.resolve(filePath).toLowerCase();
    if (visited.has(key)) continue;
    visited.set(key, path.relative(projectRoot, filePath).replaceAll('\\', '/'));

    for (const specifier of topLevelValueImportSpecifiers(filePath)) {
      const resolved = resolveStartupModule(projectRoot, filePath, specifier);
      if ('external' in resolved && resolved.external) {
        externals.add(resolved.external);
      } else if ('file' in resolved && resolved.file) {
        queue.push(resolved.file);
      }
    }
  }

  const violations: string[] = [];
  for (const external of [...externals].sort()) {
    if (external.startsWith('@mathjax/') || external === 'expo-sharing') {
      violations.push(`eager startup external import: ${external}`);
    }
  }
  for (const relativeFile of [...visited.values()].sort()) {
    if (relativeFile.startsWith('src/ui/composer/generated/')) {
      violations.push(`eager startup generated composer import: ${relativeFile}`);
    }
    if (/Screen\.tsx?$/u.test(relativeFile) && relativeFile !== 'src/features/feed/FeedScreen.tsx') {
      violations.push(`eager startup non-Feed screen import: ${relativeFile}`);
    }
  }
  return violations;
}

describe('lazy startup static import graph', () => {
  it('never eagerly evaluates MathJax, generated composer HTML, expo-sharing, or non-Feed screens from index.ts', () => {
    expect(collectStaticStartupViolations(rootDir, 'index.ts')).toEqual([]);
  });

  it('catches eager startup imports while allowing type-only and function-scoped lazy requires', () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'wz-lazy-startup-'));
    temporaryDirectories.push(fixtureRoot);
    const write = (relativeFile: string, content: string) => {
      const target = path.join(fixtureRoot, relativeFile);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    };

    write(
      'index.ts',
      [
        "import type { TopicScreen } from '@/features/topic/TopicScreen';",
        'export type T = typeof TopicScreen;',
        "export const lazy = () => require('@/features/topic/TopicScreen');"
      ].join('\n')
    );
    write('src/features/topic/TopicScreen.tsx', 'export const TopicScreen = () => null;');
    expect(collectStaticStartupViolations(fixtureRoot)).toEqual([]);

    write(
      'index.ts',
      [
        "import '@mathjax/src';",
        "import * as Sharing from 'expo-sharing';",
        "import '@/ui/composer/generated/editorDocument';",
        "import { TopicScreen } from '@/features/topic/TopicScreen';",
        'export const eager = [Sharing, TopicScreen];'
      ].join('\n')
    );
    write('src/ui/composer/generated/editorDocument.js', 'module.exports = {};');

    expect(collectStaticStartupViolations(fixtureRoot)).toEqual([
      'eager startup external import: @mathjax/src',
      'eager startup external import: expo-sharing',
      'eager startup non-Feed screen import: src/features/topic/TopicScreen.tsx',
      'eager startup generated composer import: src/ui/composer/generated/editorDocument.js'
    ]);
  });

  it.each(['import', 'export'])('follows the module side effect of %s {} from', (keyword) => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'wz-startup-empty-bindings-'));
    temporaryDirectories.push(fixtureRoot);
    writeFileSync(path.join(fixtureRoot, 'index.ts'), `${keyword} {} from 'expo-sharing';`);

    expect(collectStaticStartupViolations(fixtureRoot)).toEqual(['eager startup external import: expo-sharing']);
  });

  it('catches eager module-top-level require calls while allowing deferred callbacks and lazy route getters', () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'wz-lazy-startup-require-'));
    temporaryDirectories.push(fixtureRoot);
    const write = (relativeFile: string, content: string) => {
      const target = path.join(fixtureRoot, relativeFile);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    };

    write('src/features/topic/TopicScreen.tsx', 'export const TopicScreen = () => null;');
    write('src/ui/composer/generated/editorDocument.js', 'module.exports = {};');

    // Negative case: deferred require calls inside callbacks, functions, accessors, and instance members are allowed.
    write(
      'index.ts',
      [
        "import type * as SharingType from 'expo-sharing';",
        "import { type SharingOptions } from 'expo-sharing';",
        "export { type SharingOptions } from 'expo-sharing';",
        "import type { TopicScreen } from '@/features/topic/TopicScreen';",
        'export type LazyTypes = [typeof SharingType, typeof TopicScreen];',
        "export const lazyArrow = () => require('expo-sharing');",
        "export function lazyDeclaration() { return require('expo-sharing'); }",
        "export const lazyExpression = function () { return require('@/features/topic/TopicScreen'); };",
        "export const buttonProps = { onPress: () => require('expo-sharing') };",
        'export const lazyRoutes = {',
        "  get topic() { return require('@/features/topic/TopicScreen'); },",
        "  loadMath() { return require('@mathjax/src'); }",
        '};',
        'export class LazyLoader {',
        "  deferredField = require('expo-sharing');",
        "  constructor() { require('@mathjax/src'); }",
        "  load() { return require('@/features/topic/TopicScreen'); }",
        '}'
      ].join('\n')
    );
    expect(collectStaticStartupViolations(fixtureRoot)).toEqual([]);

    // Positive case 1: direct top-level variable initializer `const sharing = require('expo-sharing')`.
    write('index.ts', ["const sharing = require('expo-sharing');", 'export const shareApi = sharing;'].join('\n'));
    expect(collectStaticStartupViolations(fixtureRoot)).toEqual(['eager startup external import: expo-sharing']);

    // Positive case 2: top-level property access, expression statement, if/block, static class block/field, and transitive local require.
    write('src/eagerHelper.ts', "export const sharing = require('expo-sharing');");
    write('src/features/settings/SettingsScreen.tsx', 'export const SettingsScreen = () => null;');
    write(
      'index.ts',
      [
        "const mathInit = require('@mathjax/src').init;",
        "require('./src/eagerHelper');",
        'if (mathInit) {',
        "  require('@/ui/composer/generated/editorDocument');",
        '}',
        'export class EagerBoot {',
        "  static settings = require('@/features/settings/SettingsScreen');",
        '  static {',
        "    require('@/features/topic/TopicScreen');",
        '  }',
        '}'
      ].join('\n')
    );
    expect(collectStaticStartupViolations(fixtureRoot)).toEqual([
      'eager startup external import: @mathjax/src',
      'eager startup external import: expo-sharing',
      'eager startup non-Feed screen import: src/features/settings/SettingsScreen.tsx',
      'eager startup non-Feed screen import: src/features/topic/TopicScreen.tsx',
      'eager startup generated composer import: src/ui/composer/generated/editorDocument.js'
    ]);
  });
});
