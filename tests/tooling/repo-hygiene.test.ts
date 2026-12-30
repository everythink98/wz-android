import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { temporaryDirectory } from './temporaryDirectory';
import { expectExcludes, expectIncludes } from '../unit/checks';

const rootDir = path.resolve(__dirname, '../..');

const FORBIDDEN_TRACKED_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'keystore', pattern: /\.(?:keystore|jks)$/iu },
  { name: 'local-env-secret', pattern: /(?:^|\/)\.env(?:\.[^/]+)?\.local$/iu },
  { name: 'android-package-artifact', pattern: /\.(?:apk|aab)$/iu },
  { name: 'sqlite-database', pattern: /\.(?:sqlite3?|db)(?:-wal|-shm)?$/iu },
  { name: 'log-or-bundle-artifact', pattern: /\.(?:log|bundle)$/iu },
  {
    name: 'generated-or-output-directory',
    pattern: /^(?:android|\.expo|diagnostic-symbols|src\/ui\/composer\/generated)\//u
  }
];

const REQUIRED_IGNORED_SAMPLE_PATHS = [
  'release.keystore',
  'signing.jks',
  '.env.release.local',
  '.env.local',
  'app-release.apk',
  'app-release.aab',
  'reader-data.sqlite',
  'reader-data.sqlite-wal',
  'reader-data.sqlite-shm',
  'capture.mp4'
];

function findForbiddenTrackedFiles(trackedFiles: readonly string[]): string[] {
  const violations: string[] = [];
  for (const file of trackedFiles) {
    const normalized = file.replaceAll('\\', '/');
    for (const { name, pattern } of FORBIDDEN_TRACKED_PATTERNS) {
      if (pattern.test(normalized)) {
        violations.push(`${normalized} (${name})`);
      }
    }
  }
  return violations;
}

function listTrackedFiles(repoRoot: string): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' }).split('\0').filter(Boolean);
}

function listContradictedTrackedFiles(repoRoot: string): string[] {
  return execFileSync('git', ['ls-files', '-z', '-i', '-c', '--exclude-per-directory=.gitignore'], {
    cwd: repoRoot,
    encoding: 'utf8'
  })
    .split('\0')
    .filter(Boolean);
}

function listIgnoredPaths(repoRoot: string, samplePaths: readonly string[]): Set<string> {
  const result = spawnSync('git', ['check-ignore', '-z', '--verbose', '--no-index', '--stdin'], {
    cwd: repoRoot,
    input: `${samplePaths.join('\0')}\0`,
    encoding: 'utf8'
  });
  expect([0, 1], result.error?.message ?? result.stderr).toContain(result.status);
  const ignored = new Set<string>();
  // With -z --verbose Git returns source, line, pattern and path, including negated matches.
  const fields = result.stdout.split('\0');
  for (let index = 0; index + 3 < fields.length; index += 4) {
    const [source, , pattern, file] = fields.slice(index, index + 4);
    if (source === '.gitignore' && !pattern.startsWith('!')) ignored.add(file);
  }
  return ignored;
}

describe('repository git hygiene and secret-artifact boundaries', () => {
  it('tracks no secrets, keystores, databases, packages, or generated outputs', () => {
    const trackedFiles = listTrackedFiles(rootDir);

    expect(trackedFiles.length).toBeGreaterThan(0);
    expect(findForbiddenTrackedFiles(trackedFiles)).toEqual([]);
  });

  it('has no tracked files contradicted by .gitignore rules', () => {
    expect(listContradictedTrackedFiles(rootDir)).toEqual([]);
  });

  it('ignores keystores, local env secrets, APKs, SQLite databases, and recordings in .gitignore', () => {
    const ignored = listIgnoredPaths(rootDir, REQUIRED_IGNORED_SAMPLE_PATHS);

    for (const samplePath of REQUIRED_IGNORED_SAMPLE_PATHS) {
      expect(ignored.has(samplePath), `${samplePath} must be ignored by .gitignore`).toBe(true);
    }
  });

  it('catches tracked Chinese database files under default git core.quotepath while keeping .gitignore isolation intact', () => {
    const fixtureRoot = temporaryDirectory('wz-repo-hygiene-cjk-');
    mkdirSync(path.join(fixtureRoot, 'src'), { recursive: true });
    writeFileSync(path.join(fixtureRoot, '.gitignore'), '*.sqlite\n本地日志.log\n');
    writeFileSync(path.join(fixtureRoot, 'src', '正常模块.ts'), 'export const ok = true;\n');
    writeFileSync(path.join(fixtureRoot, '阅读记录.db'), 'sqlite-placeholder');
    writeFileSync(path.join(fixtureRoot, '本地缓存.sqlite'), 'ignored-sqlite');
    writeFileSync(path.join(fixtureRoot, '本地日志.log'), 'ignored-log');

    execFileSync('git', ['init'], { cwd: fixtureRoot, stdio: 'ignore' });
    // Keep Git's default path octal-quoting enabled so global core.quotepath=false cannot mask regressions.
    execFileSync('git', ['config', 'core.quotepath', 'true'], { cwd: fixtureRoot, stdio: 'ignore' });
    execFileSync('git', ['add', '-f', '--', '.gitignore', 'src/正常模块.ts', '阅读记录.db'], {
      cwd: fixtureRoot,
      stdio: 'ignore'
    });

    writeFileSync(path.join(fixtureRoot, '.git/info/exclude'), '阅读记录.db\n');
    const personal = path.join(fixtureRoot, 'personal.ignore');
    writeFileSync(personal, '*.ts\n*.jks\n');
    execFileSync('git', ['config', 'core.excludesFile', personal], { cwd: fixtureRoot });
    const trackedFiles = listTrackedFiles(fixtureRoot);
    expectIncludes(trackedFiles, '阅读记录.db', 'src/正常模块.ts');
    expectExcludes(trackedFiles, '本地缓存.sqlite', '本地日志.log');
    expect(findForbiddenTrackedFiles(trackedFiles)).toEqual(['阅读记录.db (sqlite-database)']);
    expect(listContradictedTrackedFiles(fixtureRoot)).toEqual([]);
    expect(listIgnoredPaths(fixtureRoot, ['本地缓存.sqlite', '本地日志.log', '阅读记录.db', 'signing.jks'])).toEqual(
      new Set(['本地缓存.sqlite', '本地日志.log'])
    );

    execFileSync('git', ['add', '-f', '--', '本地日志.log'], { cwd: fixtureRoot, stdio: 'ignore' });
    expect(listContradictedTrackedFiles(fixtureRoot)).toEqual(['本地日志.log']);
  });

  it('detects synthetic forbidden tracked files', () => {
    expect(
      findForbiddenTrackedFiles([
        'src/app/AppComposition.tsx',
        '.env',
        'signing/release.keystore',
        '.env.release.local',
        'out/app.apk',
        'tmp/reader.sqlite-wal',
        'android/build.gradle'
      ])
    ).toEqual([
      'signing/release.keystore (keystore)',
      '.env.release.local (local-env-secret)',
      'out/app.apk (android-package-artifact)',
      'tmp/reader.sqlite-wal (sqlite-database)',
      'android/build.gradle (generated-or-output-directory)'
    ]);
  });
});
