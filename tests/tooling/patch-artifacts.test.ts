import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listDependencyPatches } from '../../scripts/release-environment.mjs';

const rootDir = path.resolve(__dirname, '../..');
const patches = listDependencyPatches(rootDir);

describe('installed dependency patches', () => {
  it.each(patches)('%s matches the installed dependency and excludes native tests', (patch) => {
    const stats = execFileSync('git', ['apply', '--reverse', '--check', '--numstat', '-z', '--', patch], {
      cwd: rootDir,
      encoding: 'utf8'
    });
    expect(stats).not.toBe('');
    expect(stats).not.toMatch(/\/src\/(?:test|androidTest)\//);
  });
});
