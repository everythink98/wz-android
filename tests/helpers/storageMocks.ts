import { vi } from 'vitest';

export function emptySecureStore() {
  return {
    getItemAsync: vi.fn(async () => null),
    setItemAsync: vi.fn(async () => undefined),
    deleteItemAsync: vi.fn(async () => undefined)
  };
}

export function memorySecureStore(store = new Map<string, string>()) {
  return {
    getItemAsync: vi.fn(async (key: string) => store.get(key) ?? null),
    setItemAsync: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    deleteItemAsync: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    __store: store
  };
}

export function memoryOrderJournal() {
  const records = new Map<string, string>();
  const read = vi.fn(async (uid: string) => records.get(uid) ?? null);
  const replace = vi.fn(async (uid: string, expected: string | null, next: string) => {
    if ((records.get(uid) ?? null) !== expected) throw new Error('Stale order journal');
    records.set(uid, next);
  });
  return {
    records,
    read,
    replace,
    requireNativeModule(name: string) {
      if (name !== 'StoreOrderJournal') throw new Error('Unexpected native module');
      return { read, replace };
    }
  };
}

export function memoryAsyncStorage() {
  return createMemoryAsyncStorage(new Map<string, string>());
}

export function createMemoryAsyncStorage(store: Map<string, string>) {
  return {
    default: {
      getItem: vi.fn(async (key: string) => store.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      removeItem: vi.fn(async (key: string) => {
        store.delete(key);
      }),
      getAllKeys: vi.fn(async () => [...store.keys()]),
      removeMany: vi.fn(async (keys: string[]) => {
        keys.forEach((key) => store.delete(key));
      }),
      __store: store
    }
  };
}
