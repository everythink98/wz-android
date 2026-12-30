import { execFileSync } from 'node:child_process';
import { globSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

export function offlineStressSteps() {
  const performance = globSync('tests/integration/performance/**/*.test.{ts,tsx}', { cwd: root })
    .map((file) => file.replaceAll('\\', '/'))
    .sort();
  if (!performance.length) throw new Error('test:stress:offline NO_TESTS: tests/integration/performance');
  return [
    {
      script: 'test',
      env: { WZ_OFFLINE_STRESS: '1' },
      args: ['--maxWorkers=1', '--no-file-parallelism', '--silent=false', '--disableConsoleIntercept'],
      files: performance
    },
    { script: 'test', args: [], files: ['src/sources/discourseReadingRuntime.test.ts'] },
    {
      script: 'test:ui',
      args: ['--runTestsByPath'],
      files: [
        'tests/ui/account/account-performance-stress.test.tsx',
        'tests/ui/account/session-controller-browser-flow.test.tsx',
        'tests/ui/search/search-performance-stress.test.tsx',
        'tests/ui/topic/composer-performance-stress.test.tsx',
        'tests/ui/topic/media-pressure.test.tsx',
        'tests/ui/app/app-navigator.test.tsx',
        'tests/ui/app/content-source-query-cleanup.test.tsx',
        'tests/ui/topic-composer/topic-composer-performance-stress.test.tsx',
        'tests/ui/topic-composer/topic-draft-controller.test.tsx',
        'tests/ui/notifications/notifications-performance-stress.test.tsx',
        'tests/ui/more/app-update-runtime.test.tsx'
      ]
    }
  ];
}

if (import.meta.main) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Use npm run test:stress:offline');
  for (const { script, args, files, env } of offlineStressSteps()) {
    execFileSync(process.execPath, [npm, 'run', script, '--', ...args, ...files], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, ...env }
    });
  }
}
