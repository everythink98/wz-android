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

async function docsRoot(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(root);
  await mkdir(path.join(root, 'docs'));
  return root;
}

function assertOnlyError(errors, pattern) {
  assert.equal(errors.length, 1);
  assert.match(errors[0], pattern);
}

async function createFixture(markdown) {
  const rootDir = await docsRoot('wz-check-docs-');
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
      'Preview cache and output: `.build-cache/android-dev`, `dist/android/dev`.',
      'Generated media: `android/app/build/generated/res/react/release/raw`.',
      'Module APK: `modules/forum-content-selection/android/build/outputs/apk/androidTest/debug/forum-content-selection-debug-androidTest.apk`.',
      'Generated composer: `src/ui/composer/generated/editorDocument.js`.',
      'Native test report: `node_modules/expo-file-system/android/build/test-results/testDebugUnitTest/`.',
      'RN test report: `node_modules/react-native/ReactAndroid/build/test-results/testDebugUnitTest/`.'
    ].join('\n')
  );
  await mkdir(path.join(rootDir, 'modules'));
  await mkdir(path.join(rootDir, '.build-cache'));
  await mkdir(path.join(rootDir, 'dist'));
  await mkdir(path.join(rootDir, 'node_modules'));

  assert.deepEqual(findBrokenDocReferences(rootDir, ['docs/guide.md']), []);
});

test('checks links, paths and commands while ignoring local evidence and external URLs', async () => {
  const root = await createFixture(
    [
      '[existing](../README.md) [missing](missing.md) [external](https://example.com/docs)',
      '`src/existing.ts` `src/missing.ts` `docs/emulator-baseline.md`',
      'Local evidence: [log](../.codex-tmp/previous-run/receipt.log) `.codex-tmp/local.txt`',
      'Root file: `MISSING.md`.',
      '```powershell',
      'npm test -- src/existing.ts src/missing.test.ts',
      '```'
    ].join('\n')
  );
  await mkdir(path.join(root, '.codex-tmp'));
  const errors = findBrokenDocReferences(root, ['docs/guide.md']);
  assert.equal(errors.length, 4);
  for (const [line, file] of [
    [1, 'missing.md'],
    [2, 'src/missing.ts'],
    [4, 'MISSING.md'],
    [6, 'src/missing.test.ts']
  ])
    assert.ok(
      errors.some((error) => error.includes('guide.md:' + line) && error.endsWith(file)),
      file
    );
});

test('discovers only existing markdown files dynamically both outside git and in git repos', async () => {
  const nonGitRoot = await docsRoot('wz-discover-nongit-');
  await mkdir(path.join(nonGitRoot, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(path.join(nonGitRoot, 'memory'));
  await writeFile(path.join(nonGitRoot, 'AGENTS.md'), '# Minimal rules\n');
  await writeFile(path.join(nonGitRoot, 'docs', 'domain-contracts.md'), '# Domain\n');
  await writeFile(path.join(nonGitRoot, 'node_modules', 'pkg', 'README.md'), '# Ignored\n');
  await writeFile(path.join(nonGitRoot, 'memory', 'project.md'), '# Ignored memory\n');

  assert.deepEqual(discoverMarkdownFiles(nonGitRoot), ['AGENTS.md', 'docs/domain-contracts.md']);

  const gitRoot = await docsRoot('wz-discover-git-cjk-');
  await mkdir(path.join(gitRoot, 'memory'));
  await writeFile(path.join(gitRoot, '.gitignore'), 'docs/emulator-baseline.md\nmemory/\n');
  await writeFile(path.join(gitRoot, 'AGENTS.md'), '# Rules\n');
  await writeFile(path.join(gitRoot, 'docs', 'unstaged.md'), '# New guide before git add\n');
  await writeFile(path.join(gitRoot, '发布指南.md'), 'Broken reference: [缺失文档](docs/missing.md)\n');
  await writeFile(
    path.join(gitRoot, 'docs', 'emulator-baseline.md'),
    'Ignored: [ignored](missing-local.md) `npm run removed-script` `ACCOUNT-99`\n'
  );
  await writeFile(path.join(gitRoot, 'memory', '本地笔记.md'), 'Ignored broken: [ignored](missing-memory.md)\n');
  execFileSync('git', ['init'], { cwd: gitRoot, stdio: 'ignore' });
  // Keep Git's default path octal-quoting enabled so global core.quotepath=false cannot mask regressions.
  execFileSync('git', ['config', 'core.quotepath', 'true'], { cwd: gitRoot, stdio: 'ignore' });
  execFileSync('git', ['add', '--', '.gitignore', 'AGENTS.md', '发布指南.md'], { cwd: gitRoot, stdio: 'ignore' });

  const discovered = discoverMarkdownFiles(gitRoot);
  assert.deepEqual(discovered.sort(), ['AGENTS.md', 'docs/unstaged.md', '发布指南.md']);
  assert.deepEqual(findKnowledgeContractErrors(gitRoot), []);

  assertOnlyError(findBrokenDocReferences(gitRoot, discovered), /^发布指南\.md:1 引用不存在：docs\/missing\.md$/);
});

test('validates capability references against the typed registry', async () => {
  const rootDir = await createFixture('Valid: `FEED-01` `ACCOUNT-02/03` `RELEASE-01`. Invalid: `FEED-99`.\n');
  assertOnlyError(findKnowledgeContractErrors(rootDir, ['docs/guide.md']), /docs\/guide\.md:1.*FEED-99.*不存在/);
});

test('reports duplicate registry entries and allows repeated references in Markdown', async () => {
  const rootDir = await createFixture('`REG-FEED-001` protects `FEED-01` and references `FEED-01` twice.\n');
  assert.deepEqual(findKnowledgeContractErrors(rootDir, ['docs/guide.md']), []);
  assertOnlyError(
    findKnowledgeContractErrors(rootDir, ['docs/guide.md'], { capabilityIds: ['FEED-01', 'FEED-01'] }),
    /FEED-01.*重复定义/
  );
});

test('reports tracked Markdown references to undefined npm scripts', async () => {
  const rootDir = await createFixture('Run npm run verify.\n运行 npm run missing。\n`npm run verify`');
  await writeFile(path.join(rootDir, 'package.json'), JSON.stringify({ scripts: { verify: 'echo ok' } }));
  assertOnlyError(
    findKnowledgeContractErrors(rootDir, ['docs/guide.md']),
    /docs\/guide\.md:2.*npm script missing.*不存在/
  );
});

test('validates grouped and ranged references without treating live, technical or issue IDs as capabilities', async () => {
  const root = await createFixture(
    '`ACCOUNT-01/99/FEED-98` `SEARCH-01..03` `API-35` `UTF-16` `LIVE-ACCOUNT-99` `REG-ACCOUNT-001` `ACCOUNT-100` `ACCOUNT-999`'
  );
  const errors = findKnowledgeContractErrors(root, ['docs/guide.md'], {
    capabilityIds: ['ACCOUNT-01', 'ACCOUNT-100', 'FEED-01', 'SEARCH-01', 'SEARCH-03']
  });
  assert.equal(errors.length, 4);
  for (const id of ['ACCOUNT-99', 'FEED-98', 'SEARCH-02', 'ACCOUNT-999'])
    assert.ok(
      errors.some((error) => error.includes(id + ' 不存在')),
      id
    );
});
