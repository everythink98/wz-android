import { defaultDatabaseDirectory } from 'expo-sqlite';
import { diagnosticBuildContext } from '@/platform/diagnostics/nativeDiagnosticJournal';
import { check } from '../proofCheck';
import namespace from './namespace.json';

// Both stores use the application's ordinary Android paths. Reject an entry
// bundled into the wrong application before opening either store.
export function assertProofStorageBindings(token: string) {
  const { buildId, processSessionId } = diagnosticBuildContext();
  check(/^[a-f0-9]{32}$/u.test(token) && buildId && processSessionId, 'Missing proof run identity');
  check(
    defaultDatabaseDirectory?.endsWith(`/${namespace.package}/files/SQLite`),
    'Missing isolated proof storage bindings'
  );
}
