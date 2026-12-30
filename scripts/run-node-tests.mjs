import { globSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const patterns = process.argv.slice(2);
if (!patterns.length) throw new Error('Provide a Node test file or glob');
const files = new Set();
for (const pattern of patterns) {
  const matches = globSync(pattern);
  if (!matches.length) throw new Error(`No Node test files matched ${pattern}`);
  for (const file of matches) files.add(path.resolve(file));
}

const missing = new Set(files);
const results = run({ files: [...files].sort(), concurrency: availableParallelism() >= 8 ? 2 : 1 });
results.on('test:summary', ({ entryFile, file, counts, success }) => {
  if (!success) process.exitCode = 1;
  // Node reports an empty file as a passing test in the aggregate but emits no case summary for it.
  const source = entryFile ?? file;
  if (counts.skipped || counts.todo) {
    if (source) console.error(`Skipped or unfinished Node tests in ${path.relative(process.cwd(), source)}`);
    process.exitCode = 1;
  }
  if (source && counts.passed + counts.failed > 0) missing.delete(path.resolve(source));
});
for await (const chunk of results.compose(spec)) process.stdout.write(chunk);
for (const file of missing) {
  console.error(`No Node test cases ran in ${path.relative(process.cwd(), file)}`);
  process.exitCode = 1;
}
