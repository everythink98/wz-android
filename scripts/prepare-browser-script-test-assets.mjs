import { build } from 'esbuild';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runInNewContext } from 'node:vm';
import { resolveNewScratchOutput } from './scratch-output.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = 'src/sources/nodeseek/browserDocument.ts';
const { values } = parseArgs({ options: { output: { type: 'string' } } });
if (!values.output) throw new Error('Use --output <new directory under .codex-tmp>');
const output = resolveNewScratchOutput(path.join(root, '.codex-tmp'), path.resolve(root, values.output));
execFileSync('git', ['check-ignore', '--quiet', '--', path.relative(root, output)], {
  env: unsignedReleaseChildEnv(process.env, {}),
  cwd: root,
  stdio: 'pipe',
  windowsHide: true
});

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const digests = new Map();
const bundle = await build({
  absWorkingDir: root,
  plugins: [
    {
      name: 'browser-script-inputs',
      setup(builder) {
        builder.onLoad({ filter: /.*/, namespace: 'file' }, ({ path: file }) => {
          // Hash the very bytes passed to esbuild, even if a watch process replaces the file later.
          const contents = readFileSync(file);
          digests.set(path.resolve(file), sha256(contents));
          return { contents, loader: 'default', resolveDir: path.dirname(file) };
        });
      }
    }
  ],
  stdin: {
    contents: "export { NODESEEK_BROWSER_FETCH_SCRIPT } from './" + entry + "';",
    resolveDir: root,
    sourcefile: 'browser-script-test-export.mjs'
  },
  bundle: true,
  treeShaking: true,
  minify: false,
  write: false,
  metafile: true,
  platform: 'node',
  format: 'cjs',
  alias: { '@': path.join(root, 'src') },
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'silent'
});
// Evaluate the real export, including its imported template interpolation.
const evaluated = { exports: {} };
runInNewContext(
  bundle.outputFiles[0].text,
  {
    module: evaluated,
    exports: evaluated.exports,
    require: createRequire(path.join(root, 'package.json')),
    process,
    Buffer,
    URL,
    URLSearchParams
  },
  { timeout: 5000, filename: 'browser-script-test-export.cjs' }
);
const script = evaluated.exports.NODESEEK_BROWSER_FETCH_SCRIPT;
if (
  typeof script !== 'string' ||
  !script.includes('__NODESEEK_BROWSER_FETCH_ID__') ||
  !script.includes('__NODESEEK_BROWSER_FETCH_OWNER__')
) {
  throw new Error('Production browser-script export is incomplete');
}
const inputs = Object.keys(bundle.metafile.inputs)
  .filter((file) => !file.endsWith('browser-script-test-export.mjs'))
  .sort()
  .map((file) => {
    const digest = digests.get(path.resolve(root, file));
    if (!digest) throw new Error('Missing browser-script input digest');
    return { file: file.replaceAll('\\', '/'), sha256: digest };
  });
const source = inputs.find((input) => input.file === entry);
if (!source) throw new Error('Production entry absent from bundle inputs');
const scriptSha256 = sha256(script);
const manifest =
  JSON.stringify(
    {
      schemaVersion: 1,
      mode: 'strong-challenge-v1',
      sourceEntry: entry,
      sourceSha256: source.sha256,
      scriptFile: 'nodeseek-browser-script/production-script.js',
      scriptSha256,
      inputs,
      deviceEvidence: 'NOT_VERIFIED'
    },
    null,
    2
  ) + '\n';
mkdirSync(path.dirname(output), { recursive: true });
mkdirSync(output);
const assetsDirectory = path.join(output, 'assets');
const assetDirectory = path.join(assetsDirectory, 'nodeseek-browser-script');
mkdirSync(assetDirectory, { recursive: true });
writeFileSync(path.join(assetDirectory, 'production-script.js'), script, 'utf8');
writeFileSync(path.join(assetDirectory, 'manifest.json'), manifest, 'utf8');
console.log(
  JSON.stringify({
    status: 'PREPARED_NOT_DEVICE_VERIFIED',
    assetsDirectory,
    scriptSha256,
    manifestSha256: sha256(manifest),
    inputCount: inputs.length
  })
);
