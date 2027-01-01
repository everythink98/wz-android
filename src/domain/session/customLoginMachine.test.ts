import { describe, expect, it } from 'vitest';
import type { UserIdentity } from '@/domain/forum/models';
import type { AccountReconcileResult } from './sessionContracts';
import type { AccountSessionSnapshot } from './siteSessionState';
import {
  createCustomLoginState,
  createInitialAuthBaseline,
  createUnknownAuthBaseline,
  evaluateLoginOutcome,
  formatLoginOutcomeNotice,
  normalizeInitialAuthBaseline,
  reduceCustomLoginState,
  type CustomLoginSite,
  type CustomLoginState,
  type InitialAuthBaseline
} from './customLoginMachine';
import { testAccountSnapshot, createLoggedInSession } from '../../../tests/helpers/accountSessions';

function anonymousBaseline(site: CustomLoginSite): InitialAuthBaseline {
  return { site, status: 'anonymous', identityTrust: 'none', identityKey: `${site}:anonymous` };
}

function confirmedBaseline(site: CustomLoginSite, userId: string): InitialAuthBaseline {
  return { site, status: 'logged-in', identityTrust: 'confirmed', identityKey: `${site}:${userId}`, userId };
}

function preparedAccountForm(sessionId: string, baseline: InitialAuthBaseline) {
  const initial = createCustomLoginState({ sessionId, site: baseline.site, entryMode: 'account', baseline });
  return reduceCustomLoginState(initial, { type: 'prepare-ready', sessionId });
}

function completeInlineCaptcha(form: CustomLoginState) {
  return reduceCustomLoginState(form, {
    type: 'inline-captcha-ready',
    sessionId: form.sessionId,
    inlineGeneration: form.inlineCaptchaGeneration,
    captcha: { provider: 'turnstile', token: 'inline', obtainedAt: 1000 }
  });
}

function submitLoginForm(site: CustomLoginSite, ids: { sessionId: string; attemptId: string }) {
  const form = preparedAccountForm(ids.sessionId, anonymousBaseline(site));
  const submit = {
    type: 'submit-form' as const,
    sessionId: ids.sessionId,
    nextAttemptId: ids.attemptId,
    enteredAccount: 'alice'
  };
  if (site !== 'linuxdo') return reduceCustomLoginState(completeInlineCaptcha(form), submit);
  const popup = reduceCustomLoginState(form, submit);
  return reduceCustomLoginState(popup, {
    type: 'captcha-popup-succeeded',
    ...ids,
    captchaPayload: { provider: 'hcaptcha', token: 'popup', obtainedAt: 1000 }
  });
}

function makeUser(site: CustomLoginSite, id: string, username: string): UserIdentity {
  return {
    source: site,
    id,
    username,
    displayName: username,
    url: `https://example.invalid/${site}/${id}`
  };
}

function makeLoggedInReconcile(
  site: CustomLoginSite,
  user: UserIdentity,
  status: 'same' | 'changed' = 'changed'
): AccountReconcileResult {
  return {
    status,
    session: createLoggedInSession(site, { cookieSummary: ['_t'], currentUser: user })
  };
}

