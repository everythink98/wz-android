import { describe, expect, it } from 'vitest';
import type { UserIdentity } from '@/domain/forum/models';
import type { AccountReconcileResult } from './sessionContracts';
import type { AccountSessionSnapshot } from './siteSessionState';
import {
  canSubmitCustomLoginForm,
  createCustomLoginState,
  createInitialAuthBaseline,
  createUnknownAuthBaseline,
  evaluateLoginOutcome,
  formatLoginOutcomeNotice,
  getCustomLoginInlineProvider,
  getCustomLoginPopupProvider,
  getCustomLoginPrimaryButtonLabel,
  isCustomLoginAttemptCurrent,
  normalizeInitialAuthBaseline,
  reduceCustomLoginState,
  type CustomLoginEvent,
  type CustomLoginSite,
  type InitialAuthBaseline,
  type LoginSubmissionReceipt
} from './customLoginMachine';
import { testAccountSnapshot, createLoggedInSession } from '../../../tests/helpers/accountSessions';

function anonymousBaseline(site: CustomLoginSite): InitialAuthBaseline {
  return { site, status: 'anonymous', identityTrust: 'none', identityKey: `${site}:anonymous` };
}

function confirmedBaseline(site: CustomLoginSite, userId: string, username: string): InitialAuthBaseline {
  return { site, status: 'logged-in', identityTrust: 'confirmed', identityKey: `${site}:${userId}`, userId, username };
}

function preparedAccountForm(sessionId: string, baseline: InitialAuthBaseline) {
  const initial = createCustomLoginState({ sessionId, site: baseline.site, entryMode: 'account', baseline });
  return reduceCustomLoginState(initial, { type: 'prepare-ready', sessionId });
}

function submitLoginForm(site: CustomLoginSite, ids: { sessionId: string; attemptId: string }) {
  const form = preparedAccountForm(ids.sessionId, anonymousBaseline(site));
  const submit = { type: 'submit-form' as const, ...ids, enteredAccount: 'alice' };
  if (site !== 'linuxdo') {
    const ready = reduceCustomLoginState(form, {
      type: 'inline-captcha-ready',
      sessionId: ids.sessionId,
      inlineGeneration: form.inlineCaptchaGeneration,
      captcha: { provider: 'turnstile', token: 'inline', obtainedAt: 1000 }
    });
    return reduceCustomLoginState(ready, submit);
  }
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
  status: 'same' | 'changed' | 'anonymous' = 'changed'
): AccountReconcileResult {
  return {
    status,
    session: createLoggedInSession(site, { cookieSummary: ['_t'], currentUser: user })
  };
}

