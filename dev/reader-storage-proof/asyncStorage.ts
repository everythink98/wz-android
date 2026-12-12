import AsyncStorage from '@react-native-async-storage/async-storage';
import { diagnosticBuildContext } from '@/platform/diagnostics/nativeDiagnosticJournal';
import { check } from '../proofCheck';
import { proofSidecarPath } from './sqlite';

// Only Room may open the sidecar. A second SQLite driver can unlink its live WAL on close.
export async function assertPrivateSidecar(token: string) {
  const { buildId, processSessionId } = diagnosticBuildContext();
  check(/^[a-f0-9]{32}$/u.test(token) && buildId && processSessionId, 'Missing proof run identity');
  const binding = `reader-storage-proof-binding:${processSessionId}:${token}`;
  check(
    (await AsyncStorage.getItem(binding)) === `${proofSidecarPath()}:${binding}`,
    'Legacy storage is outside the private proof database'
  );

  // An older fixture may have exited while it still owned a temporary challenge row.
  const key = 'reader-storage-proof-sidecar-challenge';
  const previous = await AsyncStorage.getItem(key);
  if (previous === null) return;
  const interrupted = previous.match(/^v2:(process-[a-f0-9]{32}):[a-f0-9]{32}$/u);
  check(interrupted && interrupted[1] !== processSessionId, 'Unowned or active sidecar probe');
  await AsyncStorage.removeItem(key);
}
