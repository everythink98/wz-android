import AsyncStorage from '@react-native-async-storage/async-storage';

const SNAPSHOT_KEY_PREFIX = 'linuxdo-level-snapshot:';
const snapshotKey = (username: string) => SNAPSHOT_KEY_PREFIX + username.toLowerCase();

export async function readLinuxDoLevelSnapshot(username: string) {
  const key = snapshotKey(username);
  const current = await AsyncStorage.getItem(key);
  if (current !== null) return current;
  // Older versions used the display spelling. Without timestamps, multiple legacy variants have no known order.
  const legacy = (await AsyncStorage.getAllKeys()).filter(
    (candidate) => candidate.startsWith(SNAPSHOT_KEY_PREFIX) && candidate.toLowerCase() === key
  );
  const exact = SNAPSHOT_KEY_PREFIX + username;
  const previous = legacy.length === 1 ? legacy[0] : legacy.find((candidate) => candidate === exact);
  return previous ? AsyncStorage.getItem(previous) : null;
}

export function saveLinuxDoLevelSnapshot(username: string, snapshot: string) {
  return AsyncStorage.setItem(snapshotKey(username), snapshot);
}
