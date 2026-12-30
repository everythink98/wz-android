import { isRecord } from '@/domain/shared/record';
import { readReaderBackupContent, readerCollections, readerDataVersion, sanitizeReaderData } from './readerData';

export const MAX_BACKUP_JSON_BYTES = 5 * 1024 * 1024;
export class ReaderBackupCanceledError extends Error {
  constructor() {
    super('已取消恢复备份');
  }
}

export function utf8ByteLength(value: string) {
  return new TextEncoder().encode(value).byteLength;
}

export function assertBackupJsonSize(input: string | number | undefined | null) {
  if (input === undefined || input === null) return;
  if (typeof input === 'string' && input.length * 3 <= MAX_BACKUP_JSON_BYTES) return;
  if (
    typeof input === 'number'
      ? input > MAX_BACKUP_JSON_BYTES
      : input.length > MAX_BACKUP_JSON_BYTES || utf8ByteLength(input) > MAX_BACKUP_JSON_BYTES
  )
    throw new Error('备份文件过大，请选择不超过 5 MiB 的备份。');
}

export function exportReaderBackupJson(value: unknown) {
  const json = JSON.stringify(sanitizeReaderData(value));
  assertBackupJsonSize(json);
  return json;
}

export function parseReaderBackupJson(json: string) {
  assertBackupJsonSize(json);
  try {
    const value: unknown = JSON.parse(json);
    if (!isRecord(value) || value.version !== readerDataVersion) throw new Error();
    const sections = [...readerCollections, 'settings', 'deletedRecords'].filter((key) => key in value);
    if (!sections.length || sections.some((key) => !isRecord(value[key]))) throw new Error();
    const kind = sections.length === 1 && sections[0] === 'settings' ? 'settings' : 'records';
    return { ...readReaderBackupContent(value), kind } as const;
  } catch {
    throw new Error('备份格式不兼容，请使用当前 Android 版本导出的 JSON。');
  }
}
