import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(__dirname, '../..');
let templateRepository = '';

function writeVersions(repository: string, version: string, versionCode: number) {
  writeFileSync(path.join(repository, 'package.json'), JSON.stringify({ version }));
  writeFileSync(
    path.join(repository, 'app.json'),
    JSON.stringify({
      expo: {
        version,
        android: { versionCode }
      }
    })
  );
}

async function git(cwd: string, args: string[]) {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout;
}

beforeAll(() => {
  templateRepository = mkdtempSync(path.join(tmpdir(), 'wz-version-check-template-'));
  mkdirSync(path.join(templateRepository, 'scripts'));
  copyFileSync(
    path.join(projectRoot, 'scripts', 'check-version.mjs'),
    path.join(templateRepository, 'scripts', 'check-version.mjs')
  );
  writeVersions(templateRepository, '1.0.0', 10);
  execFileSync('git', ['init', '--quiet'], { cwd: templateRepository });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: templateRepository });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: templateRepository });
  execFileSync('git', ['config', 'user.name', 'Version Check Test'], { cwd: templateRepository });
  execFileSync('git', ['add', '.'], { cwd: templateRepository });
  execFileSync('git', ['commit', '--quiet', '-m', 'baseline'], { cwd: templateRepository });
});

afterAll(() => {
  if (templateRepository) {
    rmSync(templateRepository, { recursive: true, force: true });
    templateRepository = '';
  }
});

async function withRepository(
  version: string,
  versionCode: number,
  run: (repository: string, trackTempDir: (directory: string) => void) => Promise<void>
) {
  const repository = mkdtempSync(path.join(tmpdir(), 'wz-version-check-'));
  const extras: string[] = [];
  try {
    await cp(templateRepository, repository, { recursive: true });
    if (version !== '1.0.0' || versionCode !== 10) {
      writeVersions(repository, version, versionCode);
      await git(repository, ['commit', '--quiet', '--amend', '--all', '-m', 'baseline']);
    }
    await run(repository, (directory) => extras.push(directory));
  } finally {
    rmSync(repository, { recursive: true, force: true });
    for (const extra of extras) rmSync(extra, { recursive: true, force: true });
  }
}

async function commitVersions(repository: string, version: string, versionCode: number) {
  writeVersions(repository, version, versionCode);
  await git(repository, ['commit', '--quiet', '--all', '-m', version]);
}

async function runVersionCheck(repository: string, ...args: string[]) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ['scripts/check-version.mjs', ...args], {
      cwd: repository,
      encoding: 'utf8'
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: string; stderr?: string };
    return {
      status: typeof failure.code === 'number' ? failure.code : 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? ''
    };
  }
}

