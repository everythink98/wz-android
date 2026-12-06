import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const rootDir = path.resolve(__dirname, '../..');
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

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
  return execFileSync('git', ['ls-files', '-z', '-i', '-c', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'utf8'
  })
    .split('\0')
    .filter(Boolean);
}

function listIgnoredPaths(repoRoot: string, samplePaths: readonly string[]): Set<string> {
  if (samplePaths.length === 0) return new Set();
  try {
    return new Set(
      execFileSync('git', ['check-ignore', '-z', '--no-index', '--stdin'], {
        cwd: repoRoot,
        input: `${samplePaths.join('\0')}\0`,
        encoding: 'utf8'
      })
        .split('\0')
        .filter(Boolean)
    );
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 1) {
      return new Set();
    }
    throw error;
  }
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
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'wz-repo-hygiene-cjk-'));
    temporaryDirectories.push(fixtureRoot);
    mkdirSync(path.join(fixtureRoot, 'src'), { recursive: true });
    writeFileSync(path.join(fixtureRoot, '.gitignore'), '*.sqlite\n本地日志.log\n');
    writeFileSync(path.join(fixtureRoot, 'src', '正常模块.ts'), 'export const ok = true;\n');
    writeFileSync(path.join(fixtureRoot, '阅读记录.db'), 'sqlite-placeholder');
    writeFileSync(path.join(fixtureRoot, '本地缓存.sqlite'), 'ignored-sqlite');
    writeFileSync(path.join(fixtureRoot, '本地日志.log'), 'ignored-log');

    execFileSync('git', ['init'], { cwd: fixtureRoot, stdio: 'ignore' });
    // Keep Git's default path octal-quoting enabled so global core.quotepath=false cannot mask regressions.
    execFileSync('git', ['config', 'core.quotepath', 'true'], { cwd: fixtureRoot, stdio: 'ignore' });
    execFileSync('git', ['add', '--', '.gitignore', 'src/正常模块.ts', '阅读记录.db'], {
      cwd: fixtureRoot,
      stdio: 'ignore'
    });

    const trackedFiles = listTrackedFiles(fixtureRoot);
    expect(trackedFiles).toContain('阅读记录.db');
    expect(trackedFiles).toContain('src/正常模块.ts');
    expect(trackedFiles).not.toContain('本地缓存.sqlite');
    expect(trackedFiles).not.toContain('本地日志.log');
    expect(findForbiddenTrackedFiles(trackedFiles)).toEqual(['阅读记录.db (sqlite-database)']);
    expect(listContradictedTrackedFiles(fixtureRoot)).toEqual([]);
    expect(listIgnoredPaths(fixtureRoot, ['本地缓存.sqlite', '本地日志.log', '阅读记录.db'])).toEqual(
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
