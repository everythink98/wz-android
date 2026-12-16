import * as SecureStore from 'expo-secure-store';
import { createKeyedSerialRunner } from '@/platform/concurrency/keyedSerialRunner';

const credentials = createKeyedSerialRunner<string>();
const pendingWrites = new Map<string, { previous: string | null; written: string }>();

function storageKey(uid: string) {
  if (!/^[1-9]\d{0,19}$/.test(uid)) throw new Error('无法确认 LD 士多账号');
  return 'ld-store.v1.linux.do.' + uid;
}

// Only the per-account queue can commit or undo a native write. A failed undo
// must complete before this process can return the credential to another visit.
async function readCommitted(key: string) {
  const value = await SecureStore.getItemAsync(key);
  const pending = pendingWrites.get(key);
  if (!pending) return value;
  if (value === pending.written) {
    if (pending.previous === null) await SecureStore.deleteItemAsync(key);
    else await SecureStore.setItemAsync(key, pending.previous);
  }
  pendingWrites.delete(key);
  return value === pending.written ? pending.previous : value;
}

export function loadStoreCredential(uid: string) {
  const key = storageKey(uid);
  return credentials.run(key, () => readCommitted(key));
}

export function saveStoreCredential(uid: string, token: string, isCurrent: () => boolean) {
  const key = storageKey(uid);
  return credentials.run(key, async () => {
    if (!isCurrent()) return false;
    const previous = await readCommitted(key);
    if (!isCurrent()) return false;
    if (previous === token) return true;
    pendingWrites.set(key, { previous, written: token });
    await SecureStore.setItemAsync(key, token);
    if (isCurrent()) {
      pendingWrites.delete(key);
      return true;
    }
    await readCommitted(key);
    return false;
  });
}

export function deleteStoreCredential(uid: string, expectedToken: string) {
  const key = storageKey(uid);
  return credentials.run(key, async () => {
    if ((await readCommitted(key)) === expectedToken) await SecureStore.deleteItemAsync(key);
  });
}
