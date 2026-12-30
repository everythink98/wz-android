import { jest } from '@jest/globals';
import type { LinuxDoCreditGateway } from '@/features/more/useLinuxDoCredit';

export function creditGateway(
  readBalance: LinuxDoCreditGateway['getLinuxDoCreditAccount'],
  readRecords: LinuxDoCreditGateway['getLinuxDoCreditTransactions']
) {
  return {
    getLinuxDoCreditAccount: jest.fn<LinuxDoCreditGateway['getLinuxDoCreditAccount']>(readBalance),
    getLinuxDoCreditTransactions: jest.fn<LinuxDoCreditGateway['getLinuxDoCreditTransactions']>(
      async (request, context) => {
        const verified = await readBalance(request, context);
        request.onVerifiedAccount?.(verified);
        return readRecords(request, context);
      }
    )
  };
}
