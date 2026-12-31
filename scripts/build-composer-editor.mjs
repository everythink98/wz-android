import { build } from 'esbuild';
import less from 'less';
import { gzipSync } from 'node:zlib';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STAMP_VERSION = 3;
const scriptPath = fileURLToPath(import.meta.url);
const defaultRoot = path.resolve(path.dirname(scriptPath), '..');
const editorEntry = 'ui/composer/editorRuntime.tsx';
const editorOutput = 'ui/composer/generated/editorDocument.js';
const webOutput = 'platform/web/styles.generated.json';
const integrityOutput = 'platform/web/nodeSeekIntegrity.generated.json';

// Generated assets are leaves in the Android bundle, but callers depend on their source inputs.
export function generatedSourceGraph(srcDir) {
  const graph = new Map();
  if (existsSync(path.join(srcDir, editorEntry))) graph.set(editorOutput, new Set([editorEntry]));
  const web = path.posix.dirname(webOutput);
  if (existsSync(path.join(srcDir, web))) {
    const styles = readdirSync(path.join(srcDir, web)).filter((file) => file.endsWith('.less'));
    graph.set(webOutput, new Set(styles.map((file) => web + '/' + file)));
    if (existsSync(path.join(srcDir, integrityOutput))) graph.set(integrityOutput, new Set());
  }
  return graph;
}

function compileStyle(filename) {
  return less.render(readFileSync(filename, 'utf8'), { filename });
}

function writeWebAsset(name, value) {
  const output = path.join(defaultRoot, 'src', name);
  const json = JSON.stringify(value);
  if (!existsSync(output) || readFileSync(output, 'utf8') !== json) writeFileSync(output, json);
}

async function buildWebViewAssets() {
  const dir = path.join(defaultRoot, 'src', path.dirname(webOutput));
  const styles = {};
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.less') || name.startsWith('_')) continue;
    const { css } = await compileStyle(path.join(dir, name));
    styles[path.basename(name, '.less')] = css.trim();
  }
  writeWebAsset(webOutput, styles);
  // Bundle the pinned browser distribution with its license. Login shells cannot load remote scripts.
  const fp = import.meta.resolve('@fingerprintjs/fingerprintjs/dist/fp.min.js');
  writeWebAsset(integrityOutput, { source: readFileSync(new URL(fp), 'utf8') });
}

function pathSignature(filePath) {
  try {
    const stats = statSync(filePath);
    if (stats.isDirectory()) return 'dir:' + stats.mtimeMs;
    return stats.isFile() ? [stats.mtimeMs, stats.ctimeMs, stats.size].join(':') : null;
  } catch {
    return null;
  }
}

function buildInputPaths(root, inputs) {
  const paths = new Set(inputs);
  // esbuild only reports the files it chose. A new sibling can shadow an
  // existing import (e.g. text.ts before text/index.ts) without touching it.
  const directories = new Set();
  for (const input of paths) {
    let dir = path.posix.dirname(input);
    while (!directories.has(dir)) {
      directories.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  for (const dir of directories) {
    paths.add(dir);
    for (const name of ['package.json', 'tsconfig.json', 'jsconfig.json']) {
      const config = path.posix.join(dir, name);
      if (existsSync(path.resolve(root, config))) paths.add(config);
    }
  }
  paths.add(path.relative(root, scriptPath).replaceAll('\\', '/'));
  return paths;
}

function isFreshStamp(root, outputPath, stampPath) {
  let stamp;
  try {
    stamp = JSON.parse(readFileSync(stampPath, 'utf8'));
  } catch {
    return null;
  }
  if (
    !stamp ||
    stamp.version !== STAMP_VERSION ||
    typeof stamp.compressedBytes !== 'number' ||
    !stamp.output ||
    !stamp.inputs ||
    typeof stamp.inputs !== 'object'
  ) {
    return null;
  }
  if (pathSignature(outputPath) !== stamp.output) return null;
  const entries = Object.entries(stamp.inputs);
  if (entries.length === 0) return null;
  for (const [relativePath, expected] of entries) {
    if (!expected || pathSignature(path.resolve(root, relativePath)) !== expected) return null;
  }
  return stamp.compressedBytes;
}

export async function buildComposerEditor({
  root = defaultRoot,
  force = false,
  stampPath = path.join(root, 'node_modules', '.cache', 'wz-android', 'composer-editor.stamp.json')
} = {}) {
  const outputPath = path.join(root, 'src', editorOutput);
  const outputDirectory = path.dirname(outputPath);

  if (!force) {
    const cachedBytes = isFreshStamp(root, outputPath, stampPath);
    if (cachedBytes !== null) {
      return { compressedBytes: cachedBytes, rebuilt: false };
    }
  }

  const imports = new Set();
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['src/' + editorEntry],
    outfile: 'editor.js',
    bundle: true,
    minify: true,
    metafile: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: ['chrome110'],
    plugins: [
      {
        name: 'less',
        setup(bundler) {
          bundler.onLoad({ filter: /\.less$/ }, async ({ path: filename }) => {
            const result = await compileStyle(filename);
            for (const file of result.imports) imports.add(path.relative(root, file).replaceAll('\\', '/'));
            return { contents: result.css, loader: 'css' };
          });
        }
      }
    ],
    jsx: 'automatic',
    alias: { '@': path.join(root, 'src') },
    define: { 'process.env.NODE_ENV': '"production"' },
    legalComments: 'none'
  });

  const javascript = result.outputFiles.find((file) => file.path.endsWith('editor.js'))?.text;
  const stylesheet = result.outputFiles.find((file) => file.path.endsWith('editor.css'))?.text;
  if (!javascript || !stylesheet) throw new Error('Composer editor bundle output is incomplete');

  const nonce = 'wz-composer-runtime';
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src https: data: blob:; connect-src 'none'; media-src 'none'; font-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<style nonce="${nonce}">${stylesheet.replaceAll('</style', '<\\/style')}</style>
</head>
<body><div id="root"></div><script nonce="${nonce}">${javascript.replaceAll('</script', '<\\/script')}</script></body>
</html>`;
  const compressedBytes = gzipSync(html).byteLength;
  if (compressedBytes > 1.5 * 1024 * 1024) {
    throw new Error(`Composer editor bundle exceeds 1.5MiB compressed: ${compressedBytes} bytes`);
  }
  mkdirSync(outputDirectory, { recursive: true });
  writeFileSync(outputPath, `module.exports = ${JSON.stringify({ html, compressedBytes })};\n`, 'utf8');

  mkdirSync(path.dirname(stampPath), { recursive: true });
  const inputs = {};
  const inputPaths = buildInputPaths(root, [...Object.keys(result.metafile.inputs), ...imports]);
  let allInputsSigned = inputPaths.size > 0;
  for (const relativePath of inputPaths) {
    const signature = pathSignature(path.resolve(root, relativePath));
    if (!signature) {
      allInputsSigned = false;
      break;
    }
    inputs[relativePath] = signature;
  }
  const outputSignature = pathSignature(outputPath);
  if (allInputsSigned && outputSignature) {
    writeFileSync(
      stampPath,
      `${JSON.stringify({ version: STAMP_VERSION, compressedBytes, output: outputSignature, inputs })}\n`,
      'utf8'
    );
  }

  return { compressedBytes, rebuilt: true };
}

if (import.meta.main) {
  await buildWebViewAssets();
  const force = process.argv.includes('--force');
  const { compressedBytes, rebuilt } = await buildComposerEditor({ force });
  console.log(`Composer editor: ${compressedBytes} compressed bytes${rebuilt ? '' : ' (cached)'}`);
}
