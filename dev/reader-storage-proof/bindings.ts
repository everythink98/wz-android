import { openDatabaseAsync } from 'expo-sqlite';
import { openDatabaseAsync as openPrivateDatabase } from './sqlite';
import { check } from '../proofCheck';
import { assertPrivateSidecar } from './asyncStorage';

export async function assertProofStorageBindings(token: string) {
  check(openDatabaseAsync === openPrivateDatabase, 'Missing isolated proof storage bindings');
  await assertPrivateSidecar(token);
}
