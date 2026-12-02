import AsyncStorage from '@react-native-async-storage/async-storage';
import { diagnosticBuildContext } from '@/platform/diagnostics/nativeDiagnosticJournal';
import { check } from '../proofCheck';
import { openProofSidecar } from './sqlite';

// Verify that the actual legacy bridge reads this private Room file, including on an overlay-installed APK.
export async function assertPrivateSidecar(token: string) {
  const { buildId, processSessionId } = diagnosticBuildContext();
  check(/^[a-f0-9]{32}$/u.test(token) && buildId && processSessionId, 'Missing proof run identity');
  const key = 'reader-storage-proof-sidecar-challenge';
  const value = `v2:${processSessionId}:${token}`;
  const previous = await AsyncStorage.getItem(key);
  const interrupted = previous?.match(/^v2:(process-[a-f0-9]{32}):[a-f0-9]{32}$/u);
  check(previous === null || (interrupted && interrupted[1] !== processSessionId), 'Unowned or active sidecar probe');
  const db = await openProofSidecar();
  try {
    if (previous === null) {
      await db.runAsync('INSERT INTO Storage(key, value) VALUES (?, ?)', key, value);
    } else {
      const changed = await db.runAsync(
        'UPDATE Storage SET value = ? WHERE key = ? AND value = ?',
        value,
        key,
        previous
      );
      check(Number(changed.changes) === 1, 'Legacy storage is outside the private proof database');
    }
    try {
      check((await AsyncStorage.getItem(key)) === value, 'Legacy storage is outside the private proof database');
    } finally {
      await db.runAsync('DELETE FROM Storage WHERE key = ? AND value = ?', key, value);
    }
  } finally {
    await db.closeAsync();
  }
}
