import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginDiagnosticTrace, setDiagnosticWriter, withDiagnosticFetcher } from '@/platform/diagnostics/diagnostics';
import type { DiagnosticEvent } from '@/platform/diagnostics/diagnosticPolicy';
import { captureDiagnosticEvents } from '../../tests/helpers/diagnosticEvents';
import { forumReadEvidenceFetcher } from '../../tests/helpers/forumReadEvidence';
import {
  acceptForumReadResponse,
  registerForumReadResponseEvidence,
  rejectForumReadResponse,
  prepareForumRead,
  runForumSourceReadAttempt,
  withForumSourceReadEligibility
} from './forumSourceReadAttempt';

describe('forum source read-attempt eligibility', () => {
  let events: DiagnosticEvent[];
  beforeEach(() => {
    events = captureDiagnosticEvents();
  });
  afterEach(() => setDiagnosticWriter(null));

  const decisions = () =>
    events.filter((event) => event.operation === 'recovery-decision').map((event) => event.recoveryDecision);
  it.each(['consumer', 'gateway'] as const)('checks the current %s before accepting a parsed page', async (revoked) => {
    let consumer = true;
    let gateway = true;
    const commit = vi.fn(async () => undefined);
    const transport = withDiagnosticFetcher(beginDiagnosticTrace('feed', 'load'), forumReadEvidenceFetcher(commit));
    const prepared = await prepareForumRead((defer) =>
      runForumSourceReadAttempt(
        'nodeseek',
        withForumSourceReadEligibility(transport, () => gateway),
        async (fetcher) => {
          acceptForumReadResponse(await fetcher('https://www.nodeseek.com/'));
          return 'parsed child';
        },
        () => true,
        defer
      )
    );
    expect(prepared.page).toBe('parsed child');
    expect(commit).not.toHaveBeenCalled();
    if (revoked === 'consumer') consumer = false;
    else gateway = false;
    await prepared.accept?.(() => consumer);
    expect(commit).not.toHaveBeenCalled();
    expect(decisions()).toContain('ineligible');
    const transportEvent = events.find((event) => event.phase === 'transport');
    expect(
      events
        .filter((event) => event.operation === 'recovery-decision')
        .every(
          (event) => event.requestId === transportEvent?.requestId && event.parentTraceId === transportEvent?.traceId
        )
    ).toBe(true);
  });

  it('shares an in-flight recovery and checks the new consumer before the next commit', async () => {
    const release = Promise.withResolvers<void>();
    const commits: number[] = [];
    const prepared = await prepareForumRead((defer) =>
      runForumSourceReadAttempt(
        'nodeseek',
        async (url, init) => {
          const response = new Response();
          const ordinal = Number(new URL(url).pathname.slice(1));
          registerForumReadResponseEvidence(init, response, {
            source: 'nodeseek',
            kind: 'fallback',
            ordinal,
            commit: async () => {
              commits.push(ordinal);
              if (ordinal === 1) await release.promise;
            }
          });
          return response;
        },
        async (fetcher) => {
          for (const n of [1, 2]) acceptForumReadResponse(await fetcher('https://www.nodeseek.com/' + n));
        },
        () => true,
        defer
      )
    );
    let current = true;
    const oldRead = prepared.accept?.(() => current);
    current = false;
    const newRead = prepared.accept?.(() => true);
    expect(commits).toEqual([1]);
    release.resolve();
    await Promise.all([oldRead, newRead]);
    expect(commits).toEqual([1, 2]);
    await prepared.accept?.(() => true);
    expect(commits).toEqual([1, 2]);
  });

  it('commits only accepted fallbacks in ordinal order and continues after a recovery failure', async () => {
    const commits: number[] = [];
    const ordinals = [1, 8, 3, 2];
    const read = runForumSourceReadAttempt(
      'nodeseek',
      async (input, init) => {
        const ordinal = Number(new URL(input).pathname.slice(1));
        const response = new Response();
        registerForumReadResponseEvidence(init, response, {
          source: 'nodeseek',
          kind: ordinal === 1 ? 'direct' : 'fallback',
          ordinal,
          commit: async () => {
            commits.push(ordinal);
            if (ordinal === 3) throw new Error('storage failed');
          }
        });
        return response;
      },
      async (fetcher) => {
        for (const ordinal of ordinals) {
          const response = await fetcher(`https://www.nodeseek.com/${ordinal}`);
          if (ordinal === 2) rejectForumReadResponse(response);
          else acceptForumReadResponse(response);
        }
        return 'parsed result';
      },
      () => true
    );

    await expect(read).resolves.toBe('parsed result');
    expect(commits).toEqual([3, 8]);
    expect(decisions()).toEqual(['accepted', 'accepted', 'rejected', 'evidence-commit', 'failed', 'evidence-commit']);
  });

  it('refuses a fallback response that arrives after its source returned', async () => {
    const releaseResponse = Promise.withResolvers<void>();
    const commit = vi.fn(async () => undefined);
    const { response } = await runForumSourceReadAttempt(
      'nodeseek',
      async (_input, init) => {
        await releaseResponse.promise;
        const late = new Response();
        expect(
          registerForumReadResponseEvidence(init, late, { source: 'nodeseek', kind: 'fallback', ordinal: 1, commit })
        ).toBe(false);
        return late;
      },
      async (fetcher) => ({ response: fetcher('https://www.nodeseek.com/') }),
      () => true
    );
    releaseResponse.resolve();
    acceptForumReadResponse(await response);
    expect(commit).not.toHaveBeenCalled();
    expect(decisions()).toEqual(['ineligible']);
  });

  it('inherits the owning gateway eligibility through an aggregate child fetcher', async () => {
    let gatewayIsCurrent = true;
    const parsed = Promise.withResolvers<void>();
    const finishAuxiliaryWork = Promise.withResolvers<void>();
    const recoverReadChannel = vi.fn(async () => undefined);
    const transport = forumReadEvidenceFetcher(recoverReadChannel);
    const aggregateFetcher = withForumSourceReadEligibility(transport, () => gatewayIsCurrent);
    const read = runForumSourceReadAttempt(
      'nodeseek',
      aggregateFetcher,
      async (fetcher) => {
        const response = await fetcher('https://www.nodeseek.com/');
        acceptForumReadResponse(response);
        parsed.resolve();
        await finishAuxiliaryWork.promise;
        return 'parsed result';
      },
      () => true
    );
    await parsed.promise;

    gatewayIsCurrent = false;
    finishAuxiliaryWork.resolve();

    await expect(read).resolves.toBe('parsed result');
    expect(recoverReadChannel).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'pending', 'failed'] as const)(
    'records why %s fallback evidence does not recover silently',
    async (scenario) => {
      const commit = vi.fn(async () => {
        if (scenario === 'failed') throw new Error('storage failed');
      });
      const trace = beginDiagnosticTrace('topic', 'open');
      const transport = withDiagnosticFetcher(trace, forumReadEvidenceFetcher(commit));
      await runForumSourceReadAttempt(
        'nodeseek',
        transport,
        async (fetcher) => {
          const response = await fetcher('https://www.nodeseek.com/private?token=secret');
          if (scenario === 'rejected') rejectForumReadResponse(response);
          if (scenario === 'failed') acceptForumReadResponse(response);
          return 'usable parsed result';
        },
        () => true
      );
      expect(decisions()).toEqual(scenario === 'failed' ? ['accepted', 'evidence-commit', 'failed'] : [scenario]);
      expect(commit).toHaveBeenCalledTimes(scenario === 'failed' ? 1 : 0);
      if (scenario === 'failed') expect(events.at(-1)).toMatchObject({ outcome: 'failure', reason: 'storage_error' });
      expect(JSON.stringify(events)).not.toMatch(/private|secret|token|www\.nodeseek/);
    }
  );
});
