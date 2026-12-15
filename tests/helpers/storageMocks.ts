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