describe.concurrent('Android release version gate', () => {
  it.each<[string, string, number, string]>([
    ['a different package version', '1.0.1', 10, 'package.json version 1.0.1 != app.json version 1.0.0'],
    ['a zero versionCode', '1.0.0', 0, 'versionCode 必须是正整数'],
    ['a fractional versionCode', '1.0.0', 1.5, 'versionCode 必须是正整数']
  ])('rejects %s through the CLI', async (_case, packageVersion, versionCode, message) => {
    await withRepository('1.0.0', versionCode, async (repository) => {
      writeFileSync(path.join(repository, 'package.json'), JSON.stringify({ version: packageVersion }));

      const result = await runVersionCheck(repository);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    });
  });

  it('rejects a version upgrade whose versionCode did not increase', async () => {
    await withRepository('1.0.0', 10, async (repository) => {
      await git(repository, ['tag', 'v1.0.0']);
      await commitVersions(repository, '1.0.1', 10);

      const result = await runVersionCheck(repository);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('版本升级但 versionCode 未递增');
    });
  });

  it('rejects a lower release version even when its Android code is higher', async () => {
    await withRepository('2.0.0', 20, async (repository) => {
      await git(repository, ['tag', 'v2.0.0']);
      await commitVersions(repository, '1.9.9', 21);
      const result = await runVersionCheck(repository, '--require-previous-release');
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('版本号必须高于 v2.0.0');
    });
  });

  it('checks new releases against a newer tag on a parallel branch and permits tagged rebuilds', async () => {
    await withRepository('1.0.0', 10, async (repository) => {
      await git(repository, ['tag', 'v1.0.0']);
      await commitVersions(repository, '1.0.1', 11);
      await git(repository, ['tag', '-a', 'v1.0.1', '-m', 'published']);
      await commitVersions(repository, '1.0.10', 20);
      await git(repository, ['tag', 'v1.0.10']);
      await git(repository, ['checkout', '--quiet', '-b', 'maintenance', 'v1.0.1']);

      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(0);
      await commitVersions(repository, '1.0.9', 21);
      expect((await runVersionCheck(repository, '--require-previous-release')).stderr).toContain(
        '版本号必须高于 v1.0.10'
      );
      await commitVersions(repository, '1.0.11', 20);
      expect((await runVersionCheck(repository, '--require-previous-release')).stderr).toContain(
        '版本升级但 versionCode 未递增'
      );
      await commitVersions(repository, '1.0.11', 21);
      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(0);
    });
  });

  it('accepts the largest Android integer versionCode and rejects overflow at the release gate', async () => {
    await withRepository('1.0.0', 10, async (repository) => {
      await git(repository, ['tag', 'v1.0.0']);
      await commitVersions(repository, '1.0.1', 2_147_483_647);
      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(0);
      writeVersions(repository, '1.0.1', 2_147_483_648);
      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(1);
    });
  });

  it('requires a fresh Android versionCode even if a maintenance release used it under a lower version name', async () => {
    await withRepository('1.0.0', 10, async (repository) => {
      await git(repository, ['tag', 'v1.0.0']);
      await commitVersions(repository, '2.0.0', 20);
      await git(repository, ['tag', 'v2.0.0']);
      await git(repository, ['checkout', '--quiet', '-b', 'maintenance', 'v1.0.0']);
      await commitVersions(repository, '1.0.1', 21);
      await git(repository, ['tag', 'v1.0.1']);
      await git(repository, ['checkout', '--quiet', '-b', 'next', 'v2.0.0']);

      await commitVersions(repository, '2.0.1', 21);
      expect((await runVersionCheck(repository, '--require-previous-release')).stderr).toContain('v1.0.1 为 21');
      await commitVersions(repository, '2.0.1', 22);
      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(0);
    });
  });

  it('compares numeric components and only rebuilds an existing version at its tagged commit', async () => {
    await withRepository('1.0.9', 19, async (repository) => {
      await git(repository, ['tag', 'v1.0.9']);
      await commitVersions(repository, '1.0.10', 20);
      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(0);
      await git(repository, ['tag', 'v1.0.10']);
      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(0);
      writeVersions(repository, '1.0.10', 21);
      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(1);
      writeVersions(repository, '1.0.10', 20);
      await git(repository, ['commit', '--quiet', '--allow-empty', '-m', 'new change']);
      expect((await runVersionCheck(repository)).status).toBe(0);
      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(1);
    });
  });

  it('rebuilds the first published tag from its own metadata', async () => {
    await withRepository('1.0.0', 10, async (repository) => {
      await git(repository, ['tag', '-a', 'v1.0.0', '-m', 'first release']);
      expect((await runVersionCheck(repository, '--require-previous-release')).status).toBe(0);
    });
  });

  it('warns and continues when a normal local checkout has no release tag', async () => {
    await withRepository('1.0.0', 10, async (repository) => {
      const result = await runVersionCheck(repository);

      expect(result.status).toBe(0);
      expect(result.stderr).toContain('未找到上一正式版本 tag');
    });
  });

  it('fails closed when a release checkout has no previous release tag', async () => {
    await withRepository('1.0.0', 10, async (repository) => {
      const result = await runVersionCheck(repository, '--require-previous-release');

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('无法校验上一正式版本');
    });
  });

  it('fails closed when the formal release checkout is shallow', async () => {
    await withRepository('0.9.0', 9, async (source, trackTempDir) => {
      await commitVersions(source, '1.0.0', 10);
      await git(source, ['tag', 'v1.0.0']);
      await commitVersions(source, '1.0.1', 11);
      const cloneRoot = mkdtempSync(path.join(tmpdir(), 'wz-version-shallow-'));
      trackTempDir(cloneRoot);
      const shallow = path.join(cloneRoot, 'repository');
      await git(cloneRoot, ['clone', '--quiet', '--depth', '2', pathToFileURL(source).href, shallow]);
      expect((await git(shallow, ['describe', '--tags', '--abbrev=0', '--match', 'v*'])).trim()).toBe('v1.0.0');

      const result = await runVersionCheck(shallow, '--require-previous-release');

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('浅克隆');
    });
  });
});
