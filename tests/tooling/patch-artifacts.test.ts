import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listDependencyPatches } from '../../scripts/release-environment.mjs';

const rootDir = path.resolve(__dirname, '../..');
const patches = listDependencyPatches(rootDir);

describe('installed dependency patches', () => {
  it.each(patches)('%s matches the installed dependency', (patch) => {
    expect(() =>
      execFileSync('git', ['apply', '--reverse', '--check', '--unsafe-paths', '--', patch], {
        cwd: rootDir,
        stdio: 'pipe'
      })
    ).not.toThrow();
  });
});