describe('customLoginMachine baseline & outcome evaluation', () => {
  it('keeps a NodeSeek email receipt distinct from a proven account change or a conflicting receipt', () => {
    const current = makeLoggedInReconcile('nodeseek', makeUser('nodeseek', '7', 'alice'), 'same');
    const receipt = { kind: 'credential-submit', site: 'nodeseek', enteredAccount: 'address@example.org' } as const;
    const previous = confirmedBaseline('nodeseek', '8');
    expect(evaluateLoginOutcome(previous, receipt, current).kind).toBe('confirmed-switch');
    expect(evaluateLoginOutcome(anonymousBaseline('nodeseek'), receipt, current).kind).toBe('confirmed-login');
    expect(evaluateLoginOutcome(createUnknownAuthBaseline('nodeseek'), receipt, current).kind).toBe(
      'choose-current-account'
    );
    expect(evaluateLoginOutcome(previous, { ...receipt, userId: '8' }, current, { approvedUserId: '7' })).toMatchObject(
      {
        confirmed: false,
        reason: 'credential-receipt-mismatch'
      }
    );
  });

  it('rejects a Yaohuo receipt for a different account from either trusted baseline', () => {
    const actual = makeUser('yaohuo', '3', 'gamma');
    const receipt = { kind: 'credential-submit', site: 'yaohuo', userId: '2', username: 'beta' } as const;
    const anon = createInitialAuthBaseline({ site: 'yaohuo', status: 'anonymous', identityTrust: 'none' });
    const previous = createInitialAuthBaseline({
      site: 'yaohuo',
      status: 'logged-in',
      identityTrust: 'confirmed',
      currentUser: makeUser('yaohuo', '1', 'alpha')
    });
    for (const baseline of [anon, previous]) {
      expect(evaluateLoginOutcome(baseline, receipt, makeLoggedInReconcile('yaohuo', actual))).toMatchObject({
        kind: 'unconfirmed',
        confirmed: false,
        reason: 'credential-receipt-mismatch'
      });
      expect(
        evaluateLoginOutcome(baseline, receipt, makeLoggedInReconcile('yaohuo', makeUser('yaohuo', '2', 'beta')))
          .confirmed
      ).toBe(true);
    }
  });

  it('freezes non-sensitive InitialAuthBaseline and downgrades handoffPending to unknown', () => {
    const alice = makeUser('linuxdo', '101', 'alice');
    const confirmedSnapshot: AccountSessionSnapshot = testAccountSnapshot('linuxdo', 'confirmed', {
      status: 'logged-in',
      cookieSummary: ['_t', '_rt'],
      currentUser: alice
    });
    expect(createInitialAuthBaseline(confirmedSnapshot)).toEqual({
      site: 'linuxdo',
      status: 'logged-in',
      identityTrust: 'confirmed',
      identityKey: 'linuxdo:101',
      userId: '101'
    });

    const pendingSnapshot: AccountSessionSnapshot = {
      ...confirmedSnapshot,
      handoffPending: true
    };
    expect(createInitialAuthBaseline(pendingSnapshot)).toEqual({
      site: 'linuxdo',
      status: 'logged-in',
      identityTrust: 'unknown',
      identityKey: 'linuxdo:101',
      userId: '101'
    });

    const anonSnapshot: AccountSessionSnapshot = testAccountSnapshot('nodeseek', 'none');
    expect(createInitialAuthBaseline(anonSnapshot)).toEqual({
      site: 'nodeseek',
      status: 'anonymous',
      identityTrust: 'none',
      identityKey: 'nodeseek:anonymous'
    });
  });

  it('validates and normalizes persisted InitialAuthBaseline for cold-start OTP recovery', () => {
    const valid = {
      site: 'linuxdo',
      status: 'logged-in',
      identityTrust: 'confirmed',
      identityKey: 'linuxdo:77',
      userId: '77'
    };
    expect(normalizeInitialAuthBaseline({ ...valid, username: 'bob' }, 'linuxdo')).toEqual(valid);
    expect(normalizeInitialAuthBaseline(valid, 'nodeseek')).toBeNull();
    expect(normalizeInitialAuthBaseline({ ...valid, identityKey: 'linuxdo:999' }, 'linuxdo')).toBeNull();
    expect(
      normalizeInitialAuthBaseline(
        { site: 'linuxdo', status: 'anonymous', identityTrust: 'confirmed', identityKey: 'linuxdo:anonymous' },
        'linuxdo'
      )
    ).toEqual({
      site: 'linuxdo',
      status: 'anonymous',
      identityTrust: 'unknown',
      identityKey: 'linuxdo:anonymous'
    });
  });

  it('returns still-previous-account when switching A -> B fails uncertainly or via otp-redirected and still reads A', () => {
    const baselineA = confirmedBaseline('linuxdo', '1');
    const userA = makeUser('linuxdo', '1', 'alice');

    for (const receipt of [
      { kind: 'uncertain', site: 'linuxdo', reason: 'timeout' } as const,
      { kind: 'otp-redirected', site: 'linuxdo' } as const,
      { kind: 'credential-submit', site: 'linuxdo', enteredAccount: 'bob' } as const,
      null
    ]) {
      const outcome = evaluateLoginOutcome(baselineA, receipt, makeLoggedInReconcile('linuxdo', userA, 'same'));
      expect(outcome).toEqual({
        kind: 'still-previous-account',
        confirmed: false,
        actualUser: userA
      });
      expect(formatLoginOutcomeNotice(outcome)?.message).toContain('@alice');
    }
  });

  // The runtime uses a username as the identity even when the login receipt carries a numeric id.
  it.each([
    ['7', 'charlie', '7', 'Charlie', true],
    ['alice', 'alice', '7', 'Alice', true],
    ['alice', 'alice', '7', 'bob', false],
    ['7', 'charlie', '99', 'charlie', false]
  ] as const)('matches linux.do identity %s (%s) against receipt %s (%s)', (id, name, userId, username, matches) => {
    const actualUser = makeUser('linuxdo', id, name);
    const outcome = evaluateLoginOutcome(
      confirmedBaseline('linuxdo', id),
      { kind: 'discourse-session', site: 'linuxdo', userId, username },
      makeLoggedInReconcile('linuxdo', actualUser, 'same')
    );
    expect(outcome).toMatchObject(
      matches
        ? { kind: 'confirmed-reauth', confirmed: true, actualUser }
        : { kind: 'unconfirmed', confirmed: false, reason: 'discourse-session-mismatch', actualUser }
    );
  });

  it('returns ambiguous-baseline-account when baseline is missing or unknown and receipt is otp-redirected or uncertain', () => {
    const bob = makeUser('linuxdo', '2', 'bob');
    const unknownBaseline = createUnknownAuthBaseline('linuxdo');

    for (const baseline of [unknownBaseline, null, undefined]) {
      for (const receipt of [
        { kind: 'otp-redirected', site: 'linuxdo' } as const,
        { kind: 'uncertain', site: 'linuxdo', reason: 'network' } as const
      ]) {
        const outcome = evaluateLoginOutcome(baseline, receipt, makeLoggedInReconcile('linuxdo', bob, 'changed'));
        expect(outcome).toEqual({
          kind: 'ambiguous-baseline-account',
          confirmed: false,
          actualUser: bob
        });
        expect(formatLoginOutcomeNotice(outcome)?.message).toContain('@bob');
      }
    }

    // Matching discourse-session receipt auto-confirms even when baseline is unknown
    expect(
      evaluateLoginOutcome(
        unknownBaseline,
        { kind: 'discourse-session', site: 'linuxdo', userId: '2', username: 'bob' },
        makeLoggedInReconcile('linuxdo', bob, 'same')
      )
    ).toEqual({
      kind: 'confirmed-login',
      confirmed: true,
      actualUser: bob
    });
  });

  it('handles confirmed-login from logged-out baseline, discourse-session mismatch, still-logged-out, and unknown/stale reconcile', () => {
    const loggedOutBaseline = anonymousBaseline('linuxdo');
    const alice = makeUser('linuxdo', '10', 'alice');

    expect(
      evaluateLoginOutcome(
        loggedOutBaseline,
        { kind: 'otp-redirected', site: 'linuxdo' },
        makeLoggedInReconcile('linuxdo', alice, 'changed')
      )
    ).toEqual({ kind: 'confirmed-login', confirmed: true, actualUser: alice });

    // Mismatched discourse-session receipt is unconfirmed while still exposing actual read account
    expect(
      evaluateLoginOutcome(
        loggedOutBaseline,
        { kind: 'discourse-session', site: 'linuxdo', userId: '99', username: 'other' },
        makeLoggedInReconcile('linuxdo', alice, 'changed')
      )
    ).toEqual({
      kind: 'unconfirmed',
      confirmed: false,
      actualUser: alice,
      reason: 'discourse-session-mismatch'
    });

    expect(
      evaluateLoginOutcome(loggedOutBaseline, null, {
        status: 'anonymous',
        session: { site: 'linuxdo', status: 'anonymous', cookieSummary: [], isVerifying: false }
      })
    ).toEqual({ kind: 'still-logged-out', confirmed: false });

    expect(evaluateLoginOutcome(loggedOutBaseline, null, { status: 'stale' })).toEqual({
      kind: 'unconfirmed',
      confirmed: false,
      reason: 'stale'
    });
    expect(
      evaluateLoginOutcome(loggedOutBaseline, null, {
        status: 'unknown',
        error: '网络超时',
        errorInfo: { message: '网络超时', kind: 'ordinary' }
      })
    ).toEqual({
      kind: 'unconfirmed',
      confirmed: false,
      reason: '网络超时'
    });
  });
});

