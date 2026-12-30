import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { temporaryDirectory } from './temporaryDirectory';

const rootDir = path.resolve(__dirname, '../..');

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

function collectJourneysAndDevScripts(directory: string): string[] {
  const patterns = [':(icase)*.ad', ...['js', 'mjs', 'cjs'].map((suffix) => ':(glob,icase)dev/**/*.' + suffix)];
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...patterns], {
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
      ...collectJourneysAndDevScripts(directory)
    ])
  ].sort();
}

describe('device safety guards for scripts and replay journeys', () => {
  it('keeps project scripts and replay journeys free of destructive uninstall/clear commands', () => {
    const targets = collectDeviceSafetyTargets(rootDir);
    const relativeTargets = targets.map((filePath) => path.relative(rootDir, filePath).replaceAll('\\', '/'));

    expect(relativeTargets.some((relativeFile) => relativeFile.startsWith('scripts/'))).toBe(true);
    for (const directory of ['dev/', 'tests/']) {
      expect(relativeTargets.some((file) => file.startsWith(directory) && file.toLowerCase().endsWith('.ad'))).toBe(
        true
      );
    }

    const violations = targets.flatMap((filePath) => {
      const relativeFile = path.relative(rootDir, filePath).replaceAll('\\', '/');
      return findDestructiveDeviceCommandViolations(relativeFile, readFileSync(filePath, 'utf8'));
    });

    expect(violations).toEqual([]);
  });

  it('rejects synthetic reinstall, uninstall, pm clear, and unguarded connectedDebugAndroidTest commands', () => {
    for (const [file, source, reason] of [
      ['scripts/bad.mjs', 'run("agent-device reinstall com.wz.reader")', 'agent-device-reinstall'],
      ['scripts/bad.mjs', 'run("agent-device uninstall com.wz.reader")', 'agent-device-uninstall'],
      ['scripts/bad.mjs', "runAgentDevice(['uninstall', appId])", 'agent-device-uninstall'],
      ['scripts/bad.mjs', "device('uninstall', appId)", 'agent-device-uninstall'],
      ['scripts/bad.mjs', "adb('uninstall', 'com.wz.reader')", 'adb-uninstall'],
      ['tests/device/bad.ad', 'shell pm clear com.wz.reader', 'pm-clear'],
      ['dev/bad.ad', 'shell pm uninstall com.wz.reader', 'pm-uninstall'],
      ['dev/visual-gallery/bad.ad', 'reinstall com.wz.reader app.apk', 'agent-device-reinstall'],
      ['dev/composer-proof/bad.ad', 'uninstall com.wz.reader', 'agent-device-uninstall'],
      ['dev/review-remediation-proof/bad.ad', 'shell pm clear com.wz.reader', 'pm-clear']
    ]) {
      expect(findDestructiveDeviceCommandViolations(file, source), source).toEqual([
        `${file}: forbidden destructive device command (${reason})`
      ]);
    }
    for (const file of ['dev/visual-gallery/bad.ad', 'scripts/bad.mjs']) {
      expect(findDestructiveDeviceCommandViolations(file, 'gradlew :app:connectedDebugAndroidTest')).toEqual([
        `${file}: unguarded connectedDebugAndroidTest can uninstall packages`
      ]);
    }
    expect(
      findDestructiveDeviceCommandViolations(
        'scripts/run-forum-selection-native-tests.mjs',
        'connectedDebugAndroidTest -Pandroid.experimental.testOptions.uninstallIncompatibleApks=false'
      )
    ).toEqual([]);
  });

  it('checks tracked and new journeys and dev scripts while excluding ignored local files', () => {
    const fixtureRoot = temporaryDirectory('wz-device-safety-');
    const write = (relativeFile: string, content: string) => {
      const target = path.join(fixtureRoot, relativeFile);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    };

    write('dev/composer-proof/safe.ad', 'open com.wz.reader\nclose\n');
    write('dev/certificate-trust-proof/check.mjs', "adb('shell', 'pm', 'clear', pkg)");
    write('dev/local-only/ignored.mjs', "adb('shell', 'pm', 'clear', pkg)");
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
      'dev/certificate-trust-proof/check.mjs',
      'dev/composer-proof/safe.ad',
      'dev/visual-gallery/dangerous.ad',
      'tests/device/new.AD'
    ]);

    const violations = targets.flatMap((filePath) => {
      const relativeFile = path.relative(fixtureRoot, filePath).replaceAll('\\', '/');
      return findDestructiveDeviceCommandViolations(relativeFile, readFileSync(filePath, 'utf8'));
    });

    expect(violations).toEqual([
      'dev/certificate-trust-proof/check.mjs: forbidden destructive device command (pm-clear)',
      'dev/visual-gallery/dangerous.ad: forbidden destructive device command (pm-clear)',
      'dev/visual-gallery/dangerous.ad: forbidden destructive device command (agent-device-reinstall)',
      'tests/device/new.AD: forbidden destructive device command (agent-device-uninstall)'
    ]);
  });
});
