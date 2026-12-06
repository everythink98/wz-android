import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { findBrokenDocReferences, findKnowledgeContractErrors } from './check-docs.mjs';

const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

async function createFixture(markdown) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'wz-check-docs-'));
  temporaryDirectories.push(rootDir);
  await mkdir(path.join(rootDir, 'docs'));
  await mkdir(path.join(rootDir, 'android'));
  await mkdir(path.join(rootDir, 'src'));
  await writeFile(path.join(rootDir, 'README.md'), '# fixture\n');
  await writeFile(path.join(rootDir, 'src', 'existing.ts'), 'export {};\n');
  await writeFile(path.join(rootDir, 'docs', 'guide.md'), markdown);
  return rootDir;
}

test('allows documented build output paths before generated files exist', async () => {
  const rootDir = await createFixture(
    [
      'Output directory: `android/app/build/outputs/apk/release/`.',
      'Published APK: `android/app/build/outputs/apk/release/app-arm64-v8a-release.apk`.',
      'Smoke APK: `android/app/build/outputs/apk/release/app-x86_64-smoke-dev.apk`.',
      'Generated media: `android/app/build/generated/res/react/release/raw`.',
      'Native test report: `node_modules/expo-file-system/android/build/test-results/testDebugUnitTest/`.',
      'RN test report: `node_modules/react-native/ReactAndroid/build/test-results/testDebugUnitTest/`.'
    ].join('\n')
  );
  await mkdir(path.join(rootDir, 'node_modules'));

  const errors = findBrokenDocReferences(rootDir, ['docs/guide.md']);

  assert.deepEqual(errors, []);
});

test('reports broken relative Markdown links', async () => {
  const rootDir = await createFixture(
    ['[existing](../README.md)', '[missing](missing.md)', '[external](https://example.com/docs)'].join('\n')
  );

  const errors = findBrokenDocReferences(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:2.*missing\.md/);
});

test('reports broken backticked repository paths without requiring local-only files', async () => {
  const rootDir = await createFixture(
    [
      'Existing: `src/existing.ts`.',
      'Missing: `src/missing.ts`.',
      'Local-only baseline: `docs/emulator-baseline.md`.',
      'Local-only evidence: `.codex-tmp/previous-run/receipt.log`.',
      '[Local-only evidence](../.codex-tmp/previous-run/receipt.log)',
      'Command: `npm run typecheck`.'
    ].join('\n')
  );

  await mkdir(path.join(rootDir, '.codex-tmp'));
  const errors = findBrokenDocReferences(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:2.*src\/missing\.ts/);
});

test('reports a broken backticked repository file at the repository root', async () => {
  const rootDir = await createFixture('Missing root file: `MISSING.md`.\n');

  const errors = findBrokenDocReferences(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:1.*MISSING\.md/);
});

test('reports a broken repository path inside a fenced test command', async () => {
  const rootDir = await createFixture(
    ['```powershell', 'npm test -- src/existing.ts src/missing.test.ts', '```'].join('\n')
  );

  const errors = findBrokenDocReferences(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:2.*src\/missing\.test\.ts/);
});

async function createKnowledgeFixture({ productMap, source = 'export {};\n', markdown, cleanupMap, packageScripts }) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'wz-knowledge-contract-'));
  temporaryDirectories.push(rootDir);
  await mkdir(path.join(rootDir, 'docs'));
  await mkdir(path.join(rootDir, 'src'));
  await writeFile(path.join(rootDir, 'docs', 'product-map.md'), productMap);
  await writeFile(path.join(rootDir, 'src', 'screen.tsx'), source);
  if (markdown !== undefined) {
    await writeFile(path.join(rootDir, 'docs', 'guide.md'), markdown);
  }
  if (cleanupMap !== undefined) {
    await writeFile(path.join(rootDir, 'docs', 'code-cleanup-map.md'), cleanupMap);
  }
  if (packageScripts !== undefined) {
    await writeFile(path.join(rootDir, 'package.json'), JSON.stringify({ scripts: packageScripts }));
  }
  return rootDir;
}

