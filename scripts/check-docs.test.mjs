import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { discoverMarkdownFiles, findBrokenDocReferences, findKnowledgeContractErrors } from './check-docs.mjs';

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
      'Persistent smoke APK: `dist/android/smoke/app-x86_64-smoke-dev.apk`.',
      'ARM smoke APK: `dist/android/smoke/app-arm64-v8a-smoke-dev.apk`.',
      'Generated media: `android/app/build/generated/res/react/release/raw`.',
      'Module APK: `modules/forum-content-selection/android/build/outputs/apk/androidTest/debug/forum-content-selection-debug-androidTest.apk`.',
      'Generated composer: `src/ui/composer/generated/editorDocument.js`.',
      'Native test report: `node_modules/expo-file-system/android/build/test-results/testDebugUnitTest/`.',
      'RN test report: `node_modules/react-native/ReactAndroid/build/test-results/testDebugUnitTest/`.'
    ].join('\n')
  );
  await mkdir(path.join(rootDir, 'modules'));
  await mkdir(path.join(rootDir, 'dist'));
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

test('discovers only existing markdown files dynamically both outside git and in git repos', async () => {
  const nonGitRoot = await mkdtemp(path.join(os.tmpdir(), 'wz-discover-nongit-'));
  temporaryDirectories.push(nonGitRoot);
  await mkdir(path.join(nonGitRoot, 'docs'));
  await mkdir(path.join(nonGitRoot, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(path.join(nonGitRoot, 'memory'));
  await writeFile(path.join(nonGitRoot, 'AGENTS.md'), '# Minimal rules\n');
  await writeFile(path.join(nonGitRoot, 'docs', 'domain-contracts.md'), '# Domain\n');
  await writeFile(path.join(nonGitRoot, 'node_modules', 'pkg', 'README.md'), '# Ignored\n');
  await writeFile(path.join(nonGitRoot, 'memory', 'project.md'), '# Ignored memory\n');

  assert.deepEqual(discoverMarkdownFiles(nonGitRoot), ['AGENTS.md', 'docs/domain-contracts.md']);

  const gitRoot = await mkdtemp(path.join(os.tmpdir(), 'wz-discover-git-'));
  temporaryDirectories.push(gitRoot);
  await mkdir(path.join(gitRoot, 'docs'));
  await mkdir(path.join(gitRoot, 'memory'));
  await writeFile(path.join(gitRoot, '.gitignore'), 'docs/emulator-baseline.md\nmemory/\n');
  await writeFile(path.join(gitRoot, 'AGENTS.md'), '# Minimal root only\n');
  await writeFile(path.join(gitRoot, 'docs', 'domain-contracts.md'), '# New formal doc before git add\n');
  await writeFile(path.join(gitRoot, 'docs', 'emulator-baseline.md'), '[ignored](missing.md)\n');
  await writeFile(path.join(gitRoot, 'memory', 'project.md'), '[ignored](missing.md)\n');
  execFileSync('git', ['init'], { cwd: gitRoot, stdio: 'ignore' });
  execFileSync('git', ['add', '.gitignore', 'AGENTS.md'], { cwd: gitRoot, stdio: 'ignore' });

  assert.deepEqual(discoverMarkdownFiles(gitRoot), ['AGENTS.md', 'docs/domain-contracts.md']);
  assert.deepEqual(findBrokenDocReferences(gitRoot, discoverMarkdownFiles(gitRoot)), []);
  assert.deepEqual(findKnowledgeContractErrors(gitRoot), []);
});

test('discovers and validates tracked Chinese markdown files under default git core.quotepath while excluding gitignored local docs', async () => {
  const gitRoot = await mkdtemp(path.join(os.tmpdir(), 'wz-discover-git-cjk-'));
  temporaryDirectories.push(gitRoot);
  await mkdir(path.join(gitRoot, 'docs'));
  await mkdir(path.join(gitRoot, 'memory'));
  await writeFile(path.join(gitRoot, '.gitignore'), 'docs/emulator-baseline.md\nmemory/\n');
  await writeFile(path.join(gitRoot, 'AGENTS.md'), '# Rules\n');
  await writeFile(path.join(gitRoot, '发布指南.md'), 'Broken reference: [缺失文档](docs/missing.md)\n');
  await writeFile(path.join(gitRoot, 'docs', 'emulator-baseline.md'), 'Ignored broken: [ignored](missing-local.md)\n');
  await writeFile(path.join(gitRoot, 'memory', '本地笔记.md'), 'Ignored broken: [ignored](missing-memory.md)\n');
  execFileSync('git', ['init'], { cwd: gitRoot, stdio: 'ignore' });
  // Keep Git's default path octal-quoting enabled so global core.quotepath=false cannot mask regressions.
  execFileSync('git', ['config', 'core.quotepath', 'true'], { cwd: gitRoot, stdio: 'ignore' });
  execFileSync('git', ['add', '--', '.gitignore', 'AGENTS.md', '发布指南.md'], { cwd: gitRoot, stdio: 'ignore' });

  const discovered = discoverMarkdownFiles(gitRoot);
  assert.deepEqual(discovered, ['AGENTS.md', '发布指南.md']);

  const errors = findBrokenDocReferences(gitRoot, discovered);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^发布指南\.md:1 引用不存在：docs\/missing\.md$/);
});

async function createKnowledgeFixture({ productMap, markdown, cleanupMap, packageScripts }) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'wz-knowledge-contract-'));
  temporaryDirectories.push(rootDir);
  await mkdir(path.join(rootDir, 'docs'));
  if (productMap !== undefined) {
    await writeFile(path.join(rootDir, 'docs', 'product-map.md'), productMap);
  }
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

