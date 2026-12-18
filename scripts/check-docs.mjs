import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_CAPABILITY_IDS } from '../tests/contracts/capabilities.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const optionalRepositoryPaths = new Set([
  'docs/emulator-baseline.md',
  'android/app/build/generated/res/react/release/raw',
  'android/app/build/outputs/apk/release',
  'android/app/build/outputs/apk/release/app-arm64-v8a-release.apk',
  'android/app/build/outputs/apk/release/app-x86_64-smoke-dev.apk',
  'dist/android',
  'dist/android/smoke/app-x86_64-smoke-dev.apk',
  'dist/android/smoke/app-arm64-v8a-smoke-dev.apk',
  'node_modules/expo-file-system/android/build/test-results/testDebugUnitTest',
  'node_modules/react-native/ReactAndroid/build/test-results/testDebugUnitTest',
  'release-manifest.json'
]);
const ignoredWalkDirectories = new Set([
  '.claude',
  '.codex-tmp',
  '.expo',
  '.expo-shared',
  '.git',
  'android',
  'build',
  'coverage',
  'diagnostic-symbols',
  'dist',
  'dogfood-output',
  'ios',
  'memory',
  'node_modules',
  'tmp'
]);
const retiredUserFacingTerms = ['生物凭证', '生物认证', '身份识别保护', '身份安全识别'];

function lineNumberAt(text, index) {
  return text.slice(0, index).split(/\r?\n/).length;
}

function normalizeRepositoryPath(value) {
  return value
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/[?#].*$/, '');
}

function isExternalReference(value) {
  return value.startsWith('#') || value.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(value);
}

function resolveReference(root, markdownFile, value) {
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    decoded = value;
  }
  const withoutAnchor = decoded.replace(/[?#].*$/, '');
  if (!withoutAnchor) return undefined;
  return path.resolve(root, path.dirname(markdownFile), withoutAnchor);
}

function repositoryRelativePath(root, absolutePath) {
  const relative = path.relative(root, absolutePath);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
    ? relative.replaceAll('\\', '/')
    : undefined;
}

function withoutFencedCode(text) {
  return text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (block) => block.replace(/[^\r\n]/g, ' '));
}

function fencedCodeBlocks(text) {
  return [...text.matchAll(/```[^\r\n]*\r?\n([\s\S]*?)```|~~~[^\r\n]*\r?\n([\s\S]*?)~~~/g)].map((match) => {
    const content = match[1] ?? match[2] ?? '';
    return {
      content,
      index: (match.index ?? 0) + match[0].indexOf(content)
    };
  });
}

function isRepositoryPath(root, value) {
  if (!value || /\s|[*?{}<>|]/.test(value) || isExternalReference(value) || path.isAbsolute(value)) return false;
  const normalized = normalizeRepositoryPath(value);
  if (!normalized.includes('/')) return /\.(?:md|tsx?|jsx?|mjs|cjs|json|ya?ml)$/i.test(normalized);
  const [topLevel] = normalized.split('/');
  return topLevel === 'docs' || existsSync(path.join(root, topLevel));
}

function isOptionalGeneratedPath(relativeTarget) {
  return (
    optionalRepositoryPaths.has(relativeTarget) ||
    relativeTarget === '.codex-tmp' ||
    relativeTarget.startsWith('.codex-tmp/') ||
    /^modules\/[^/]+\/android\/build(?:\/|$)/.test(relativeTarget) ||
    /^src\/ui\/composer\/generated(?:\/|$)/.test(relativeTarget)
  );
}

function addMissingReference(errors, root, markdownFile, text, index, reference, targetPath) {
  const relativeTarget = repositoryRelativePath(root, targetPath);
  if (relativeTarget && isOptionalGeneratedPath(relativeTarget)) return;
  if (!relativeTarget || !existsSync(targetPath)) {
    errors.push(`${markdownFile.replaceAll('\\', '/')}:${lineNumberAt(text, index)} 引用不存在：${reference}`);
  }
}

export function findBrokenDocReferences(root, markdownFiles) {
  const errors = [];

  for (const markdownFile of markdownFiles) {
    const absoluteMarkdownFile = path.join(root, markdownFile);
    if (!existsSync(absoluteMarkdownFile)) {
      errors.push(`${markdownFile} 不存在`);
      continue;
    }

    const text = readFileSync(absoluteMarkdownFile, 'utf8');
    const prose = withoutFencedCode(text);
    const inlineLinkPattern = /!?\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))/g;
    const referenceLinkPattern = /^\s*\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/gm;

    for (const pattern of [inlineLinkPattern, referenceLinkPattern]) {
      for (const match of prose.matchAll(pattern)) {
        const reference = match[1] ?? match[2];
        if (isExternalReference(reference)) continue;
        const targetPath = resolveReference(root, markdownFile, reference);
        if (targetPath) addMissingReference(errors, root, markdownFile, text, match.index, reference, targetPath);
      }
    }

    for (const match of prose.matchAll(/`([^`\r\n]+)`/g)) {
      const reference = match[1].replace(/[.,;:]$/, '');
      if (!isRepositoryPath(root, reference)) continue;
      const normalized = normalizeRepositoryPath(reference);
      addMissingReference(errors, root, markdownFile, text, match.index, reference, path.resolve(root, normalized));
    }

    for (const block of fencedCodeBlocks(text)) {
      for (const match of block.content.matchAll(/\S+/g)) {
        const reference = match[0].replace(/^[('"`]+|[)'"`,;:]+$/g, '');
        if (!isRepositoryPath(root, reference)) continue;
        const normalized = normalizeRepositoryPath(reference);
        addMissingReference(
          errors,
          root,
          markdownFile,
          text,
          block.index + match.index,
          reference,
          path.resolve(root, normalized)
        );
      }
    }
  }

  return errors;
}