test('reports duplicate capability definitions in the product map without regression-corpus.md', async () => {
  const rootDir = await createKnowledgeFixture({
    productMap: ['## 能力清单', '| `FEED-01` | first |', '| `FEED-01` | duplicate |', '## 四站能力矩阵'].join('\n')
  });

  assert.match(findKnowledgeContractErrors(rootDir).join('\n'), /FEED-01.*重复定义/);
});

test('reports tracked Markdown references to undefined npm scripts without regression-corpus.md', async () => {
  const rootDir = await createKnowledgeFixture({
    productMap: ['## 能力清单', '| `RELEASE-01` | first |', '## 四站能力矩阵'].join('\n'),
    markdown: ['Run npm run verify.', '运行 npm run missing。', '`npm run verify`'].join('\n'),
    packageScripts: { verify: 'echo ok' }
  });

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:2.*npm script missing.*不存在/);
});

test('reports unknown capability references including shorthand without parsing scenario or historical REG ids', async () => {
  const rootDir = await createKnowledgeFixture({
    productMap: ['## 能力清单', '| `ACCOUNT-01` | first |', '## 四站能力矩阵'].join('\n'),
    markdown: '`ACCOUNT-01/99` `LIVE-ACCOUNT-99` `REG-ACCOUNT-001`\n'
  });

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:1.*ACCOUNT-99.*不存在/);
});

test('reports unknown capability references in cross-family shorthand without regression-corpus.md', async () => {
  const rootDir = await createKnowledgeFixture({
    productMap: ['## 能力清单', '| `FEED-01` | first |', '| `ACCOUNT-01` | second |', '## 四站能力矩阵'].join('\n'),
    markdown: '`ACCOUNT-01/FEED-99`\n'
  });

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:1.*FEED-99.*不存在/);
});

test('ignores technical identifiers and validates capability numbers of any length', async () => {
  const rootDir = await createKnowledgeFixture({
    productMap: ['## 能力清单', '| `ACCOUNT-100` | first |', '## 四站能力矩阵'].join('\n'),
    markdown: '`API-35` `UTF-16` `ACCOUNT-100` `ACCOUNT-999`\n'
  });

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:1.*ACCOUNT-999.*不存在/);
});

test('does not validate a local historical baseline as current documentation', async () => {
  const rootDir = await createKnowledgeFixture({
    productMap: ['## 能力清单', '| `ACCOUNT-01` | first |', '## 四站能力矩阵'].join('\n'),
    markdown: '`ACCOUNT-01` `REG-ACCOUNT-001` `npm run verify`\n',
    packageScripts: { verify: 'echo ok' }
  });
  await writeFile(
    path.join(rootDir, 'docs', 'emulator-baseline.md'),
    '`ACCOUNT-99` `REG-ACCOUNT-999` `npm run removed-script` `src/removed.ts`\n'
  );

  assert.deepEqual(findKnowledgeContractErrors(rootDir, ['docs/guide.md']), []);
});

test('does not parse a historical REG id in cleanup map as a product capability id', async () => {
  const rootDir = await createKnowledgeFixture({
    productMap: ['## 能力清单', '| `FEED-01` | first |', '## 四站能力矩阵'].join('\n'),
    cleanupMap: '`REG-FEED-001` protects `FEED-01`.\n'
  });

  assert.deepEqual(findKnowledgeContractErrors(rootDir), []);
});

test('reports retired user-facing authentication terms in source files and stable docs', async () => {
  const rootDir = await createKnowledgeFixture({
    productMap: ['## 能力清单', '| `ACCOUNT-01` | 生物认证 |', '## 四站能力矩阵'].join('\n'),
    source: "export const label = '身份识别保护';\n"
  });

  const errors = findKnowledgeContractErrors(rootDir).join('\n');
  assert.match(errors, /src\/screen\.tsx:1.*身份识别保护/);
  assert.match(errors, /docs\/product-map\.md:2.*生物认证/);
});
