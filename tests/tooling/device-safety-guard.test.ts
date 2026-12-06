import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

const ALLOWED_CONNECTED_ANDROID_TEST_FILES = new Map([
  ['scripts/run-forum-selection-native-tests.mjs', '-Pandroid.experimental.testOptions.uninstallIncompatibleApks=false']
]);

const FORBIDDEN_DEVICE_COMMANDS: readonly { code: string; pattern: RegExp }[] = [
  {
    code: 'agent-device-reinstall',
    pattern: /\bagent-device\b[^\r\n;|&]*\breinstall\b|['"]reinstall['"]\s*(?:,|\])/u
  },
  {
    code: 'agent-device-uninstall',
    pattern: /\bagent-device\b[^\r\n;|&]*\buninstall\b|\b(?:runAgentDevice|device)\s*\(\s*\[?\s*['"]uninstall['"]/u
  },
  {
    code: 'adb-uninstall',
    pattern: /\badb\b[^\r\n;|&]*\buninstall\b|\badb\s*\([^)]*['"]uninstall['"]/u
  },
  {
    code: 'pm-clear',
    pattern: /\bpm\s+clear\b|['"]pm['"]\s*,\s*['"]clear['"]/u
  },
  {
    code: 'pm-uninstall',
    pattern: /\bpm\s+uninstall\b|['"]pm['"]\s*,\s*['"]uninstall['"]/u
  }
];

function findDestructiveDeviceCommandViolations(relativeFile: string, source: string): string[] {
  const normalized = relativeFile.replaceAll('\\', '/');
  const violations: string[] = [];
  const matchedCodes = new Set<string>();
  for (const { code, pattern } of FORBIDDEN_DEVICE_COMMANDS) {
    if (pattern.test(source)) {
      matchedCodes.add(code);
      violations.push(`${normalized}: forbidden destructive device command (${code})`);
    }
  }
  if (normalized.toLowerCase().endsWith('.ad')) {
    if (!matchedCodes.has('agent-device-reinstall') && /^\s*reinstall\b/mu.test(source)) {
      violations.push(`${normalized}: forbidden destructive device command (agent-device-reinstall)`);
    }
    if (!matchedCodes.has('agent-device-uninstall') && /^\s*uninstall\b/mu.test(source)) {
      violations.push(`${normalized}: forbidden destructive device command (agent-device-uninstall)`);
    }
  }
  if (/\bconnectedDebugAndroidTest\b/u.test(source)) {
    const requiredGuard = ALLOWED_CONNECTED_ANDROID_TEST_FILES.get(normalized);
    if (!requiredGuard || !source.includes(requiredGuard)) {
      violations.push(`${normalized}: unguarded connectedDebugAndroidTest can uninstall packages`);
    }
  }
  return violations;
}

function collectFiles(directory: string, pattern: RegExp): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectFiles(entryPath, pattern);
    return pattern.test(entry.name) ? [entryPath] : [];
  });
}

function collectReplayFiles(directory: string): string[] {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ':(icase)*.ad'], {
    cwd: directory,
    encoding: 'utf8'
  })
    .split('\0')
    .filter(Boolean)
    .map((relativeFile) => path.join(directory, relativeFile))
    .filter((filePath) => existsSync(filePath));
}

function collectDeviceSafetyTargets(directory: string): string[] {
  return [
    ...new Set([
      ...collectFiles(path.join(directory, 'scripts'), /\.(?:js|mjs|cjs)$/u),
      ...collectReplayFiles(directory)
    ])
  ].sort();
}

describe('device safety guards for scripts and replay journeys', () => {
  it('keeps project scripts and replay journeys free of destructive uninstall/clear commands', () => {
    const targets = collectDeviceSafetyTargets(rootDir);
    const relativeTargets = targets.map((filePath) => path.relative(rootDir, filePath).replaceAll('\\', '/'));

    expect(targets.length).toBeGreaterThan(0);
    expect(relativeTargets.some((relativeFile) => relativeFile.startsWith('scripts/'))).toBe(true);
    expect(
      relativeTargets.some(
        (relativeFile) => relativeFile.startsWith('dev/') && relativeFile.toLowerCase().endsWith('.ad')
      )
    ).toBe(true);
    expect(
      relativeTargets.some(
        (relativeFile) => relativeFile.startsWith('tests/') && relativeFile.toLowerCase().endsWith('.ad')
      )
    ).toBe(true);

    const violations = targets.flatMap((filePath) => {
      const relativeFile = path.relative(rootDir, filePath).replaceAll('\\', '/');
      return findDestructiveDeviceCommandViolations(relativeFile, readFileSync(filePath, 'utf8'));
    });

    expect(violations).toEqual([]);
  });

  it('rejects synthetic reinstall, uninstall, pm clear, and unguarded connectedDebugAndroidTest commands', () => {
    expect(
      findDestructiveDeviceCommandViolations('scripts/bad.mjs', 'run("agent-device reinstall com.wz.reader")')
    ).toEqual(['scripts/bad.mjs: forbidden destructive device command (agent-device-reinstall)']);
    expect(
      findDestructiveDeviceCommandViolations('scripts/bad.mjs', 'run("agent-device uninstall com.wz.reader")')
    ).toEqual(['scripts/bad.mjs: forbidden destructive device command (agent-device-uninstall)']);
    expect(findDestructiveDeviceCommandViolations('scripts/bad.mjs', "runAgentDevice(['uninstall', appId])")).toEqual([
      'scripts/bad.mjs: forbidden destructive device command (agent-device-uninstall)'
    ]);
    expect(findDestructiveDeviceCommandViolations('scripts/bad.mjs', "device('uninstall', appId)")).toEqual([
      'scripts/bad.mjs: forbidden destructive device command (agent-device-uninstall)'
    ]);
    expect(findDestructiveDeviceCommandViolations('scripts/bad.mjs', "adb('uninstall', 'com.wz.reader')")).toEqual([
      'scripts/bad.mjs: forbidden destructive device command (adb-uninstall)'
    ]);
    expect(findDestructiveDeviceCommandViolations('tests/device/bad.ad', 'shell pm clear com.wz.reader')).toEqual([
      'tests/device/bad.ad: forbidden destructive device command (pm-clear)'
    ]);
    expect(findDestructiveDeviceCommandViolations('dev/bad.ad', 'shell pm uninstall com.wz.reader')).toEqual([
      'dev/bad.ad: forbidden destructive device command (pm-uninstall)'
    ]);
    expect(
      findDestructiveDeviceCommandViolations('dev/visual-gallery/bad.ad', 'reinstall com.wz.reader app.apk')
    ).toEqual(['dev/visual-gallery/bad.ad: forbidden destructive device command (agent-device-reinstall)']);
    expect(findDestructiveDeviceCommandViolations('dev/composer-proof/bad.ad', 'uninstall com.wz.reader')).toEqual([
      'dev/composer-proof/bad.ad: forbidden destructive device command (agent-device-uninstall)'
    ]);
    expect(
      findDestructiveDeviceCommandViolations('dev/review-remediation-proof/bad.ad', 'shell pm clear com.wz.reader')
    ).toEqual(['dev/review-remediation-proof/bad.ad: forbidden destructive device command (pm-clear)']);
    expect(
      findDestructiveDeviceCommandViolations('dev/visual-gallery/bad.ad', 'gradlew :app:connectedDebugAndroidTest')
    ).toEqual(['dev/visual-gallery/bad.ad: unguarded connectedDebugAndroidTest can uninstall packages']);
    expect(findDestructiveDeviceCommandViolations('scripts/bad.mjs', 'gradlew :app:connectedDebugAndroidTest')).toEqual(
      ['scripts/bad.mjs: unguarded connectedDebugAndroidTest can uninstall packages']
    );
    expect(
      findDestructiveDeviceCommandViolations(
        'scripts/run-forum-selection-native-tests.mjs',
        'connectedDebugAndroidTest -Pandroid.experimental.testOptions.uninstallIncompatibleApks=false'
      )
    ).toEqual([]);
  });

  it('checks tracked and new replay scripts across directories while excluding ignored local files', () => {
    const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'wz-device-safety-'));
    temporaryDirectories.push(fixtureRoot);
    const write = (relativeFile: string, content: string) => {
      const target = path.join(fixtureRoot, relativeFile);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    };

    write('dev/composer-proof/safe.ad', 'open com.wz.reader\nclose\n');
    write('tests/device/new.AD', 'uninstall com.wz.reader\n');
    write('.gitignore', 'local-only/\n');
    write('local-only/ignored.ad', 'uninstall com.wz.reader\n');
    write(
      'dev/visual-gallery/dangerous.ad',
      'open com.wz.reader\nreinstall com.wz.reader app.apk\nshell pm clear com.wz.reader\n'
    );
    execFileSync('git', ['init'], { cwd: fixtureRoot, stdio: 'ignore' });
    execFileSync('git', ['add', '--', 'dev/composer-proof/safe.ad', 'dev/visual-gallery/dangerous.ad'], {
      cwd: fixtureRoot,
      stdio: 'ignore'
    });

    const targets = collectDeviceSafetyTargets(fixtureRoot);
    const relativeTargets = targets.map((filePath) => path.relative(fixtureRoot, filePath).replaceAll('\\', '/'));
    expect(relativeTargets).toEqual([
      'dev/composer-proof/safe.ad',
      'dev/visual-gallery/dangerous.ad',
      'tests/device/new.AD'
    ]);

    const violations = targets.flatMap((filePath) => {
      const relativeFile = path.relative(fixtureRoot, filePath).replaceAll('\\', '/');
      return findDestructiveDeviceCommandViolations(relativeFile, readFileSync(filePath, 'utf8'));
    });

    expect(violations).toEqual([
      'dev/visual-gallery/dangerous.ad: forbidden destructive device command (pm-clear)',
      'dev/visual-gallery/dangerous.ad: forbidden destructive device command (agent-device-reinstall)',
      'tests/device/new.AD: forbidden destructive device command (agent-device-uninstall)'
    ]);
  });
});