function walkMarkdownFiles(root, currentDirectory = root) {
  if (!existsSync(currentDirectory)) return [];
  const results = [];
  for (const entry of readdirSync(currentDirectory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (ignoredWalkDirectories.has(entry.name) || entry.name.startsWith('tmp-')) continue;
      results.push(...walkMarkdownFiles(root, path.join(currentDirectory, entry.name)));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.md')) {
      const relative = repositoryRelativePath(root, path.join(currentDirectory, entry.name));
      if (relative) results.push(relative);
    }
  }
  return results.sort();
}

export function discoverMarkdownFiles(root) {
  if (existsSync(path.join(root, '.git'))) {
    try {
      const discovered = execFileSync(
        'git',
        ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.md'],
        { cwd: root, encoding: 'utf8' }
      )
        .split('\0')
        .map((file) => file.replaceAll('\\', '/'))
        .filter(Boolean)
        .filter((file) => existsSync(path.join(root, file)));
      const files = new Set(discovered);
      if (existsSync(path.join(root, 'AGENTS.md'))) files.add('AGENTS.md');
      return [...files].sort();
    } catch {
      // Fall back to filesystem discovery if git is unavailable.
    }
  }
  return walkMarkdownFiles(root);
}

export function findKnowledgeContractErrors(
  root,
  markdownFiles = discoverMarkdownFiles(root),
  { capabilityIds = ALL_CAPABILITY_IDS } = {}
) {
  const errors = [];
  const checkedMarkdown = markdownFiles
    .filter((file) => existsSync(path.join(root, file)))
    .map((file) => ({ file: file.replaceAll('\\', '/'), text: readFileSync(path.join(root, file), 'utf8') }));

  function checkDuplicateIds(ids, file) {
    const counts = new Map();
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    for (const [id, count] of counts) {
      if (count > 1) errors.push(`${file}：${id} 重复定义`);
    }
    return counts;
  }
  const knownCapabilities = checkDuplicateIds(capabilityIds, 'tests/contracts/capabilities.mjs');

  const productMapEntry = checkedMarkdown.find(({ file }) => file === 'docs/product-map.md');
  if (productMapEntry) {
    const capabilitySection =
      productMapEntry.text.match(/## 能力清单([\s\S]*?)(?=\r?\n## (?:四|五)站能力矩阵)/)?.[1] ?? '';
    const declaredIds = [...capabilitySection.matchAll(/^\|\s*`([A-Z]+-\d+)`\s*\|/gm)].map((match) => match[1]);
    checkDuplicateIds(declaredIds, 'docs/product-map.md');
  }

  if (capabilityIds.length) {
    const capabilityFamilies = [...new Set(capabilityIds.map((id) => id.slice(0, id.lastIndexOf('-'))))];
    const capabilityFamilyPattern = capabilityFamilies.join('|');
    const capabilityPattern = new RegExp(
      `(?<![A-Z/-])(${capabilityFamilyPattern})-(\\d+)((?:/(?:(?:${capabilityFamilyPattern})-)?\\d+)*)\\b`,
      'g'
    );
    for (const { file, text } of checkedMarkdown) {
      for (const match of text.matchAll(capabilityPattern)) {
        let family = match[1];
        const references = [`${family}-${match[2]}`];
        for (const suffix of match[3].split('/').filter(Boolean)) {
          const parsedSuffix = /^(?:([A-Z]+)-)?(\d+)$/.exec(suffix);
          family = parsedSuffix?.[1] ?? family;
          references.push(`${family}-${parsedSuffix?.[2]}`);
        }
        for (const capabilityId of references) {
          if (!knownCapabilities.has(capabilityId)) {
            errors.push(`${file}:${lineNumberAt(text, match.index ?? 0)} 引用的能力 ${capabilityId} 不存在`);
          }
        }
      }
    }
  }

  const packageJsonPath = path.join(root, 'package.json');
  if (existsSync(packageJsonPath)) {
    const packageScripts = new Set(Object.keys(JSON.parse(readFileSync(packageJsonPath, 'utf8')).scripts ?? {}));
    const npmScriptPattern = /\bnpm\s+run\s+([A-Za-z0-9][A-Za-z0-9:._-]*)(?=$|[\s`"'|;&<>()\],，。！？；：])/g;
    for (const { file, text } of checkedMarkdown) {
      for (const match of text.matchAll(npmScriptPattern)) {
        const script = packageScripts.has(match[1]) ? match[1] : match[1].replace(/[.!?;:]+$/, '');
        if (!packageScripts.has(script)) {
          errors.push(`${file}:${lineNumberAt(text, match.index ?? 0)} 引用的 npm script ${script} 不存在`);
        }
      }
    }
  }

  for (const { file, text } of checkedMarkdown) {
    for (const term of retiredUserFacingTerms) {
      const index = text.indexOf(term);
      if (index >= 0) {
        errors.push(`${file}:${lineNumberAt(text, index)} 禁止旧用户可见术语：${term}`);
      }
    }
  }
  return errors;
}

function main() {
  const markdownFiles = discoverMarkdownFiles(rootDir);
  const errors = [
    ...findBrokenDocReferences(rootDir, markdownFiles),
    ...findKnowledgeContractErrors(rootDir, markdownFiles)
  ];
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
    return;
  }
  console.log(`文档引用检查通过（${markdownFiles.length} 个 Markdown 文件）`);
}

if (import.meta.main) main();
