import { act, waitFor } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';

const legacyKey = {
  linuxdo: 'linuxdo-clearance',
  nodeseek: 'nodeseek-access',
  yaohuo: 'yaohuo-cookie-header'
} as const;

export async function settleLocalIdentityRestore<T>(site: keyof typeof legacyKey, mount: () => Promise<T>) {
  const storage = jest.mocked(SecureStore.getItemAsync);
  const original = storage.getMockImplementation()!;
  const release = Promise.withResolvers<void>();
  const legacyRead = jest.fn(async (...args: Parameters<typeof original>) => {
    await release.promise;
    return original(...args);
  });
  storage.mockImplementation((...args) => (args[0] === legacyKey[site] ? legacyRead(...args) : original(...args)));
  try {
    const result = await mount();
    await waitFor(() => expect(legacyRead).toHaveBeenCalled());
    return result;
  } finally {
    storage.mockImplementation(original);
    await act(async () => release.resolve());
  }
}
