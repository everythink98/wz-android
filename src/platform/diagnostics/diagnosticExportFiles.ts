import { Directory, File, Paths } from 'expo-file-system';
import { nativeSecureRandomHex } from '@/platform/android/secureRandom';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';

const writes = createKeyedSerialRunner<string>();
const retention = 24 * 60 * 60 * 1000;
const maxBytes = 128 * 1024 * 1024;
const directory = () => new Directory(Paths.document, 'diagnostic-exports');

export function discardDiagnosticExport(file: File) {
  try {
    file.delete();
  } catch {
    /* A later maintenance pass can reclaim this copy. */
  }
}

function inventory(folder: Directory, now: number) {
  let bytes = 0,
    count = 0;
  if (folder.exists)
    for (const file of folder.list()) {
      if (!(file instanceof File)) continue;
      const timestamp = /^diagnostic-(-?\d+)-[a-f0-9]+\.txt$/i.exec(file.name)?.[1];
      if (timestamp && now - Number(timestamp) >= retention) discardDiagnosticExport(file);
      if (file.exists) {
        count++;
        bytes += file.size;
      }
    }
  return { count, bytes };
}

export function pruneDiagnosticExports(now = Date.now()) {
  inventory(directory(), now);
}

export function createDiagnosticExport(content: string) {
  const folder = directory();
  return writes.run(folder.uri, async () => {
    const id = await nativeSecureRandomHex(16);
    const now = Date.now();
    const { count, bytes } = inventory(folder, now);
    if (count >= 32 || bytes + new TextEncoder().encode(content).byteLength > maxBytes)
      throw new Error('诊断日志保留空间已满，请稍后再试。');
    if (!folder.exists) folder.create({ intermediates: true, idempotent: true });
    const file = new File(folder, `diagnostic-${now}-${id}.txt`);
    file.create({ overwrite: false });
    try {
      await file.write(content);
      return file;
    } catch (error) {
      discardDiagnosticExport(file);
      throw error;
    }
  });
}
