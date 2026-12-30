import { describe, expect, it, vi } from 'vitest';
import type { AccountStatusObservation } from '@/domain/session/siteSessionState';
import type { Fetcher } from '@/platform/network/request';

const accountStatusMocks = vi.hoisted(() => ({
  linuxdo: vi.fn(),
  nodeseek: vi.fn()
}));

vi.mock('expo-secure-store', async () => (await import('../../tests/helpers/storageMocks')).emptySecureStore());

vi.mock('react-native', () => ({ NativeModules: {} }));

vi.mock('@/sources/linuxdo/accountStatus', () => ({
  readLinuxDoAccountStatus: accountStatusMocks.linuxdo
}));

vi.mock('@/sources/nodeseek/accountStatus', () => ({
  readNodeSeekAccountStatus: accountStatusMocks.nodeseek
}));

import { acceptForumReadResponse, registerForumReadResponseEvidence } from './forumSourceReadAttempt';
import { readAccountStatus } from './accountRead';
import { createTestSiteSession } from '../../tests/helpers/accountSessions';
import { htmlResponse, withResponseUrl } from '../../tests/helpers/jsonResponse';
import { yaohuoLoginWithTurnstile } from '../../tests/helpers/yaohuoLogin';

describe('forum Account read-attempt ownership', () => {
  it('expires a Yaohuo account only for a same-origin 401 without a challenge', async () => {
    const login = 'https://www.yaohuo.me/waplogin.aspx?siteid=1000';
    const read = (status: number, url = login, extra = '') =>
      readAccountStatus('yaohuo', {
        fetcher: async () => withResponseUrl(htmlResponse(yaohuoLoginWithTurnstile + extra, { status }), url),
        linuxDoUserAgent: 'LinuxDo UA',
        nodeSeekUserAgent: 'NodeSeek UA',
        readManagedCookieHeader: async () => ({ status: 'ok', header: '' }),
        signal: new AbortController().signal
      });

    await expect(read(401)).resolves.toMatchObject({ session: { status: 'expired' } });
    await expect(read(200)).resolves.toMatchObject({ session: { status: 'anonymous' } });
    await expect(read(403)).rejects.toMatchObject({ status: 403 });
    await expect(read(401, login, '<form id="challenge-form"></form>')).rejects.toMatchObject({ reason: 'cloudflare' });
    await expect(read(401, 'https://other.example/waplogin.aspx')).rejects.toThrow();
  });

  it.each(['linuxdo', 'nodeseek'] as const)(
    'does not commit a parsed %s fallback after its Account signal is canceled',
    async (source) => {
      const controller = new AbortController();
      const parsed = Promise.withResolvers<void>();
      const finishAuxiliaryWork = Promise.withResolvers<void>();
      const recoverReadChannel = vi.fn(async () => undefined);
      const fetcher: Fetcher = async (_input, init) => {
        const response = new Response('{}');
        registerForumReadResponseEvidence(init, response, {
          commit: recoverReadChannel,
          kind: 'fallback',
          ordinal: 1,
          source
        });
        return response;
      };
      const observation: AccountStatusObservation = {
        session: createTestSiteSession(source)
      };
      const statusReader = accountStatusMocks[source];
      statusReader.mockImplementationOnce(async ({ fetcher: scopedFetcher }: { fetcher: Fetcher }) => {
        const response = await scopedFetcher(`https://${source}.example/session`);
        acceptForumReadResponse(response);
        parsed.resolve();
        await finishAuxiliaryWork.promise;
        return observation;
      });
      const read = readAccountStatus(source, {
        fetcher,
        linuxDoUserAgent: 'LinuxDo UA',
        nodeSeekUserAgent: 'NodeSeek UA',
        readManagedCookieHeader: async () => ({ status: 'ok', header: '' }),
        signal: controller.signal
      });
      await parsed.promise;

      controller.abort();
      finishAuxiliaryWork.resolve();

      await expect(read).resolves.toBe(observation);
      expect(recoverReadChannel).not.toHaveBeenCalled();
    }
  );
});
