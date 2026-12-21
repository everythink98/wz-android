import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

// Both entry points capture the host on first import. Start a fresh runtime for each navigator.
it.each([
  { navigator: {}, os: 'unknown' },
  { navigator: { appVersion: 'app' }, os: 'unknown' },
  { navigator: { userAgent: 'Android' }, os: 'Unix' }
])('initializes both MathJax entry points with the native navigator $navigator', ({ navigator, os }) => {
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import { createRequire } from 'node:module';
    globalThis.window = { navigator: ${JSON.stringify(navigator)} };
    const cjs = createRequire(import.meta.url)('@mathjax/src/js/util/context.js');
    const esm = await import('@mathjax/src/js/util/context.js');
    console.log(JSON.stringify([cjs.context.os, esm.context.os]));
  `
    ],
    { encoding: 'utf8', windowsHide: true }
  );
  expect(JSON.parse(output)).toEqual([os, os]);
});
