import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import packageConfig from '../../package.json';
import { analyzeArchitecture, ROOT_MODULES } from '../../scripts/check-architecture.mjs';
import { collectStaticStartupViolations, diagnosticProofImports } from '../../scripts/startup-imports.mjs';
import { temporaryDirectory } from './temporaryDirectory';

const rootDir = path.resolve(__dirname, '../..');

function startupFixture(prefix: string) {
  const fixtureRoot = temporaryDirectory(prefix);
  const write = (relativeFile: string, content: string) => {
    const target = path.join(fixtureRoot, relativeFile);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  return { fixtureRoot, write };
}

describe('production imports', () => {
  it('checks the configured entry through Android modules and deferred imports during the architecture check', () => {
    const { fixtureRoot, write } = startupFixture('wz-production-entry-');
    write('package.json', JSON.stringify({ main: './start.ts' }));
    write('start.ts', "export const open = () => require('@/app/panel');");
    write('src/app/panel.ts', 'export const open = () => null;');
    write('dev/diagnostics-proof/index.tsx', 'export type Proof = string;');
    const srcDir = path.join(fixtureRoot, 'src');
    for (const name of ROOT_MODULES) mkdirSync(path.join(srcDir, name), { recursive: true });
    write('src/app/panel.android.ts', "import type { Proof } from '../../dev/diagnostics-proof';");
    expect(analyzeArchitecture(srcDir).issues).toEqual([]);
    write('src/app/panel.android.ts', "export const open = () => import('../../dev/diagnostics-proof');");
    expect(analyzeArchitecture(srcDir).issues).toEqual([
      { code: 'diagnostic-proof-import', message: expect.stringContaining('dev/diagnostics-proof/index.tsx') }
    ]);
  });

  it('follows deferred imports through local modules but ignores comments and type references', () => {
    const { fixtureRoot, write } = startupFixture('wz-production-imports-');
    const proof = 'dev/diagnostics-proof/index.tsx';
    write(proof, 'export type Proof = string;');
    write('index.ts', "// import './dev/diagnostics-proof';\nimport type { Proof } from './dev/diagnostics-proof';");
    expect(diagnosticProofImports(fixtureRoot, 'index.ts')).toEqual([]);
    write('index.ts', "import './dev/diagnostics-proof';");
    expect(diagnosticProofImports(fixtureRoot, 'index.ts')).toEqual([proof]);
    write('index.ts', "export const open = () => require('@/panel');");
    write('src/panel.ts', "export const load = () => import('../dev/diagnostics-proof');");
    expect(diagnosticProofImports(fixtureRoot, 'index.ts')).toEqual([proof]);
  });
});

describe('lazy startup static import graph', () => {
  it('never eagerly evaluates MathJax, generated composer HTML, expo-sharing, or non-Feed screens from index.ts', () => {
    expect(collectStaticStartupViolations(rootDir, packageConfig.main)).toEqual([]);
  });

  it('catches eager startup imports while allowing type-only and function-scoped lazy requires', () => {
    const { fixtureRoot, write } = startupFixture('wz-lazy-startup-');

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
    const fixtureRoot = temporaryDirectory('wz-startup-empty-bindings-');
    writeFileSync(path.join(fixtureRoot, 'index.ts'), `${keyword} {} from 'expo-sharing';`);

    expect(collectStaticStartupViolations(fixtureRoot)).toEqual(['eager startup external import: expo-sharing']);
  });

  it('catches eager module-top-level require calls while allowing deferred callbacks and lazy route getters', () => {
    const { fixtureRoot, write } = startupFixture('wz-lazy-startup-require-');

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
