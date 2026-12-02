import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

// The output and some parents may not exist yet. Resolve links in the existing prefix.
function physicalPath(requested) {
  let current = path.resolve(requested);
  const tail = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`Cannot resolve output path: ${requested}`);
    tail.push(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync(current), ...tail.reverse());
}

export function resolveNewScratchOutput(scratch, requested, message = 'Use a new output under .codex-tmp') {
  const output = physicalPath(requested);
  const relative = path.relative(physicalPath(scratch), output);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative) ||
    existsSync(output)
  ) {
    throw new Error(message);
  }
  return output;
}
