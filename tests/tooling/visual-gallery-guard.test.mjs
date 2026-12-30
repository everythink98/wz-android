import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const projectRoot = path.resolve(import.meta.dirname, '..', '..');

function read(relativePath) {
  return fs.readFileSync(path.join(projectRoot, relativePath), 'utf8');
}

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(target);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [target] : [];
  });
}

test('registers the gallery with network access blocked', async () => {
  const entry = ts.transpileModule(read('dev/visual-gallery/index.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  });
  const registered = [];
  const VisualGalleryApp = () => {};
  const context = {
    exports: {},
    fetch: async () => undefined,
    require: (name) => {
      if (name === 'expo') return { registerRootComponent: (app) => registered.push({ app, fetch: context.fetch }) };
      if (name === './VisualGalleryApp') return { VisualGalleryApp };
    }
  };
  runInNewContext(entry.outputText, context);
  assert.deepEqual(
    registered.map(({ app }) => app),
    [VisualGalleryApp]
  );
  await assert.rejects(registered[0].fetch('https://visual.invalid/'), /Visual Gallery blocks network requests/);
  assert.equal(context.fetch, registered[0].fetch);
  assert.equal(JSON.parse(read('package.json')).scripts['visual:gallery'], 'node scripts/start-visual-gallery.mjs');
});

const forbidden = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'openURL', 'openBrowserAsync', 'SavedCredential']);

function assertVisualSource(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  function visit(node) {
    const namedAccess =
      ts.isStringLiteralLike(node) && (ts.isElementAccessExpression(node.parent) || ts.isImportSpecifier(node.parent));
    if ((ts.isIdentifier(node) || namedAccess) && forbidden.has(node.text)) {
      assert.fail(file + ' references ' + node.text);
    }
    if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isPropertySignature(node) ||
      ts.isJsxAttribute(node)
    ) {
      const key = ts.isComputedPropertyName(node.name) ? node.name.expression : node.name;
      if (/^(?:password|token)$/i.test(key.text)) assert.fail(file + ' defines ' + key.text);
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
      for (const match of node.text.matchAll(/https?:\/\/[^'"\s<]*/gi)) {
        assert.match(new URL(match[0]).hostname, /\.invalid$/);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function assertVisualSources(scenarioRoot) {
  const sources = sourceFiles(scenarioRoot).filter((file) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file));
  assert.ok(sources.length > 0);
  for (const file of sources) assertVisualSource(file);
}

test('keeps visual scenarios deterministic and free of credentials or direct I/O', () => {
  assertVisualSource(path.join(projectRoot, 'dev/visual-gallery/VisualGalleryApp.tsx'));
  assertVisualSources(path.join(projectRoot, 'tests', 'ui', 'visual'));
});

test('distinguishes visual helper references and calls from comments and labels', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wz-visual-guard-'));
  try {
    fs.writeFileSync(path.join(directory, 'manifest.tsx'), 'export const scenario = {};');
    const helper = path.join(directory, 'helper.ts');
    for (const [source, reason] of [
      ["export const load = () => fetch('https://visual.invalid/data');", /fetch/],
      ["export const load = () => ['https://visual.invalid/'].map(fetch);", /fetch/],
      ["const request = globalThis['fetch'];", /fetch/],
      ['const launch = Linking.openURL;', /openURL/],
      ["import { openBrowserAsync as open } from 'expo-web-browser';", /openBrowserAsync/],
      ["import type {\n SavedCredential as Saved\n} from './model';", /SavedCredential/],
      ["export const settings = { 'token': 'fixture' };", /token/],
      ["export const href = 'https://real.example/';", /invalid/]
    ]) {
      fs.writeFileSync(helper, source);
      assert.throws(() => assertVisualSources(directory), reason, source);
    }
    fs.writeFileSync(helper, "// fetch('https://real.example/')\nexport const label = 'Linking.openURL()';");
    assert.doesNotThrow(() => assertVisualSources(directory));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
