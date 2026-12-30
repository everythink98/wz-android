import { NativeModules } from 'react-native';
import appConfig from '../../../app.json';

type NativeDiagnosticModule = {
  buildId?: unknown;
  processSessionId?: unknown;
  appendBatch?: (lines: string) => Promise<void>;
  persistCrashSync?: (lines: string) => boolean;
  snapshot?: () => Promise<unknown>;
  networkSnapshot?: (timeoutMs: number) => Promise<unknown>;
  recordStartupPhase?: (phase: string) => void;
};

export function nativeDiagnosticJournal(): NativeDiagnosticModule | undefined {
  return NativeModules.DiagnosticsModule as NativeDiagnosticModule | undefined;
}

type DiagnosticBuildContext = {
  appVersion: string;
  versionCode: number;
  buildId?: string;
  processSessionId?: string;
};

let cachedBuildContext:
  | {
      module: NativeDiagnosticModule | undefined;
      rawBuildId: unknown;
      rawProcessSessionId: unknown;
      value: DiagnosticBuildContext;
    }
  | undefined;

export function diagnosticBuildContext(): DiagnosticBuildContext {
  const module = nativeDiagnosticJournal();
  const rawBuildId = module?.buildId;
  const rawProcessSessionId = module?.processSessionId;
  if (
    cachedBuildContext &&
    cachedBuildContext.module === module &&
    cachedBuildContext.rawBuildId === rawBuildId &&
    cachedBuildContext.rawProcessSessionId === rawProcessSessionId
  ) {
    return cachedBuildContext.value;
  }
  const value: DiagnosticBuildContext = {
    appVersion: appConfig.expo.version,
    versionCode: appConfig.expo.android.versionCode,
    ...(typeof rawBuildId === 'string' && /^[a-f0-9]{32}$/.test(rawBuildId) ? { buildId: rawBuildId } : {}),
    ...(typeof rawProcessSessionId === 'string' && /^process-[a-f0-9]{32}$/.test(rawProcessSessionId)
      ? { processSessionId: rawProcessSessionId }
      : {})
  };
  cachedBuildContext = { module, rawBuildId, rawProcessSessionId, value };
  return value;
}

export type DiagnosticJournalSnapshot = {
  status: 'available' | 'unavailable' | 'failed' | 'timeout' | 'superseded';
  jsLines: string;
  nativeLines: string;
  crashLines: string;
  health: Record<string, number | boolean>;
};

export const DIAGNOSTIC_READ_TIMEOUT_MS = 5_000;

export class DiagnosticDeadlineError extends Error {
  constructor() {
    super('diagnostic preparation timeout');
  }
}

export async function beforeDiagnosticDeadline<T>(read: () => Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new DiagnosticDeadlineError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DiagnosticDeadlineError()), remaining);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function readDiagnosticJournal(
  deadline = Date.now() + DIAGNOSTIC_READ_TIMEOUT_MS,
  scope: 'full' | 'network' = 'full'
): Promise<DiagnosticJournalSnapshot> {
  const empty = { jsLines: '', nativeLines: '', crashLines: '', health: {} };
  try {
    const module = nativeDiagnosticJournal();
    const networkSnapshot = scope === 'network' ? module?.networkSnapshot?.bind(module) : undefined;
    const read = networkSnapshot
      ? () => networkSnapshot(Math.max(0, deadline - Date.now()))
      : module?.snapshot?.bind(module);
    if (!read) return { ...empty, status: 'unavailable' };
    const result = await beforeDiagnosticDeadline(read, deadline);
    if (!result || typeof result !== 'object') return { ...empty, status: 'failed' };
    const raw = result as Record<string, unknown>;
    const health: Record<string, number | boolean> = {};
    const copyCount = (targetKey: string, value: unknown) => {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) health[targetKey] = value;
    };
    const counts = [
      'droppedCount',
      'rotationCount',
      'expiredSegmentCount',
      'writeFailureCount',
      'readFailureCount'
    ] as const;
    const source = raw.health && typeof raw.health === 'object' ? (raw.health as Record<string, unknown>) : {};
    health.available = source.available === true;
    if (scope === 'network') {
      if (source.available === false) return { ...empty, status: 'unavailable' };
      health.incomplete =
        source.incomplete === true || typeof raw.jsLines !== 'string' || typeof raw.nativeLines !== 'string';
      for (const key of ['queueMs', 'readMs', 'lineChars']) copyCount(key, source[key]);
    }
    for (const key of ['queueDroppedCount', 'crashWriteFailureCount', 'crashReadFailureCount']) {
      copyCount(key, source[key]);
    }
    for (const channel of ['js', 'native']) {
      const values = source[channel];
      if (!values || typeof values !== 'object') continue;
      for (const key of counts) {
        copyCount(`${channel}${key[0].toUpperCase()}${key.slice(1)}`, (values as Record<string, unknown>)[key]);
      }
    }
    return {
      status: source.available === true ? 'available' : 'failed',
      jsLines: typeof raw.jsLines === 'string' ? raw.jsLines : '',
      nativeLines: typeof raw.nativeLines === 'string' ? raw.nativeLines : '',
      crashLines: typeof raw.crashLines === 'string' ? raw.crashLines : '',
      health
    };
  } catch (error) {
    const code = scope === 'network' && error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'diagnostic_read_superseded') return { ...empty, status: 'superseded' };
    if (code === 'diagnostic_read_timeout' || error instanceof DiagnosticDeadlineError)
      return { ...empty, status: 'timeout' };
    return { ...empty, status: 'failed' };
  }
}
