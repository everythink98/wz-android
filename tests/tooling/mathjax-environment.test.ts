import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

// MathJax captures the host on first import. Start a fresh runtime for each navigator.
it.each([
  { navigator: {}, os: 'unknown' },
  { navigator: { appVersion: 'app' }, os: 'unknown' },
  { navigator: { userAgent: 'Android' }, os: 'Unix' }
])('initializes MathJax with the native navigator $navigator', ({ navigator, os }) => {
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    globalThis.window = { navigator: ${JSON.stringify(navigator)} };
    const { context } = await import('@mathjax/src/mjs/util/context.js');
    console.log(context.os);
  `
    ],
    { encoding: 'utf8', windowsHide: true }
  );
  expect(output.trim()).toBe(os);
});
