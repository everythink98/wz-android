import * as SecureStore from 'expo-secure-store';

const CONNECT_LEVEL_SNAPSHOT_KEY = 'linuxdo-level-connect-session';

type ConnectLevelSnapshot = {
  username: string;
  fingerprint: string;
  values: Record<string, number>;
};

export function readConnectLevelSnapshot() {
  return SecureStore.getItemAsync(CONNECT_LEVEL_SNAPSHOT_KEY);
}

export function saveConnectLevelSnapshot(snapshot: ConnectLevelSnapshot) {
  return SecureStore.setItemAsync(CONNECT_LEVEL_SNAPSHOT_KEY, JSON.stringify(snapshot));
}

export function clearConnectLevelSnapshot() {
  return SecureStore.deleteItemAsync(CONNECT_LEVEL_SNAPSHOT_KEY);
}