test('validates capability references against the typed registry without requiring docs/product-map.md', async () => {
  const rootDir = await createKnowledgeFixture({
    markdown: 'Valid: `FEED-01` `ACCOUNT-02/03` `RELEASE-01`. Invalid: `FEED-99`.\n'
  });

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:1.*FEED-99.*不存在/);
});

test('reports duplicate capability definitions in docs/product-map.md when present', async () => {
  const rootDir = await createKnowledgeFixture({
    productMap: ['## 能力清单', '| `FEED-01` | first |', '| `FEED-01` | duplicate |', '## 四站能力矩阵'].join('\n')
  });

  assert.match(findKnowledgeContractErrors(rootDir, ['docs/product-map.md']).join('\n'), /FEED-01.*重复定义/);
});

test('reports duplicate capability definitions in the registry list', async () => {
  const rootDir = await createKnowledgeFixture({
    markdown: '`FEED-01`\n'
  });

  assert.match(
    findKnowledgeContractErrors(rootDir, ['docs/guide.md'], { capabilityIds: ['FEED-01', 'FEED-01'] }).join('\n'),
    /FEED-01.*重复定义/
  );
});

test('reports tracked Markdown references to undefined npm scripts without product-map.md', async () => {
  const rootDir = await createKnowledgeFixture({
    markdown: ['Run npm run verify.', '运行 npm run missing。', '`npm run verify`'].join('\n'),
    packageScripts: { verify: 'echo ok' }
  });

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md']);

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:2.*npm script missing.*不存在/);
});

test('reports unknown capability references including shorthand without parsing scenario or historical REG ids', async () => {
  const rootDir = await createKnowledgeFixture({
    markdown: '`ACCOUNT-01/99` `LIVE-ACCOUNT-99` `REG-ACCOUNT-001`\n'
  });

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md'], { capabilityIds: ['ACCOUNT-01'] });

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:1.*ACCOUNT-99.*不存在/);
});

test('reports unknown capability references in cross-family shorthand', async () => {
  const rootDir = await createKnowledgeFixture({
    markdown: '`ACCOUNT-01/FEED-99`\n'
  });

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md'], {
    capabilityIds: ['FEED-01', 'ACCOUNT-01']
  });

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:1.*FEED-99.*不存在/);
});

test('ignores technical identifiers and validates capability numbers of any length', async () => {
  const rootDir = await createKnowledgeFixture({
    markdown: '`API-35` `UTF-16` `ACCOUNT-100` `ACCOUNT-999`\n'
  });

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md'], { capabilityIds: ['ACCOUNT-100'] });

  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:1.*ACCOUNT-999.*不存在/);
});

test('does not validate a local historical baseline as current documentation', async () => {
  const rootDir = await createKnowledgeFixture({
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
    cleanupMap: '`REG-FEED-001` protects `FEED-01`.\n'
  });

  assert.deepEqual(findKnowledgeContractErrors(rootDir, ['docs/code-cleanup-map.md']), []);
});

test('reports retired user-facing authentication terms in checked Markdown files without scanning src/', async () => {
  const rootDir = await createKnowledgeFixture({
    markdown: '禁止出现：生物认证。\n'
  });
  await mkdir(path.join(rootDir, 'src'));
  await writeFile(path.join(rootDir, 'src', 'screen.tsx'), "export const label = '身份识别保护';\n");

  const errors = findKnowledgeContractErrors(rootDir, ['docs/guide.md']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /docs\/guide\.md:1.*生物认证/);
});
