import { defaultDatabaseDirectory, openDatabaseAsync as openNativeDatabase } from 'expo-sqlite';
import type { SQLiteOpenOptions } from 'expo-sqlite';
import namespace from './namespace.json';

export { SQLiteDatabase } from 'expo-sqlite';

export function proofDatabaseDirectory() {
  if (!defaultDatabaseDirectory) throw new Error('Missing Android SQLite directory');
  return `${defaultDatabaseDirectory.replace(/\/+$/u, '')}/${namespace.directory}`;
}

export function openDatabaseAsync(name: string, options?: SQLiteOpenOptions) {
  if (!['reader-data.db', 'composer-journal.db', 'topic-drafts.db'].includes(name))
    throw new Error('Unknown proof database');
  return openNativeDatabase(name, options, proofDatabaseDirectory());
}

export function openProofSidecar() {
  const suffix = '/files/SQLite';
  if (!defaultDatabaseDirectory?.endsWith(suffix)) throw new Error('Unexpected Android SQLite directory');
  const directory = defaultDatabaseDirectory.slice(0, -suffix.length) + '/databases';
  return openNativeDatabase(namespace.sidecar, { useNewConnection: true }, directory);
}
