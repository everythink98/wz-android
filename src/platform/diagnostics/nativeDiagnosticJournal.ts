import { NativeModules } from 'react-native';
import appConfig from '../../../app.json';

type NativeDiagnosticModule = {
  buildId?: unknown;
  processSessionId?: unknown;
  appendBatch?: (lines: string) => Promise<void>;
  persistCrashSync?: (lines: string) => boolean;
  snapshot?: () => Promise<unknown>;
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
  status: 'available' | 'unavailable' | 'failed' | 'timeout';
  jsLines: string;
  nativeLines: string;
  crashLines: string;
  health: Record<string, number | boolean>;
};

export async function readDiagnosticJournal(deadline = Date.now() + 5_000): Promise<DiagnosticJournalSnapshot> {
  const empty = { jsLines: '', nativeLines: '', crashLines: '', health: {} };
  const module = nativeDiagnosticJournal();
  if (!module?.snapshot) return { ...empty, status: 'unavailable' };
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { ...empty, status: 'timeout' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      module.snapshot().then((value) => ({ kind: 'snapshot', value }) as const),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), remaining);
      })
    ]);
    if (outcome.kind === 'timeout') return { ...empty, status: 'timeout' };
    const result = outcome.value;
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
  } catch {
    return { ...empty, status: 'failed' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
