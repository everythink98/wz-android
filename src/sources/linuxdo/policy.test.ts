import { describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { prepareRequestToSend } from '@/platform/network/request';
import { rejectUnauthorizedResponse } from '@/sources/forumAuthorization';
import {
  captureDiscoursePolicyRead,
  readDiscoursePolicyWriteBlock,
  submitDiscoursePolicy
} from '@/forum/discoursePolicyCache';
import { setLinuxDoPolicyAcceptance } from './policy';

const policy: DiscoursePostPolicy = {
  postId: '777',
  version: '3',
  acceptLabel: '已阅读',
  revokeLabel: '取消确认',
  accepted: false,
  revoked: false,
  canAccept: true,
  canRevoke: true
};

describe('linux.do policy acceptance', () => {
  it.each([true, false])(
    'uses the original policy endpoint and confirms only a success envelope for accepted=%s',
    async (accepted) => {
      const fetcher = vi.fn(async (url: string, _init?: RequestInit) =>
        Response.json(new URL(url).pathname === '/session/csrf' ? { csrf: 'fixture' } : { success: 'OK' })
      );
      await expect(
        setLinuxDoPolicyAcceptance({
          policy,
          accepted,
          fetcher,
          assertCurrent: vi.fn(),
          dispatchState: { mayHaveSent: false }
        })
      ).resolves.toEqual({ confirmed: true });
      expect(
        fetcher.mock.calls.map(([url, init]) => [new URL(url).pathname, init?.method || 'GET', init?.body])
      ).toEqual([
        ['/session/csrf', 'GET', undefined],
        [accepted ? '/policy/accept' : '/policy/unaccept', 'PUT', 'post_id=777']
      ]);
    }
  );
  it.each([{}, { success: false }, { success: 'unknown' }])(
    'retains uncertainty for HTTP 200 with body %j',
    async (body) => {
      const fetcher = async (url: string) =>
        Response.json(new URL(url).pathname === '/session/csrf' ? { csrf: 'fixture' } : body);
      await expect(
        setLinuxDoPolicyAcceptance({
          policy,
          accepted: true,
          fetcher,
          assertCurrent: vi.fn(),
          dispatchState: { mayHaveSent: false }
        })
      ).resolves.toMatchObject({
        confirmed: false
      });
    }
  );
  it.each([
    { success: true, errors: ['操作失败'] },
    { success: 'OK', error: '操作失败' },
    { success: true, failed: 'FAILED' },
    { success: 'OK', errors: [{}] }
  ])('waits for a fresh policy read after conflicting evidence %j (WRITE-03, NOTIFY-02)', async (body) => {
    const client = new QueryClient();
    const account = { identityKey: 'linuxdo:42', sessionEpoch: 1 };
    const stale = captureDiscoursePolicyRead(client, account, '123');
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      prepareRequestToSend(init);
      return Response.json(url.endsWith('/session/csrf') ? { csrf: 'fixture' } : body);
    });
    const submit = () =>
      submitDiscoursePolicy(client, account, policy, true, (assertCurrent, dispatchState) =>
        setLinuxDoPolicyAcceptance({ policy, accepted: true, fetcher, assertCurrent, dispatchState })
      );
    await expect(submit()).resolves.toMatchObject({ outcome: 'uncertain' });
    stale({ policy });
    await expect(submit()).resolves.toMatchObject({ outcome: 'not-sent' });
    captureDiscoursePolicyRead(client, account, '123')({ policy });
    expect(readDiscoursePolicyWriteBlock(client, account, policy)).toBeUndefined();
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
    client.clear();
  });
  it('keeps a conflicting 401 locked across policy entry points until a fresh read (WRITE-03, NOTIFY-02)', async () => {
    const client = new QueryClient();
    const account = { identityKey: 'linuxdo:42', sessionEpoch: 1 };
    const send = vi.fn(async () => Response.json({ success: 'OK' }, { status: 401 }));
    const fetcher = rejectUnauthorizedResponse('linuxdo', async (url, init) => {
      prepareRequestToSend(init);
      return url.endsWith('/session/csrf') ? Response.json({ csrf: 'fixture' }) : send();
    });
    const submit = () =>
      submitDiscoursePolicy(client, account, policy, true, (assertCurrent, dispatchState) =>
        setLinuxDoPolicyAcceptance({ policy, accepted: true, fetcher, assertCurrent, dispatchState })
      );
    await expect(submit()).resolves.toMatchObject({
      outcome: 'uncertain',
      error: { reason: 'http-401', serverRejected: false }
    });
    await expect(submit()).resolves.toMatchObject({ outcome: 'not-sent' });
    expect(send).toHaveBeenCalledTimes(1);
    captureDiscoursePolicyRead(client, account, '123')({ policy });
    expect(readDiscoursePolicyWriteBlock(client, account, policy)).toBeUndefined();
    client.clear();
  });
  it('tracks only the policy PUT as a dispatched write, independently of visit checks', async () => {
    const dispatchState = { mayHaveSent: false };
    const observed: boolean[] = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      prepareRequestToSend(init);
      observed.push(dispatchState.mayHaveSent);
      return Response.json(url.endsWith('/session/csrf') ? { csrf: 'fixture' } : {});
    };
    await setLinuxDoPolicyAcceptance({ policy, accepted: true, dispatchState, assertCurrent: vi.fn(), fetcher });
    expect(observed).toEqual([false, true]);
  });

  it('sends nothing when the server did not grant the selected action', async () => {
    const fetcher = vi.fn();
    await expect(
      setLinuxDoPolicyAcceptance({
        policy: { ...policy, canAccept: false },
        accepted: true,
        assertCurrent: vi.fn(),
        dispatchState: { mayHaveSent: false },
        fetcher
      })
    ).rejects.toThrow('原站');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