describe('customLoginMachine explicit transitions & guards', () => {
  it.each(['account', 'fill'] as const)('keeps the %s login blocked after a preparation failure', (entryMode) => {
    const sessionId = 'initial';
    const initial = createCustomLoginState({
      sessionId,
      site: 'linuxdo',
      entryMode,
      baseline: createUnknownAuthBaseline('linuxdo')
    });
    const ready = { type: 'prepare-ready' as const, sessionId };
    const open = { type: 'open-site-login-webview' as const, sessionId, nextAttemptId: 'web' };
    expect(reduceCustomLoginState(initial, open)).toBe(initial);
    const failed = reduceCustomLoginState(initial, { type: 'prepare-failed', sessionId, message: '交接未完成' });
    expect(failed).toMatchObject({ phase: 'preparing', preparationError: '交接未完成' });
    expect(reduceCustomLoginState(failed, ready)).toBe(failed);
    expect(reduceCustomLoginState(failed, open)).toBe(failed);
    const form = reduceCustomLoginState(initial, ready);
    expect(form.phase).toBe('custom_form');
    expect(reduceCustomLoginState(form, open).phase).toBe('site_login_webview');
  });

  it('ignores stale cold-start OTP callbacks and confirms only the approved ambiguous account', () => {
    let coldState = createCustomLoginState({
      sessionId: 'cold-1',
      site: 'linuxdo',
      entryMode: 'cold-start-otp',
      attemptId: 'cold-att-1',
      baseline: createUnknownAuthBaseline('linuxdo')
    });
    expect(coldState.phase).toBe('browser_otp_prepare');
    expect(reduceCustomLoginState(coldState, { type: 'prepare-ready', sessionId: 'cold-1' })).toBe(coldState);
    expect(
      reduceCustomLoginState(coldState, { type: 'browser-otp-prepare-ready', sessionId: 'cold-1', attemptId: 'stale' })
    ).toBe(coldState);
    coldState = reduceCustomLoginState(coldState, {
      type: 'browser-otp-prepare-ready',
      sessionId: 'cold-1',
      attemptId: 'cold-att-1'
    });
    expect(coldState.phase).toBe('browser_otp_redeem');

    expect(
      reduceCustomLoginState(coldState, { type: 'browser-otp-redirected', sessionId: 'other', attemptId: 'cold-att-1' })
    ).toBe(coldState);
    expect(
      reduceCustomLoginState(coldState, { type: 'browser-otp-redirected', sessionId: 'cold-1', attemptId: 'stale-att' })
    ).toBe(coldState);

    // Uncertain OTP skips session_init -> verifying directly
    coldState = reduceCustomLoginState(coldState, {
      type: 'browser-otp-uncertain',
      sessionId: 'cold-1',
      attemptId: 'cold-att-1',
      reason: 'network-error'
    });
    expect(coldState.phase).toBe('verifying');

    const bob = makeUser('linuxdo', '2', 'bob');
    coldState = reduceCustomLoginState(coldState, {
      type: 'verify-resolved',
      sessionId: 'cold-1',
      attemptId: 'cold-att-1',
      reconciled: makeLoggedInReconcile('linuxdo', bob, 'changed')
    });
    expect(coldState.phase).toBe('custom_form');
    expect(coldState.lastOutcome?.kind).toBe('ambiguous-baseline-account');
    expect(coldState.notice?.message).toContain('@bob');

    const approval = { sessionId: 'cold-1', attemptId: 'approval-check' };
    coldState = reduceCustomLoginState(coldState, {
      type: 'confirm-ambiguous-account',
      sessionId: approval.sessionId,
      nextAttemptId: approval.attemptId
    });
    expect(coldState.phase).toBe('verifying');
    const verifyApprovedAccount = { type: 'verify-resolved' as const, ...approval };
    const carol = makeUser('linuxdo', '3', 'carol');
    expect(
      reduceCustomLoginState(coldState, {
        ...verifyApprovedAccount,
        reconciled: makeLoggedInReconcile('linuxdo', carol)
      })
    ).toMatchObject({ phase: 'custom_form', lastOutcome: { kind: 'ambiguous-baseline-account', actualUser: carol } });
    coldState = reduceCustomLoginState(coldState, {
      ...verifyApprovedAccount,
      reconciled: makeLoggedInReconcile('linuxdo', bob)
    });
    expect(coldState.phase).toBe('confirmed');
    if (coldState.phase === 'confirmed') expect(coldState.confirmedUser).toEqual(bob);
  });

  it('enforces the original send deadline when a password submission redirects back to email', () => {
    const sessionId = 'ns-redirect';
    const enteredAccount = 'reader@example.org';
    const initial = preparedAccountForm(sessionId, anonymousBaseline('nodeseek'));
    const email = reduceCustomLoginState(initial, { type: 'open-email-login', sessionId, enteredAccount, now: 500 });
    const send = { type: 'submit-email', action: 'email-send', sessionId, nextAttemptId: 'first', now: 1000 } as const;
    const sent = reduceCustomLoginState(completeInlineCaptcha(email), send);
    const delivered = reduceCustomLoginState(sent, {
      type: 'stage2-email-delivery',
      sessionId,
      attemptId: send.nextAttemptId,
      delivery: 'sent',
      now: 2000
    });
    const password = reduceCustomLoginState(delivered, { type: 'email-back-to-form', sessionId });
    const submitted = reduceCustomLoginState(completeInlineCaptcha(password), {
      type: 'submit-form',
      sessionId,
      nextAttemptId: 'password',
      enteredAccount
    });
    const redirected = reduceCustomLoginState(submitted, {
      type: 'stage2-require-email',
      sessionId,
      attemptId: 'password',
      email: enteredAccount
    });
    expect(redirected.phase).toBe('email_form');
    const ready = completeInlineCaptcha(redirected);
    const retry = { ...send, nextAttemptId: 'second' };
    expect(reduceCustomLoginState(ready, { ...retry, now: 61_999 })).toBe(ready);
    expect(reduceCustomLoginState(ready, { ...retry, now: 62_000 })).toMatchObject({
      phase: 'clean_submit_stage2',
      submitKind: 'email-send'
    });
  });

  it('keeps the active NodeSeek email form when a code submission cannot confirm a login', () => {
    const sessionId = 'ns-email';
    const password = { sessionId, attemptId: 'password' };
    const submitted = submitLoginForm('nodeseek', password);
    expect(reduceCustomLoginState(submitted, { type: 'stage2-require-email', sessionId, attemptId: 'stale' })).toBe(
      submitted
    );
    const form = reduceCustomLoginState(submitted, { type: 'stage2-require-email', ...password });
    expect(form).toMatchObject({ phase: 'email_form', enteredAccount: '', inlineCaptcha: null });
    const enteredAccount = 'reader@example.org';
    const edited = reduceCustomLoginState(form, { type: 'edit-email', sessionId, enteredAccount });
    const login = { sessionId, attemptId: 'code' };
    const entering = reduceCustomLoginState(edited, {
      type: 'submit-email',
      sessionId,
      nextAttemptId: login.attemptId,
      action: 'email-login',
      now: 1000
    });
    const verifying = reduceCustomLoginState(entering, {
      type: 'stage2-submit-completed',
      ...login,
      receipt: { kind: 'uncertain', site: 'nodeseek', reason: 'timeout' }
    });
    expect(verifying.phase).toBe('verifying');
    const retry = reduceCustomLoginState(verifying, {
      type: 'verify-resolved',
      ...login,
      reconciled: { status: 'anonymous', session: testAccountSnapshot('nodeseek', 'none') }
    });
    expect(retry).toMatchObject({ phase: 'email_form', enteredAccount, inlineCaptcha: null });
    expect(retry.notice?.message).toBeTruthy();
  });

  it('uses the selected two-factor method and ignores a successful receipt after cancellation', () => {
    const ids = { sessionId: 'ld-2', attemptId: 'ld-att-1' };
    const submitted = submitLoginForm('linuxdo', ids);
    let ld2fa = reduceCustomLoginState(submitted, {
      type: 'stage2-require-2fa',
      ...ids,
      challenge: { site: 'linuxdo', enteredAccount: 'alice', availableMethods: [1, 2], defaultMethod: 1 }
    });
    expect(ld2fa.phase).toBe('two_factor');
    ld2fa = reduceCustomLoginState(ld2fa, { type: 'select-two-factor-method', sessionId: 'ld-2', method: 2 });
    if (ld2fa.phase === 'two_factor') expect(ld2fa.selectedMethod).toBe(2);
    ld2fa = reduceCustomLoginState(ld2fa, { type: 'submit-two-factor', sessionId: 'ld-2', nextAttemptId: 'ld-att-2' });
    expect(ld2fa.phase).toBe('clean_submit_stage2');
    if (ld2fa.phase === 'clean_submit_stage2') {
      expect(ld2fa.submitKind).toBe('two-factor');
      expect(ld2fa.selectedSecondFactorMethod).toBe(2);
    }

    const cancelled = reduceCustomLoginState(ld2fa, { type: 'cancel', sessionId: 'ld-2' });
    expect(cancelled.phase).toBe('cancelled');
    expect(
      reduceCustomLoginState(cancelled, {
        type: 'stage2-discourse-session-ok',
        sessionId: 'ld-2',
        attemptId: 'ld-att-2',
        receipt: { kind: 'discourse-session', site: 'linuxdo', userId: '1', username: 'alice' }
      })
    ).toBe(cancelled);
  });

  it('reopens browser OTP with a fresh attempt and supports switching to GitHub or cancelling', () => {
    let otp = preparedAccountForm('otp-2', anonymousBaseline('linuxdo'));
    otp = reduceCustomLoginState(otp, {
      type: 'start-browser-otp',
      sessionId: 'otp-2',
      nextAttemptId: 'w-1',
      proxyEnabled: false
    });
    const first = { sessionId: 'otp-2', attemptId: 'w-1' };
    const second = { sessionId: 'otp-2', attemptId: 'w-2' };
    const reopening = reduceCustomLoginState(otp, { type: 'browser-otp-reopen-started', ...first });
    const claimed = { type: 'browser-otp-claimed' as const, restoredBaseline: otp.baseline };
    expect(reduceCustomLoginState(reopening, { ...claimed, ...first })).toBe(reopening);
    expect(reduceCustomLoginState(reopening, { ...claimed, ...second })).toBe(reopening);
    expect(reduceCustomLoginState(reopening, { type: 'browser-otp-cancel-wait', sessionId: 'otp-2' }).phase).toBe(
      'custom_form'
    );
    const reopened = { type: 'browser-otp-reopen', ...first, nextAttemptId: second.attemptId } as const;
    expect(reduceCustomLoginState(reopening, { ...reopened, attemptId: 'stale' })).toBe(reopening);
    otp = reduceCustomLoginState(reopening, reopened);
    expect(otp.attemptId).toBe('w-2');
    expect(reduceCustomLoginState(otp, { ...claimed, ...first })).toBe(otp);
    expect(reduceCustomLoginState(otp, { ...claimed, ...second }).phase).toBe('browser_otp_prepare');
    expect(
      reduceCustomLoginState(otp, { type: 'browser-otp-switch-github', sessionId: 'otp-2', nextAttemptId: 'gh-2' })
        .phase
    ).toBe('github_oauth');
    expect(reduceCustomLoginState(otp, { type: 'browser-otp-cancel-wait', sessionId: 'otp-2' }).phase).toBe(
      'custom_form'
    );
  });
});
