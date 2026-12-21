import { beforeEach, jest } from '@jest/globals';
import type { NetworkProxyState } from '@/platform/network/networkProxy';
export const mockLoadProxy = jest.fn<() => Promise<NetworkProxyState>>();

jest.mock('@/platform/network/networkProxy', () => ({
  ...jest.requireActual<typeof import('@/platform/network/networkProxy')>('@/platform/network/networkProxy'),
  loadNetworkProxyState: () => mockLoadProxy(),
  applyNetworkProxy: async () => ({ ok: true })
}));

beforeEach(() => {
  mockLoadProxy.mockReset();
});