describe('customLoginMachine baseline & outcome evaluation', () => {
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
  it.each(['nodeseek', 'yaohuo'] as const)(
    'clears the %s account confirmation when its login page navigates',
    (site) => {
      const ids = { sessionId: 'legacy', attemptId: 'inspect-account' };
      const form = preparedAccountForm(ids.sessionId, createUnknownAuthBaseline(site));
      const webView = reduceCustomLoginState(form, { ...ids, type: 'open-site-login-webview' });
      const verifying = reduceCustomLoginState(webView, {
        ...ids,
        type: 'site-login-webview-login-detected',
        needsSessionInit: false
      });
      const candidate = reduceCustomLoginState(verifying, {
        ...ids,
        type: 'verify-resolved',
        reconciled: makeLoggedInReconcile(site, makeUser(site, '7', 'alice'))
      });
      expect(candidate).toMatchObject({
        phase: 'site_login_webview',
        lastOutcome: { kind: 'ambiguous-baseline-account' }
      });

      const navigated = { ...ids, type: 'login-webview-session', status: 'navigated' } as const;
      expect(reduceCustomLoginState(candidate, { ...navigated, attemptId: 'obsolete' })).toBe(candidate);
      expect(reduceCustomLoginState(candidate, navigated)).toMatchObject({
        phase: 'site_login_webview',
        lastOutcome: null,
        lastReceipt: null,
        notice: null
      });
    }
  );

  it.each(['credentials', 'browser OTP'] as const)(
    'initializes a pending LinuxDo session before confirming an uncertain %s submission',
    (method) => {
      const ids = { sessionId: 'linuxdo-retry', attemptId: 'retry' };
      const site = 'linuxdo';
      const initial = createCustomLoginState({
        site,
        sessionId: ids.sessionId,
        entryMode: 'account',
        baseline: anonymousBaseline(site),
        linuxDoInitialization: 'pending'
      });
      const form = reduceCustomLoginState(initial, { type: 'prepare-ready', sessionId: ids.sessionId });
      const events: CustomLoginEvent[] =
        method === 'credentials'
          ? [
              { ...ids, type: 'submit-form', enteredAccount: 'alice' },
              {
                ...ids,
                type: 'captcha-popup-succeeded',
                captchaPayload: { provider: 'hcaptcha', token: 'hc-tok', obtainedAt: 1000 }
              },
              { ...ids, type: 'stage2-submit-completed', receipt: { kind: 'uncertain', site, reason: 'network-error' } }
            ]
          : [
              { ...ids, type: 'start-browser-otp', proxyEnabled: false },
              { ...ids, type: 'browser-otp-claimed', restoredBaseline: initial.baseline },
              { ...ids, type: 'browser-otp-prepare-ready' },
              { ...ids, type: 'browser-otp-uncertain', reason: 'network-error' }
            ];
      const initializing = events.reduce(reduceCustomLoginState, form);
      const verified = {
        ...ids,
        type: 'verify-resolved',
        reconciled: makeLoggedInReconcile(site, makeUser(site, '7', 'alice'))
      } as const;

      expect(initializing.phase).toBe('session_init');
      expect(reduceCustomLoginState(initializing, verified)).toBe(initializing);
      const verifying = reduceCustomLoginState(initializing, { ...ids, type: 'session-init-completed' });
      expect(reduceCustomLoginState(verifying, verified).phase).toBe('confirmed');
    }
  );

  it.each(['linuxdo', 'nodeseek', 'yaohuo'] as const)(
    'retries only the identity read after a submitted %s login',
    (site) => {
      const ids = { sessionId: 'session', attemptId: 'submitted' };
      const submitted = reduceCustomLoginState(submitLoginForm(site, ids), { type: 'stage2-dispatched', ...ids });
      const receipt = { kind: 'uncertain' as const, site, enteredAccount: 'alice', reason: 'network-error' };
      const verifying = reduceCustomLoginState(submitted, {
        type: 'stage2-submit-completed',
        ...ids,
        receipt
      });
      const pending = reduceCustomLoginState(verifying, {
        type: 'verify-resolved',
        ...ids,
        reconciled: { status: 'unknown', error: 'timeout', errorInfo: { kind: 'ordinary', message: 'timeout' } }
      });
      expect(pending.phase).toBe('confirmation_pending');
      expect(reduceCustomLoginState(pending, { type: 'retry-confirmation', ...ids, attemptId: 'obsolete' })).toBe(
        pending
      );
      const retry = reduceCustomLoginState(pending, { type: 'retry-confirmation', ...ids });
      expect(retry).toMatchObject({ phase: 'verifying', pendingReceipt: receipt });
      const done = reduceCustomLoginState(retry, {
        type: 'verify-resolved',
        ...ids,
        reconciled: makeLoggedInReconcile(site, makeUser(site, '7', 'alice'))
      });
      expect(done.phase).toBe('confirmed');
    }
  );

  it.each(['initialization', 'verification'] as const)(
    'does not offer the same verification challenge after a failed %s retry',
    (failedPhase) => {
      const site = 'linuxdo';
      const ids = { sessionId: 'challenge', attemptId: 'one' };
      const verifying = reduceCustomLoginState(submitLoginForm(site, ids), {
        ...ids,
        type: 'stage2-submit-completed',
        receipt: { kind: 'uncertain', site, reason: 'network-error' }
      });
      const blocked = {
        ...ids,
        type: 'verify-resolved' as const,
        reconciled: {
          status: 'unknown' as const,
          error: 'CF',
          errorInfo: { kind: 'verification-required' as const, message: 'CF' }
        }
      };
      const challenge = reduceCustomLoginState(verifying, blocked);
      expect(challenge).toMatchObject({ phase: 'session_init', challengeVisible: true });
      const cleared = reduceCustomLoginState(challenge, { ...ids, type: 'session-init-challenge-cleared' });
      const pending =
        failedPhase === 'initialization'
          ? reduceCustomLoginState(cleared, { ...ids, type: 'session-init-failed', message: 'timeout' })
          : reduceCustomLoginState(
              reduceCustomLoginState(cleared, { ...ids, type: 'session-init-completed' }),
              blocked
            );
      expect(pending.phase).toBe('confirmation_pending');
      const retry = reduceCustomLoginState(pending, { ...ids, type: 'retry-confirmation' });
      const recheck =
        retry.phase === 'session_init'
          ? reduceCustomLoginState(retry, { ...ids, type: 'session-init-completed' })
          : retry;
      expect(recheck.phase).toBe('verifying');
      expect(reduceCustomLoginState(recheck, blocked).phase).toBe('confirmation_pending');
    }
  );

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
      userId: '101',
      username: 'alice'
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
      userId: '101',
      username: 'alice'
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
      userId: '77',
      username: 'bob'
    };
    expect(normalizeInitialAuthBaseline(valid, 'linuxdo')).toEqual(valid);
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

  it('ignores reconciled.status same vs changed and confirms switch A -> B when cache already wrote B (Section 8.2 #5)', () => {
    const baselineA = confirmedBaseline('linuxdo', '1', 'alice');
    const userB = makeUser('linuxdo', '2', 'bob');
    const otpReceipt: LoginSubmissionReceipt = { kind: 'otp-redirected', site: 'linuxdo' };

    const whenSame = evaluateLoginOutcome(baselineA, otpReceipt, makeLoggedInReconcile('linuxdo', userB, 'same'));
    const whenChanged = evaluateLoginOutcome(baselineA, otpReceipt, makeLoggedInReconcile('linuxdo', userB, 'changed'));

    expect(whenSame).toEqual({
      kind: 'confirmed-switch',
      confirmed: true,
      actualUser: userB,
      previousUserId: '1',
      previousUsername: 'alice'
    });
    expect(whenChanged).toEqual(whenSame);
  });

  it('returns still-previous-account when switching A -> B fails uncertainly or via otp-redirected and still reads A', () => {
    const baselineA = confirmedBaseline('linuxdo', '1', 'alice');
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
        actualUser: userA,
        previousUserId: '1',
        previousUsername: 'alice'
      });
      expect(formatLoginOutcomeNotice(outcome)?.message).toContain('@alice');
    }
  });

  it.each(['ALICE', '42'])('confirms a Yaohuo reauthentication by %s', (enteredAccount) => {
    const actualUser = makeUser('yaohuo', '42', 'alice');
    const outcome = evaluateLoginOutcome(
      confirmedBaseline('yaohuo', '42', 'alice'),
      { kind: 'credential-submit', site: 'yaohuo', enteredAccount },
      makeLoggedInReconcile('yaohuo', actualUser, 'same')
    );
    expect(outcome).toMatchObject({ kind: 'confirmed-reauth', confirmed: true, actualUser });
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
      confirmedBaseline('linuxdo', id, name),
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
  it('enforces LIVE-ACCOUNT-02: inline Turnstile ready never auto-submits without explicit submit-form', () => {
    let state = preparedAccountForm('s1', anonymousBaseline('nodeseek'));
    expect(state.phase).toBe('custom_form');
    expect(canSubmitCustomLoginForm(state)).toBe(false);
    expect(getCustomLoginInlineProvider('nodeseek', state.yaohuoEngine)).toBe('turnstile');
    expect(getCustomLoginPopupProvider('nodeseek', state.yaohuoEngine)).toBeNull();

    // Attempt to submit before Turnstile is ready stays in custom_form
    const blockedSubmit = reduceCustomLoginState(state, {
      type: 'submit-form',
      sessionId: 's1',
      attemptId: 'att-0',
      enteredAccount: 'alice'
    });
    expect(blockedSubmit.phase).toBe('custom_form');
    expect(blockedSubmit.notice?.tone).toBe('warning');

    state = reduceCustomLoginState(state, {
      type: 'inline-captcha-invalidated',
      sessionId: 's1',
      notice: { tone: 'warning', message: '人机验证加载超时' }
    });
    // The user must still submit the form after Turnstile completes.
    state = reduceCustomLoginState(state, {
      type: 'inline-captcha-ready',
      sessionId: 's1',
      inlineGeneration: state.inlineCaptchaGeneration,
      captcha: { provider: 'turnstile', token: 'cf-token-1', obtainedAt: 1000 }
    });
    expect(state.phase).toBe('custom_form');
    expect(state.notice).toBeNull();
    if (state.phase === 'custom_form') expect(state.inlineCaptcha?.token).toBe('cf-token-1');
    expect(canSubmitCustomLoginForm(state)).toBe(true);

    const previousGen = state.inlineCaptchaGeneration;
    state = reduceCustomLoginState(state, {
      type: 'submit-form',
      sessionId: 's1',
      attemptId: 'att-1',
      enteredAccount: 'alice'
    });
    expect(state.phase).toBe('clean_submit_stage2');
    expect(state.inlineCaptchaGeneration).toBe(previousGen + 1);
    expect(getCustomLoginPrimaryButtonLabel(state)).toBe('已取得验证参数，正在等待站点确认…');
    expect(isCustomLoginAttemptCurrent(state, 's1', 'att-1')).toBe(true);
    expect(isCustomLoginAttemptCurrent(state, 's1', 'att-stale')).toBe(false);
  });

  it('resets inline Turnstile when switching Yaohuo engine and drives Aliyun V3 popup -> Stage 2 -> verifying -> confirmed', () => {
    let state = preparedAccountForm('y1', anonymousBaseline('yaohuo'));
    const ids = { sessionId: 'y1', attemptId: 'att-ali-1' };

    state = reduceCustomLoginState(state, {
      type: 'inline-captcha-ready',
      sessionId: 'y1',
      inlineGeneration: state.inlineCaptchaGeneration,
      captcha: { provider: 'turnstile', token: 'yh-cf-1', obtainedAt: 1000 }
    });
    expect(state.phase).toBe('custom_form');
    expect(canSubmitCustomLoginForm(state)).toBe(true);

    const oldGen = state.inlineCaptchaGeneration;
    state = reduceCustomLoginState(state, { type: 'select-yaohuo-engine', sessionId: 'y1', engine: 'aliyun' });
    expect(state.phase).toBe('custom_form');
    expect(state.yaohuoEngine).toBe('aliyun');
    expect(state.inlineCaptchaGeneration).toBe(oldGen + 1);
    if (state.phase === 'custom_form') expect(state.inlineCaptcha).toBeNull();
    expect(getCustomLoginPopupProvider('yaohuo', state.yaohuoEngine)).toBe('aliyun');

    const afterStaleInline = reduceCustomLoginState(state, {
      type: 'inline-captcha-ready',
      sessionId: 'y1',
      inlineGeneration: oldGen,
      captcha: { provider: 'turnstile', token: 'stale', obtainedAt: 2000 }
    });
    expect(afterStaleInline).toBe(state);

    state = reduceCustomLoginState(state, {
      type: 'submit-form',
      ...ids,
      enteredAccount: '42'
    });
    expect(state.phase).toBe('captcha_popup_stage1');
    if (state.phase === 'captcha_popup_stage1') expect(state.provider).toBe('aliyun');

    const dismissed = reduceCustomLoginState(state, {
      type: 'captcha-popup-dismissed',
      ...ids
    });
    expect(dismissed.phase).toBe('custom_form');
    expect(dismissed.notice).toBeNull();

    // Aliyun success -> clean_submit_stage2 with waiting label
    state = reduceCustomLoginState(state, {
      type: 'captcha-popup-succeeded',
      ...ids,
      captchaPayload: { provider: 'aliyun', captchaVerifyParam: '{"sig":"ok"}', obtainedAt: 3000 }
    });
    expect(state.phase).toBe('clean_submit_stage2');
    expect(getCustomLoginPrimaryButtonLabel(state)).toBe('已取得验证参数，正在等待站点确认…');

    // Stage 2 completes -> verifying -> confirmed
    state = reduceCustomLoginState(state, {
      type: 'stage2-submit-completed',
      ...ids,
      receipt: { kind: 'credential-submit', site: 'yaohuo', enteredAccount: '42' }
    });
    expect(state.phase).toBe('verifying');
    expect(getCustomLoginPrimaryButtonLabel(state)).toBe('正在确认登录状态…');

    const yhUser = makeUser('yaohuo', '42', 'yh_alice');
    state = reduceCustomLoginState(state, {
      type: 'verify-resolved',
      ...ids,
      reconciled: makeLoggedInReconcile('yaohuo', yhUser, 'changed')
    });
    expect(state.phase).toBe('confirmed');
    if (state.phase === 'confirmed') {
      expect(state.confirmedUser).toEqual(yhUser);
      expect(state.outcome.kind).toBe('confirmed-login');
    }
  });

  it('confirms a linux.do account switch only after OTP redemption, initialization and identity check', () => {
    const baseline = confirmedBaseline('linuxdo', '1', 'alice');
    let state = preparedAccountForm('ld-1', baseline);
    const ids = { sessionId: 'ld-1', attemptId: 'otp-1' };

    const blockedByProxy = reduceCustomLoginState(state, {
      type: 'start-browser-otp',
      sessionId: 'ld-1',
      attemptId: 'otp-0',
      proxyEnabled: true
    });
    expect(blockedByProxy.phase).toBe('custom_form');
    expect(blockedByProxy.notice?.message).toContain('应用内代理');

    state = reduceCustomLoginState(state, {
      type: 'start-browser-otp',
      ...ids,
      proxyEnabled: false
    });
    expect(state.phase).toBe('browser_otp_wait');

    // Foreground timeout shows multi-app coexistence fallback without leaving wait state
    state = reduceCustomLoginState(state, {
      type: 'browser-otp-foreground-timeout',
      ...ids
    });
    expect(state.phase).toBe('browser_otp_wait');
    if (state.phase === 'browser_otp_wait') expect(state.fallbackVisible).toBe(true);

    // Claimed -> browser_otp_prepare (0 WebViews, 0 requests)
    state = reduceCustomLoginState(state, {
      type: 'browser-otp-claimed',
      ...ids,
      restoredBaseline: baseline
    });
    expect(state.phase).toBe('browser_otp_prepare');

    const prepareFailure = {
      type: 'browser-otp-prepare-failed',
      ...ids,
      message: '已开启代理，停止兑换'
    } as const;
    expect(reduceCustomLoginState(state, prepareFailure)).toMatchObject({
      phase: 'preparing',
      preparationError: prepareFailure.message
    });
    expect(reduceCustomLoginState(state, { ...prepareFailure, fallbackToForm: true })).toMatchObject({
      phase: 'custom_form',
      notice: { tone: 'error' }
    });

    state = reduceCustomLoginState(state, {
      type: 'browser-otp-prepare-ready',
      ...ids
    });
    expect(state.phase).toBe('browser_otp_redeem');

    state = reduceCustomLoginState(state, {
      type: 'browser-otp-redirected',
      ...ids
    });
    expect(state.phase).toBe('session_init');

    state = reduceCustomLoginState(state, {
      type: 'session-init-completed',
      ...ids
    });
    expect(state.phase).toBe('verifying');

    const userB = makeUser('linuxdo', '2', 'bob');
    state = reduceCustomLoginState(state, {
      type: 'verify-resolved',
      ...ids,
      reconciled: makeLoggedInReconcile('linuxdo', userB, 'same')
    });
    expect(state.phase).toBe('confirmed');
    if (state.phase === 'confirmed') {
      expect(state.outcome.kind).toBe('confirmed-switch');
      expect(state.confirmedUser).toEqual(userB);
    }
  });

  it.each(['account', 'fill'] as const)('keeps the %s login blocked after a preparation failure', (entryMode) => {
    const sessionId = 'initial';
    const initial = createCustomLoginState({
      sessionId,
      site: 'linuxdo',
      entryMode,
      baseline: createUnknownAuthBaseline('linuxdo')
    });
    const ready = { type: 'prepare-ready' as const, sessionId };
    const open = { type: 'open-site-login-webview' as const, sessionId, attemptId: 'web' };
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

    // Wrong sessionId & wrong attemptId are completely ignored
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
    coldState = reduceCustomLoginState(coldState, { type: 'confirm-ambiguous-account', ...approval });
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
    ld2fa = reduceCustomLoginState(ld2fa, { type: 'submit-two-factor', sessionId: 'ld-2', attemptId: 'ld-att-2' });
    expect(ld2fa.phase).toBe('clean_submit_stage2');
    if (ld2fa.phase === 'clean_submit_stage2') {
      expect(ld2fa.submitKind).toBe('two-factor');
      expect(ld2fa.selectedSecondFactorMethod).toBe(2);
    }

    // Cancel becomes terminal
    const cancelled = reduceCustomLoginState(ld2fa, { type: 'cancel', sessionId: 'ld-2', reason: 'close-button' });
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

  it('confirms GitHub OAuth once session initialization and identity verification complete', () => {
    let gh = preparedAccountForm('gh-1', anonymousBaseline('linuxdo'));
    gh = reduceCustomLoginState(gh, { type: 'start-github-oauth', sessionId: 'gh-1', attemptId: 'gh-att' });
    expect(gh.phase).toBe('github_oauth');
    gh = reduceCustomLoginState(gh, { type: 'github-oauth-landed', sessionId: 'gh-1', attemptId: 'gh-att' });
    expect(gh.phase).toBe('session_init');
    gh = reduceCustomLoginState(gh, { type: 'session-init-completed', sessionId: 'gh-1', attemptId: 'gh-att' });
    expect(gh.phase).toBe('verifying');
    const alice = makeUser('linuxdo', '1', 'alice');
    gh = reduceCustomLoginState(gh, {
      type: 'verify-resolved',
      sessionId: 'gh-1',
      attemptId: 'gh-att',
      reconciled: makeLoggedInReconcile('linuxdo', alice, 'changed')
    });
    expect(gh.phase).toBe('confirmed');
  });

  it('returns to the legacy WebView when identity verification still finds a logged-out session', () => {
    let legacy = preparedAccountForm('leg-1', anonymousBaseline('nodeseek'));
    legacy = reduceCustomLoginState(legacy, {
      type: 'open-site-login-webview',
      sessionId: 'leg-1',
      attemptId: 'leg-att'
    });
    expect(legacy.phase).toBe('site_login_webview');
    legacy = reduceCustomLoginState(legacy, {
      type: 'site-login-webview-login-detected',
      sessionId: 'leg-1',
      attemptId: 'leg-att',
      needsSessionInit: false
    });
    expect(legacy.phase).toBe('verifying');
    legacy = reduceCustomLoginState(legacy, {
      type: 'verify-resolved',
      sessionId: 'leg-1',
      attemptId: 'leg-att',
      reconciled: {
        status: 'anonymous',
        session: { site: 'nodeseek', status: 'anonymous', cookieSummary: [], isVerifying: false }
      }
    });
    expect(legacy.phase).toBe('site_login_webview');
    expect(legacy.lastOutcome?.kind).toBe('still-logged-out');
  });

  it('routes Stage 2 rejection, Discourse success and a legacy challenge to their respective surfaces', () => {
    const ids = { sessionId: 's2-1', attemptId: 's2-a1' };
    const s2 = submitLoginForm('linuxdo', ids);
    const genBeforeReject = s2.inlineCaptchaGeneration;
    const rejected = reduceCustomLoginState(s2, {
      type: 'stage2-rejected',
      ...ids,
      receipt: { kind: 'rejected', site: 'linuxdo', message: '用户名或密码错误' }
    });
    expect(rejected.phase).toBe('custom_form');
    expect(rejected.inlineCaptchaGeneration).toBe(genBeforeReject + 1);
    expect(rejected.notice).toEqual({ tone: 'error', message: '用户名或密码错误' });

    const discourseOk = reduceCustomLoginState(s2, {
      type: 'stage2-discourse-session-ok',
      ...ids,
      receipt: { kind: 'discourse-session', site: 'linuxdo', userId: '1', username: 'alice' }
    });
    expect(discourseOk.phase).toBe('session_init');

    const challenge = reduceCustomLoginState(s2, { type: 'stage2-access-challenge', ...ids, writeSent: false });
    expect(challenge.phase).toBe('access_challenge');
    expect(reduceCustomLoginState(challenge, { type: 'check-after-challenge', ...ids })).toBe(challenge);
    const returned = reduceCustomLoginState(challenge, {
      type: 'site-login-webview-back-to-form',
      sessionId: ids.sessionId
    });
    expect(returned).toMatchObject({
      phase: 'custom_form',
      inlineCaptcha: null,
      inlineCaptchaGeneration: genBeforeReject + 1
    });
    const sent = reduceCustomLoginState(s2, { type: 'stage2-access-challenge', ...ids, writeSent: true });
    expect(reduceCustomLoginState(sent, { type: 'site-login-webview-back-to-form', sessionId: ids.sessionId })).toBe(
      sent
    );
    expect(reduceCustomLoginState(sent, { type: 'check-after-challenge', ...ids }).phase).toBe('verifying');
  });

  it('reopens browser OTP with a fresh attempt and supports switching to GitHub or cancelling', () => {
    let otp = preparedAccountForm('otp-2', anonymousBaseline('linuxdo'));
    otp = reduceCustomLoginState(otp, {
      type: 'start-browser-otp',
      sessionId: 'otp-2',
      attemptId: 'w-1',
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
      reduceCustomLoginState(otp, { type: 'browser-otp-switch-github', sessionId: 'otp-2', attemptId: 'gh-2' }).phase
    ).toBe('github_oauth');
    expect(reduceCustomLoginState(otp, { type: 'browser-otp-cancel-wait', sessionId: 'otp-2' }).phase).toBe(
      'custom_form'
    );
  });

  it('restores the cold-start OTP baseline and returns to the form on redemption failure', () => {
    const anonLinux = anonymousBaseline('linuxdo');
    let coldPrep = createCustomLoginState({
      sessionId: 'cp-1',
      site: 'linuxdo',
      entryMode: 'cold-start-otp',
      attemptId: 'cp-att-1',
      baseline: anonLinux
    });
    expect(coldPrep.phase).toBe('browser_otp_prepare');
    expect(coldPrep.baseline).toEqual(anonLinux);
    coldPrep = reduceCustomLoginState(coldPrep, {
      type: 'browser-otp-prepare-ready',
      sessionId: 'cp-1',
      attemptId: 'cp-att-1'
    });
    expect(coldPrep.phase).toBe('browser_otp_redeem');
    coldPrep = reduceCustomLoginState(coldPrep, {
      type: 'browser-otp-rejected',
      sessionId: 'cp-1',
      attemptId: 'cp-att-1',
      message: 'OTP 凭证已失效'
    });
    expect(coldPrep.phase).toBe('custom_form');
    expect(coldPrep.notice).toEqual({ tone: 'error', message: 'OTP 凭证已失效' });
  });

  it('invalidates inline Turnstile without remounting unless requested (#30)', () => {
    let ns = preparedAccountForm('ns-inv', anonymousBaseline('nodeseek'));
    const initialInlineGen = ns.inlineCaptchaGeneration;
    ns = reduceCustomLoginState(ns, {
      type: 'inline-captcha-ready',
      sessionId: 'ns-inv',
      inlineGeneration: initialInlineGen,
      captcha: { provider: 'turnstile', token: 'tok', obtainedAt: 1000 }
    });
    ns = reduceCustomLoginState(ns, {
      type: 'inline-captcha-invalidated',
      sessionId: 'ns-inv',
      inlineGeneration: initialInlineGen,
      notice: { tone: 'warning', message: '验证超时' }
    });
    expect(ns.phase).toBe('custom_form');
    expect(ns.inlineCaptchaGeneration).toBe(initialInlineGen);
    expect(ns.notice).toMatchObject({ tone: 'warning', message: '验证超时' });
    expect(canSubmitCustomLoginForm(ns)).toBe(false);
    if (ns.phase === 'custom_form') expect(ns.inlineCaptcha).toBeNull();

    // Explicit remount: true increments inlineCaptchaGeneration and clears notice when provided
    ns = reduceCustomLoginState(ns, {
      type: 'inline-captcha-invalidated',
      sessionId: 'ns-inv',
      remount: true,
      notice: null
    });
    expect(ns.phase).toBe('custom_form');
    expect(ns.inlineCaptchaGeneration).toBe(initialInlineGen + 1);
    expect(ns.notice).toBeNull();
  });
});
