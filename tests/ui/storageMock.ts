export function createEmptyAsyncStorageMock(
  overrides: {
    getItem?: (key: string) => Promise<string | null>;
    removeItem?: (key: string) => Promise<void>;
    setItem?: (key: string, value: string) => Promise<void>;
  } = {}
) {
  return {
    __esModule: true,
    default: {
      getItem: overrides.getItem ?? jest.fn(async () => null),
      setItem: overrides.setItem ?? jest.fn(async () => undefined),
      ...(overrides.removeItem ? { removeItem: overrides.removeItem } : {})
    }
  };
}

export function createMemoryAsyncStorageMock(store: Map<string, string> | (() => Map<string, string>) = new Map()) {
  const getStore = typeof store === 'function' ? store : () => store;
  return createEmptyAsyncStorageMock({
    getItem: jest.fn(async (key: string) => getStore().get(key) ?? null),
    removeItem: jest.fn(async (key: string) => {
      getStore().delete(key);
    }),
    setItem: jest.fn(async (key: string, value: string) => {
      getStore().set(key, value);
    })
  });
}

export function createEmptySecureStoreMock() {
  return {
    deleteItemAsync: jest.fn(async () => undefined),
    getItemAsync: jest.fn(async () => null),
    setItemAsync: jest.fn(async () => undefined)
  };
}
