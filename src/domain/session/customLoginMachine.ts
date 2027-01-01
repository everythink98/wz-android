import type { UserIdentity } from '@/domain/forum/models';
import type { AccountReconcileResult } from './sessionContracts';
import {
  accountSessionAccess,
  type AccountSessionAccessInput,
  type IdentityTrust,
  type SessionSite,
  type SiteSessionStatus
} from './siteSessionState';

export type CustomLoginSite = SessionSite;

export type YaohuoCaptchaEngine = 'cloudflare' | 'engagelab' | 'aliyun';

export type Stage1CaptchaProvider = 'turnstile' | 'hcaptcha' | 'engagelab' | 'aliyun';

export type DiscourseSecondFactorMethod = 1 | 2;

export type RevokeStatus = 'revoked' | 'failed' | 'skipped';

export type CustomLoginNotice = {
  tone: 'info' | 'warning' | 'error';
  message: string;
  source?: 'captcha';
};

export type InitialAuthBaseline = {
  site: SessionSite;
  status: SiteSessionStatus;
  identityTrust: IdentityTrust;
  identityKey: string;
  userId?: string;
};

export type TurnstileCaptchaPayload = {
  provider: 'turnstile';
  token: string;
  obtainedAt: number;
};

type HCaptchaPayload = {
  provider: 'hcaptcha';
  token: string;
  obtainedAt: number;
};

export type EngageLabCaptchaPayload = {
  provider: 'engagelab';
  lotNumber: string;
  captchaOutput: string;
  passToken: string;
  genTime: string;
  obtainedAt: number;
};

export type AliyunCaptchaPayload = {
  provider: 'aliyun';
  captchaVerifyParam: string;
  obtainedAt: number;
};

export type Stage1CaptchaPayload =
  TurnstileCaptchaPayload | HCaptchaPayload | EngageLabCaptchaPayload | AliyunCaptchaPayload;

type DiscourseSessionReceipt = {
  kind: 'discourse-session';
  site: 'linuxdo';
  userId: string;
  username: string;
};

type OtpRedirectedReceipt = {
  kind: 'otp-redirected';
  site: 'linuxdo';
};

type CredentialSubmitReceipt = {
  kind: 'credential-submit';
  site: SessionSite;
  enteredAccount?: string;
  userId?: string;
  username?: string;
};

type RejectedReceipt = {
  kind: 'rejected';
  site: SessionSite;
  message: string;
};

type UncertainReceipt = {
  kind: 'uncertain';
  site: SessionSite;
  reason?: string;
};

type LoginSubmissionReceipt =
  DiscourseSessionReceipt | OtpRedirectedReceipt | CredentialSubmitReceipt | RejectedReceipt | UncertainReceipt;

type LoginOutcomeEvaluation =
  | { kind: 'confirmed-login' | 'confirmed-switch' | 'confirmed-reauth'; confirmed: true; actualUser: UserIdentity }
  | {
      kind: 'still-previous-account' | 'choose-current-account' | 'ambiguous-baseline-account';
      confirmed: false;
      actualUser: UserIdentity;
    }
  | { kind: 'still-logged-out'; confirmed: false; actualUser?: never }
  | { kind: 'unconfirmed'; confirmed: false; actualUser?: UserIdentity; reason: string };

type NodeSeekSecondFactorChallenge = {
  site: 'nodeseek';
  otpSession: string;
  enteredAccount: string;
};

type LinuxDoSecondFactorChallenge = {
  site: 'linuxdo';
  enteredAccount: string;
  hCaptchaTempExpiresAt?: number;
  availableMethods?: readonly DiscourseSecondFactorMethod[];
  defaultMethod?: DiscourseSecondFactorMethod;
  reason?: string;
};

export type SecondFactorChallenge = NodeSeekSecondFactorChallenge | LinuxDoSecondFactorChallenge;

type LinuxDoInitialization = 'check-after-logout' | 'pending';

type CustomLoginBaseState = {
  sessionId: string;
  site: CustomLoginSite;
  entryMode: CreateCustomLoginStateOptions['entryMode'];
  baseline: InitialAuthBaseline;
  // Keep the last account seen during this login across retries, even when the form discards its receipt.
  lastObservedUserId?: string;
  yaohuoEngine: YaohuoCaptchaEngine;
  inlineCaptchaGeneration: number;
  attemptId: string | null;
  notice: CustomLoginNotice | null;
  lastReceipt: LoginSubmissionReceipt | null;
  lastOutcome: LoginOutcomeEvaluation | null;
  // NodeSeek shares one send deadline across all methods in this login session.
  resendAt?: number;
  linuxDoInitialization?: LinuxDoInitialization;
};

type CustomLoginPreparingState = CustomLoginBaseState & {
  phase: 'preparing';
  preparationError?: string;
};

type CustomLoginFormState = CustomLoginBaseState & {
  phase: 'custom_form';
  inlineCaptcha: TurnstileCaptchaPayload | null;
};

type EmailReturn = { kind: 'email'; enteredAccount: string };

type EmailLoginFormState = CustomLoginBaseState & {
  site: 'nodeseek';
  phase: 'email_form';
  enteredAccount: string;
  inlineCaptcha: TurnstileCaptchaPayload | null;
};

type CustomLoginCaptchaPopupState = CustomLoginBaseState & {
  phase: 'captcha_popup_stage1';
  attemptId: string;
  provider: Exclude<Stage1CaptchaProvider, 'turnstile'>;
  enteredAccount: string;
};

type SubmissionState = CustomLoginBaseState & {
  phase: 'clean_submit_stage2';
  submissionDispatched?: true;
  attemptId: string;
  enteredAccount: string;
  stageStatusText: string;
};

type CredentialSubmissionState = SubmissionState & {
  submitKind: 'credentials' | 'two-factor';
  captchaPayload: Stage1CaptchaPayload | null;
  twoFactorChallenge: SecondFactorChallenge | null;
  selectedSecondFactorMethod?: DiscourseSecondFactorMethod;
};

type EmailSubmissionState = SubmissionState & {
  site: 'nodeseek';
  twoFactorChallenge: null;
  selectedSecondFactorMethod?: never;
} & (
    | { submitKind: 'email-send'; captchaPayload: TurnstileCaptchaPayload }
    | { submitKind: 'email-login'; captchaPayload: null }
  );

type CustomLoginStage2State = CredentialSubmissionState | EmailSubmissionState;

type CustomLoginTwoFactorState = CustomLoginBaseState & {
  phase: 'two_factor';
  challenge: SecondFactorChallenge;
  selectedMethod?: DiscourseSecondFactorMethod;
};

// Returning from verification can reuse an attempt but always opens a new document.
type LoginDocument = { revision: number; alternate?: boolean; status?: 'clearing' | 'failed' };

type CustomLoginGitHubOAuthState = CustomLoginBaseState & {
  phase: 'github_oauth';
  attemptId: string;
  document: LoginDocument;
};

type CustomLoginBrowserOtpWaitState = CustomLoginBaseState & {
  phase: 'browser_otp_wait';
  substage: 'awaiting-callback' | 'reopening';
  attemptId: string;
  fallbackVisible: boolean;
};

type CustomLoginBrowserOtpPrepareState = CustomLoginBaseState & {
  phase: 'browser_otp_prepare';
  attemptId: string;
};

type CustomLoginBrowserOtpRedeemState = CustomLoginBaseState & {
  phase: 'browser_otp_redeem';
  submissionDispatched?: true;
  attemptId: string;
};

type CustomLoginAccessChallengeState = CustomLoginBaseState & {
  phase: 'access_challenge';
  attemptId: string;
  continuation:
    | ({ kind: 'check' } & Pick<LoginVerification, 'pendingReceipt' | 'approvedUserId' | 'returnOnUnconfirmed'>)
    | { kind: 'restart' }
    | EmailReturn
    | { kind: 'submit'; payload: Stage1CaptchaPayload; enteredAccount: string }
    | { kind: 'two-factor'; challenge: LinuxDoSecondFactorChallenge; method?: DiscourseSecondFactorMethod };
};

type SiteLoginWebViewState = CustomLoginBaseState & {
  phase: 'site_login_webview';
  attemptId: string;
  document: LoginDocument;
  returnToEmail?: EmailReturn;
};

type LoginVerification = {
  attemptId: string;
  verificationChallengeHandled?: true;
  approvedUserId?: string;
  pendingReceipt: LoginSubmissionReceipt;
  returnOnUnconfirmed: { kind: 'custom_form' } | { kind: 'site_login_webview'; alternate?: boolean } | EmailReturn;
};

type CustomLoginSessionInitState = CustomLoginBaseState & {
  phase: 'session_init';
  challengeVisible?: boolean;
} & ({ resumeOtp: true; attemptId: string } | ({ resumeOtp?: false } & LoginVerification));

type CustomLoginVerifyingState = CustomLoginBaseState & LoginVerification & { phase: 'verifying' };

type CustomLoginConfirmationPendingState = Omit<CustomLoginVerifyingState, 'phase'> & {
  phase: 'confirmation_pending';
  retryPhase: 'session_init' | 'verifying';
};

type CustomLoginConfirmedState = CustomLoginBaseState & {
  phase: 'confirmed';
  confirmedUser: UserIdentity;
  outcome: LoginOutcomeEvaluation;
};

type CustomLoginCancelledState = CustomLoginBaseState & {
  phase: 'cancelled';
};

export type CustomLoginState =
  | CustomLoginPreparingState
  | CustomLoginFormState
  | EmailLoginFormState
  | CustomLoginCaptchaPopupState
  | CustomLoginStage2State
  | CustomLoginTwoFactorState
  | CustomLoginGitHubOAuthState
  | CustomLoginBrowserOtpWaitState
  | CustomLoginBrowserOtpPrepareState
  | CustomLoginBrowserOtpRedeemState
  | CustomLoginAccessChallengeState
  | SiteLoginWebViewState
  | CustomLoginSessionInitState
  | CustomLoginVerifyingState
  | CustomLoginConfirmationPendingState
  | CustomLoginConfirmedState
  | CustomLoginCancelledState;

type LoginSessionEvent =
  | { type: 'prepare-ready' }
  | { type: 'prepare-failed'; message: string }
  | { type: 'inline-captcha-ready'; inlineGeneration: number; captcha: TurnstileCaptchaPayload }
  | {
      type: 'inline-captcha-invalidated';
      inlineGeneration?: number;
      remount?: boolean;
      notice?: CustomLoginNotice | null;
    }
  | { type: 'select-yaohuo-engine'; engine: YaohuoCaptchaEngine }
  | { type: 'open-email-login'; enteredAccount: string; now: number }
  | { type: 'edit-email'; enteredAccount: string }
  | { type: 'email-back-to-form' }
  | { type: 'select-two-factor-method'; method: DiscourseSecondFactorMethod }
  | { type: 'two-factor-back-to-form'; notice?: CustomLoginNotice | null }
  | { type: 'github-oauth-back-to-form'; notice?: CustomLoginNotice | null }
  | { type: 'browser-otp-cancel-wait'; notice?: CustomLoginNotice | null }
  | { type: 'site-login-webview-back-to-form'; notice?: CustomLoginNotice | null }
  | { type: 'retry-ambiguous-account' }
  | { type: 'cancel' };

type LoginStartEvent =
  | { type: 'submit-form'; enteredAccount: string }
  | { type: 'submit-email'; action: EmailSubmissionState['submitKind']; now: number }
  | { type: 'submit-two-factor' }
  | { type: 'start-github-oauth' }
  | { type: 'start-browser-otp'; proxyEnabled: boolean }
  | { type: 'browser-otp-switch-github' }
  | { type: 'open-site-login-webview' }
  | { type: 'confirm-ambiguous-account'; needsSessionInit?: boolean };

type LoginAttemptEvent =
  | { type: 'stage2-require-email'; email?: string }
  | { type: 'stage2-email-delivery'; delivery: 'sent' | 'uncertain'; now: number }
  | { type: 'captcha-popup-succeeded'; captchaPayload: Exclude<Stage1CaptchaPayload, TurnstileCaptchaPayload> }
  | { type: 'captcha-popup-dismissed' }
  | { type: 'captcha-popup-failed'; message: string; tone?: 'warning' | 'error' }
  | { type: 'stage2-dispatched' | 'stage2-captcha-expired' }
  | { type: 'stage2-access-challenge'; writeSent: boolean; captchaUnused?: boolean }
  | { type: 'continue-after-challenge'; nextAttemptId: string; expired: boolean }
  | { type: 'check-after-challenge' }
  | { type: 'stage2-require-2fa'; challenge: SecondFactorChallenge; notice?: CustomLoginNotice | null }
  | { type: 'stage2-rejected'; receipt: RejectedReceipt }
  | {
      type: 'stage2-redirect-site-login';
      message?: string;
    }
  | { type: 'stage2-discourse-session-ok'; receipt: DiscourseSessionReceipt }
  | { type: 'stage2-submit-completed'; receipt: CredentialSubmitReceipt | UncertainReceipt }
  | { type: 'github-oauth-landed'; initialized?: boolean }
  | { type: 'browser-otp-foreground-timeout' }
  | { type: 'browser-otp-reopen-started' }
  | { type: 'browser-otp-reopen'; nextAttemptId: string }
  | { type: 'browser-otp-claimed'; restoredBaseline: InitialAuthBaseline }
  | { type: 'browser-otp-prepare-ready' }
  | { type: 'browser-otp-prepare-failed'; message: string; fallbackToForm?: boolean }
  | { type: 'browser-otp-preflight-challenge' | 'browser-otp-continue' }
  | { type: 'browser-otp-redirected' }
  | { type: 'browser-otp-uncertain'; reason?: string }
  | { type: 'browser-otp-rejected'; message: string }
  | { type: 'site-login-webview-clear' }
  | { type: 'site-login-webview-clear-finished'; result: 'cleared' | 'cancelled' | 'failed' }
  | { type: 'login-webview-session'; status: 'navigated'; reload?: 'current' | 'alternate' }
  | {
      type: 'login-webview-session';
      status: 'logged-out' | 'initialization-pending' | 'initialization-completed';
    }
  | { type: 'site-login-webview-login-detected'; needsSessionInit: boolean }
  | { type: 'session-init-completed' | 'session-init-challenge' | 'session-init-challenge-cleared' }
  | { type: 'session-init-failed'; message: string }
  | { type: 'retry-confirmation' | 'restart-login' }
  | { type: 'verify-resolved'; reconciled: AccountReconcileResult; reopenError?: string };

type CustomLoginEvent = { sessionId: string } & (
  LoginSessionEvent | ({ nextAttemptId: string } & LoginStartEvent) | ({ attemptId: string } & LoginAttemptEvent)
);

type CreateCustomLoginStateOptions = {
  sessionId: string;
  baseline: InitialAuthBaseline;
} & (
  | {
      site: CustomLoginSite;
      entryMode: 'account' | 'fill';
      notice?: CustomLoginNotice | null;
      linuxDoInitialization?: LinuxDoInitialization;
    }
  | { site: 'linuxdo'; entryMode: 'cold-start-otp'; attemptId: string }
);

const VALID_SESSION_STATUSES = new Set<SiteSessionStatus>([
  'anonymous',
  'verified',
  'logged-in',
  'verification-required',
  'verifying',
  'authorizing',
  'expired'
]);

const VALID_IDENTITY_TRUSTS = new Set<IdentityTrust>(['confirmed', 'unknown', 'none']);

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function validUserForSite(site: SessionSite, user: UserIdentity | undefined): UserIdentity | undefined {
  if (!user || user.source !== site) return undefined;
  const id = trimNonEmpty(user.id);
  const username = trimNonEmpty(user.username);
  if (!id || !username) return undefined;
  return {
    ...user,
    id,
    username
  };
}

export function createUnknownAuthBaseline(site: SessionSite): InitialAuthBaseline {
  return {
    site,
    status: 'anonymous',
    identityTrust: 'unknown',
    identityKey: `${site}:anonymous`
  };
}

export function createInitialAuthBaseline(snapshot: AccountSessionAccessInput): InitialAuthBaseline {
  const access = accountSessionAccess(snapshot);
  const user = snapshot.status === 'logged-in' ? validUserForSite(snapshot.site, snapshot.currentUser) : undefined;
  return {
    site: snapshot.site,
    status: snapshot.status,
    identityTrust: access.identityTrust,
    identityKey: access.identityKey,
    ...(user ? { userId: user.id } : {})
  };
}

export function normalizeInitialAuthBaseline(value: unknown, expectedSite: SessionSite): InitialAuthBaseline | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Partial<InitialAuthBaseline>;
  if (record.site !== expectedSite) return null;
  if (!record.status || !VALID_SESSION_STATUSES.has(record.status)) return null;
  if (!record.identityTrust || !VALID_IDENTITY_TRUSTS.has(record.identityTrust)) return null;
  const userId = trimNonEmpty(record.userId);
  const authenticated = record.status === 'logged-in' && Boolean(userId);
  const identityKey = authenticated ? `${expectedSite}:${userId}` : `${expectedSite}:anonymous`;
  if (
    typeof record.identityKey === 'string' &&
    record.identityKey.trim() &&
    record.identityKey.trim() !== identityKey
  ) {
    return null;
  }
  const identityTrust: IdentityTrust =
    (record.identityTrust === 'confirmed' && !authenticated) || (record.identityTrust === 'none' && authenticated)
      ? 'unknown'
      : record.identityTrust;
  return {
    site: expectedSite,
    status: record.status,
    identityTrust,
    identityKey,
    ...(authenticated && userId ? { userId } : {})
  };
}

function matchesDiscourseSessionReceipt(receipt: DiscourseSessionReceipt, actualUser: UserIdentity) {
  if (receipt.site !== actualUser.source) return false;
  const receiptUsername = receipt.username.trim().toLowerCase();
  const actualUsername = actualUser.username.trim().toLowerCase();
  if (!receiptUsername || receiptUsername !== actualUsername) return false;
  const actualId = actualUser.id.trim();
  const receiptUserId = receipt.userId.trim();
  // getLinuxDoCurrentUserIdentity sets actualUser.id = username; also accept exact numeric userId matches.
  return actualId === receiptUserId || actualId.toLowerCase() === receiptUsername;
}

function unidentifiedNodeSeekAccount(site: CustomLoginSite, account?: string) {
  return site === 'nodeseek' && (!account || isLoginEmail(account));
}

function loginTarget(
  receipt: LoginSubmissionReceipt | null | undefined,
  actualUser: UserIdentity
): 'matches' | 'conflicts' | 'unidentified' | 'unverified' {
  if (receipt?.kind === 'discourse-session') {
    return matchesDiscourseSessionReceipt(receipt, actualUser) ? 'matches' : 'conflicts';
  }
  if (receipt?.kind !== 'credential-submit') return 'unverified';
  const id = trimNonEmpty(receipt.userId);
  const name = trimNonEmpty(receipt.username)?.toLowerCase();
  if (id || name) {
    if ((id && id !== actualUser.id) || (name && name !== actualUser.username.toLowerCase())) return 'conflicts';
    return 'matches';
  }
  const entered = trimNonEmpty(receipt.enteredAccount)?.toLowerCase();
  // A NodeSeek email address cannot identify the account shown on the forum.
  if (unidentifiedNodeSeekAccount(receipt.site, entered)) return 'unidentified';
  return entered === actualUser.id.toLowerCase() || entered === actualUser.username.toLowerCase()
    ? 'matches'
    : 'unverified';
}

export function evaluateLoginOutcome(
  baseline: InitialAuthBaseline | null | undefined,
  receipt: LoginSubmissionReceipt | null | undefined,
  reconciled: AccountReconcileResult,
  { approvedUserId, lastObservedUserId }: { approvedUserId?: string; lastObservedUserId?: string } = {}
): LoginOutcomeEvaluation {
  function unconfirmed(reason: string): LoginOutcomeEvaluation {
    return { kind: 'unconfirmed', confirmed: false, reason };
  }

  if (reconciled.status === 'unknown') return unconfirmed(reconciled.error);
  if (reconciled.status === 'stale') return unconfirmed('stale');

  // Explicitly ignore reconciled.status === 'same' | 'changed' and evaluate directly against session.currentUser.
  const session = reconciled.session;
  if ((baseline && session.site !== baseline.site) || (receipt && session.site !== receipt.site))
    return unconfirmed('site-mismatch');

  const actualUser = session.status === 'logged-in' ? validUserForSite(session.site, session.currentUser) : undefined;
  if (session.status !== 'logged-in' || !actualUser) {
    return {
      kind: 'still-logged-out',
      confirmed: false
    };
  }

  const target = loginTarget(receipt, actualUser);
  if (target === 'conflicts') {
    return {
      kind: 'unconfirmed',
      confirmed: false,
      actualUser,
      reason: receipt?.kind === 'discourse-session' ? 'discourse-session-mismatch' : 'credential-receipt-mismatch'
    };
  }

  // Approval is for the account displayed at the time of the tap, never a later one.
  if (approvedUserId && approvedUserId !== actualUser.id) {
    return {
      kind: target === 'unidentified' ? 'choose-current-account' : 'ambiguous-baseline-account',
      confirmed: false,
      actualUser
    };
  }
  const initialId =
    baseline?.status === 'logged-in' && baseline.identityTrust === 'confirmed'
      ? trimNonEmpty(baseline.userId)
      : undefined;
  const initiallyAnonymous = baseline && baseline.status !== 'logged-in' && baseline.identityTrust === 'none';
  const switched = initialId && actualUser.id !== initialId;
  // A change since opening identifies a new login only if the latest check did not already see this account.
  const newLogin = (initiallyAnonymous || switched) && actualUser.id !== lastObservedUserId;
  if (target === 'matches' || approvedUserId === actualUser.id || newLogin) {
    return {
      kind: switched ? 'confirmed-switch' : initialId ? 'confirmed-reauth' : 'confirmed-login',
      confirmed: true,
      actualUser
    };
  }

  if (target === 'unidentified') return { kind: 'choose-current-account', confirmed: false, actualUser };
  return {
    kind: actualUser.id === initialId ? 'still-previous-account' : 'ambiguous-baseline-account',
    confirmed: false,
    actualUser
  };
}

export function formatLoginOutcomeNotice(outcome: LoginOutcomeEvaluation): CustomLoginNotice | null {
  if (outcome.confirmed) return null;
  switch (outcome.kind) {
    case 'choose-current-account':
      return {
        tone: 'warning',
        message: `站点当前登录的是 @${outcome.actualUser.username}，无法确认是否对应提交的邮箱。请确认使用此账号，或重新登录。`
      };
    case 'still-previous-account':
      return {
        tone: 'warning',
        message: `当前登录账号仍为 @${outcome.actualUser.username}，尚未确认切换到新账号，请检查后重试。`
      };
    case 'ambiguous-baseline-account':
      return {
        tone: 'warning',
        message: `当前读取到的账号为 @${outcome.actualUser.username}。由于登录前基线未能核实，请确认这是你要使用的账号，或重新登录。`
      };
    case 'still-logged-out':
      return { tone: 'warning', message: '站点尚未确认登录状态，请检查凭据或重新完成验证后重试。' };
    default:
      if (outcome.actualUser) {
        return {
          tone: 'warning',
          message: `站点返回身份与当前读取到的 @${outcome.actualUser.username} 不一致，请稍后重试。`
        };
      }
      return {
        tone: 'warning',
        message:
          outcome.reason && outcome.reason !== 'stale' && outcome.reason !== 'site-mismatch'
            ? `暂时无法确认登录状态：${outcome.reason}`
            : '暂时无法确认登录状态，请稍后重试。'
      };
  }
}

export function getCustomLoginInlineProvider(
  site: CustomLoginSite,
  yaohuoEngine: YaohuoCaptchaEngine
): 'turnstile' | null {
  return site === 'nodeseek' || (site === 'yaohuo' && yaohuoEngine === 'cloudflare') ? 'turnstile' : null;
}

function getCustomLoginPopupProvider(
  site: CustomLoginSite,
  yaohuoEngine: YaohuoCaptchaEngine
): Exclude<Stage1CaptchaProvider, 'turnstile'> | null {
  if (site === 'linuxdo') return 'hcaptcha';
  return site === 'yaohuo' && yaohuoEngine !== 'cloudflare' ? yaohuoEngine : null;
}

export function canSubmitCustomLoginForm(state: CustomLoginState): boolean {
  if (state.phase !== 'custom_form') return false;
  return Boolean(getCustomLoginPopupProvider(state.site, state.yaohuoEngine)) || state.inlineCaptcha !== null;
}

export function getCustomLoginPrimaryButtonLabel(state: CustomLoginState): string {
  if (state.phase === 'clean_submit_stage2') return state.stageStatusText;
  if (state.phase === 'session_init' || state.phase === 'verifying') return '正在确认登录状态…';
  if (state.phase === 'browser_otp_prepare' || state.phase === 'browser_otp_redeem') return '正在确认浏览器授权…';
  return '登录';
}

export function isCustomLoginAttemptCurrent(state: CustomLoginState, sessionId: string, attemptId: string): boolean {
  return state.sessionId === sessionId && state.attemptId === attemptId;
}

export function awaitsBrowserOtpCallback(
  state: CustomLoginState | null
): state is CustomLoginBrowserOtpWaitState & { substage: 'awaiting-callback' } {
  return state?.phase === 'browser_otp_wait' && state.substage === 'awaiting-callback';
}

export function createCustomLoginState(options: CreateCustomLoginStateOptions): CustomLoginState {
  const { sessionId, site, entryMode, baseline } = options;

  const initial: CustomLoginBaseState = {
    sessionId,
    site,
    entryMode,
    baseline: baseline.site === site ? { ...baseline } : createUnknownAuthBaseline(site),
    yaohuoEngine: 'cloudflare',
    inlineCaptchaGeneration: 1,
    attemptId: null,
    notice: null,
    lastReceipt: null,
    lastOutcome: null
  };
  if (options.entryMode === 'cold-start-otp') {
    return toBrowserOtpPrepare(initial, options.attemptId);
  }
  return {
    ...initial,
    phase: 'preparing',
    notice: options.notice ?? null,
    ...(options.linuxDoInitialization ? { linuxDoInitialization: options.linuxDoInitialization } : {})
  };
}

function baseFields(state: CustomLoginBaseState): CustomLoginBaseState {
  const base: CustomLoginBaseState = {
    sessionId: state.sessionId,
    site: state.site,
    entryMode: state.entryMode,
    baseline: state.baseline,
    yaohuoEngine: state.yaohuoEngine,
    inlineCaptchaGeneration: state.inlineCaptchaGeneration,
    attemptId: state.attemptId,
    notice: state.notice,
    lastReceipt: state.lastReceipt,
    lastOutcome: state.lastOutcome
  };
  if (state.resendAt) base.resendAt = state.resendAt;
  if (state.lastObservedUserId) base.lastObservedUserId = state.lastObservedUserId;
  if (state.linuxDoInitialization) base.linuxDoInitialization = state.linuxDoInitialization;
  return base;
}

function emailReturn(enteredAccount: string): EmailReturn {
  return { kind: 'email', enteredAccount };
}

function verificationReturn(state: CustomLoginState): LoginVerification['returnOnUnconfirmed'] {
  if (state.phase === 'site_login_webview') return { kind: 'site_login_webview', alternate: state.document.alternate };
  if (state.phase === 'clean_submit_stage2' && state.submitKind === 'email-login')
    return emailReturn(state.enteredAccount);
  return { kind: 'custom_form' };
}

function beginReceiptVerification(
  state:
    CustomLoginStage2State | CustomLoginBrowserOtpRedeemState | CustomLoginGitHubOAuthState | SiteLoginWebViewState,
  receipt: Exclude<LoginSubmissionReceipt, RejectedReceipt>,
  next:
    | { phase: 'session_init'; challengeVisible?: boolean; linuxDoInitialization?: 'pending' }
    | { phase: 'verifying'; linuxDoInitialization?: undefined }
): CustomLoginSessionInitState | CustomLoginVerifyingState {
  return {
    ...baseFields(state),
    ...next,
    attemptId: state.attemptId,
    pendingReceipt: receipt,
    lastReceipt: receipt,
    returnOnUnconfirmed: verificationReturn(state),
    notice: null
  };
}

function beginSubmissionVerification(
  state: CustomLoginStage2State | CustomLoginBrowserOtpRedeemState,
  receipt: CredentialSubmitReceipt | UncertainReceipt
) {
  const challenged = state.site === 'linuxdo' && receipt.kind === 'uncertain' && receipt.reason === 'cf-challenge';
  const initializeSession = challenged || (state.site === 'linuxdo' && state.linuxDoInitialization === 'pending');
  return beginReceiptVerification(
    state,
    receipt,
    initializeSession ? { phase: 'session_init', challengeVisible: challenged } : { phase: 'verifying' }
  );
}

function toSiteLoginWebView(
  state: CustomLoginBaseState,
  options: {
    attemptId: string;
    returnToEmail?: EmailReturn;
    alternate?: boolean;
    notice?: CustomLoginNotice | null;
    lastOutcome?: LoginOutcomeEvaluation | null;
  }
): SiteLoginWebViewState {
  return {
    ...baseFields(state),
    phase: 'site_login_webview',
    attemptId: options.attemptId,
    document: { revision: 0, alternate: options.alternate },
    ...(options.returnToEmail ? { returnToEmail: options.returnToEmail } : {}),
    ...(options.notice !== undefined ? { notice: options.notice } : {}),
    ...(options.lastOutcome !== undefined ? { lastOutcome: options.lastOutcome } : {})
  };
}

function toCleanSubmitStage2(
  state: CustomLoginBaseState,
  options: {
    attemptId: string;
    submitKind: 'credentials' | 'two-factor';
    enteredAccount: string;
    captchaPayload: Stage1CaptchaPayload | null;
    twoFactorChallenge: SecondFactorChallenge | null;
    stageStatusText: string;
    selectedSecondFactorMethod?: DiscourseSecondFactorMethod;
    bumpInlineGeneration?: boolean;
    clearLastOutcome?: boolean;
  }
): CredentialSubmissionState {
  return {
    ...baseFields(state),
    phase: 'clean_submit_stage2',
    attemptId: options.attemptId,
    ...(options.bumpInlineGeneration ? { inlineCaptchaGeneration: state.inlineCaptchaGeneration + 1 } : {}),
    submitKind: options.submitKind,
    enteredAccount: options.enteredAccount,
    captchaPayload: options.captchaPayload,
    twoFactorChallenge: options.twoFactorChallenge,
    ...(options.selectedSecondFactorMethod !== undefined
      ? { selectedSecondFactorMethod: options.selectedSecondFactorMethod }
      : {}),
    stageStatusText: options.stageStatusText,
    notice: null,
    ...(options.clearLastOutcome ? { lastOutcome: null } : {})
  };
}

function toBrowserOtpPrepare(
  state: CustomLoginBaseState,
  attemptId: string,
  restoredBaseline?: InitialAuthBaseline
): CustomLoginBrowserOtpPrepareState {
  return {
    ...baseFields(state),
    phase: 'browser_otp_prepare',
    attemptId,
    baseline: restoredBaseline?.site === state.site ? restoredBaseline : state.baseline,
    notice: null
  };
}

function verificationFields(state: CustomLoginBaseState & LoginVerification): CustomLoginBaseState & LoginVerification {
  const fields: CustomLoginBaseState & LoginVerification = {
    ...baseFields(state),
    attemptId: state.attemptId,
    pendingReceipt: state.pendingReceipt,
    returnOnUnconfirmed: state.returnOnUnconfirmed
  };
  if (state.verificationChallengeHandled) fields.verificationChallengeHandled = true;
  if (state.approvedUserId) fields.approvedUserId = state.approvedUserId;
  return fields;
}

function toCustomForm(
  state: CustomLoginState,
  overrides: Partial<Pick<CustomLoginBaseState, 'notice' | 'lastReceipt' | 'lastOutcome'>> & {
    bumpInlineGeneration?: boolean;
  } = {}
): CustomLoginFormState {
  const { notice = state.notice, lastReceipt = state.lastReceipt, lastOutcome = state.lastOutcome } = overrides;
  return {
    ...baseFields(state),
    phase: 'custom_form',
    attemptId: null,
    inlineCaptcha: null,
    inlineCaptchaGeneration: overrides.bumpInlineGeneration
      ? state.inlineCaptchaGeneration + 1
      : state.inlineCaptchaGeneration,
    notice,
    lastReceipt,
    lastOutcome
  };
}

export function isLoginEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

export function mayRequireLoginChoice(state: CustomLoginState) {
  const receipt = state.phase === 'verifying' ? state.pendingReceipt : undefined;
  const unidentified =
    state.phase === 'clean_submit_stage2'
      ? unidentifiedNodeSeekAccount(state.site, state.enteredAccount)
      : receipt?.kind === 'credential-submit' && unidentifiedNodeSeekAccount(state.site, receipt.enteredAccount);
  return unidentified || state.baseline.identityTrust === 'unknown' || !!state.lastObservedUserId;
}

// A crash between changing website credentials and saving the observed user must not
// turn a possible account choice into an ordinary background identity check.
export function prepareLoginChoice(
  current: CustomLoginState,
  next: CustomLoginState
): CustomLoginPreparingState | undefined {
  if (current.phase === next.phase) return;
  const submission = next.phase === 'clean_submit_stage2' && next.submitKind !== 'email-send';
  const website =
    next.phase === 'github_oauth' || (next.phase === 'site_login_webview' && current.phase !== 'clean_submit_stage2');
  if (!submission && !website && next.phase !== 'browser_otp_redeem') return;
  if (mayRequireLoginChoice(next)) return { ...baseFields(next), phase: 'preparing' };
}

export function accountAwaitingChoice(state: CustomLoginState) {
  const outcome = state.lastOutcome;
  if (state.phase === 'confirmation_pending' && outcome?.kind === 'choose-current-account') return outcome.actualUser;
  if (
    (state.phase === 'custom_form' || state.phase === 'site_login_webview') &&
    outcome?.kind === 'ambiguous-baseline-account'
  )
    return outcome.actualUser;
}

export function emailResendRemainingMs(resendAt: number | undefined, now: number) {
  return Math.max(0, (resendAt ?? 0) - now);
}

function toEmailForm(
  state: CustomLoginState,
  options: { enteredAccount: string; notice?: CustomLoginNotice | null; keepPendingCaptcha?: boolean }
): EmailLoginFormState {
  const { enteredAccount, notice = null, keepPendingCaptcha } = options;
  return {
    ...baseFields(state),
    site: 'nodeseek',
    phase: 'email_form',
    enteredAccount: isLoginEmail(enteredAccount) ? enteredAccount.trim() : '',
    inlineCaptcha: null,
    inlineCaptchaGeneration: keepPendingCaptcha ? state.inlineCaptchaGeneration : state.inlineCaptchaGeneration + 1,
    attemptId: null,
    lastOutcome: null,
    lastReceipt: null,
    notice
  };
}

function submitEmail(
  state: EmailLoginFormState,
  event: Extract<CustomLoginEvent, { type: 'submit-email' }>
): EmailLoginFormState | EmailSubmissionState {
  if (!isLoginEmail(state.enteredAccount)) return state;
  const submission = {
    ...baseFields(state),
    phase: 'clean_submit_stage2' as const,
    site: 'nodeseek' as const,
    enteredAccount: state.enteredAccount.trim(),
    attemptId: event.nextAttemptId,
    twoFactorChallenge: null,
    notice: null
  };
  if (event.action === 'email-send') {
    if (!state.inlineCaptcha || emailResendRemainingMs(state.resendAt, event.now) > 0) return state;
    return {
      ...submission,
      submitKind: event.action,
      captchaPayload: state.inlineCaptcha,
      stageStatusText: '正在发送验证码…'
    };
  }
  return { ...submission, submitKind: event.action, captchaPayload: null, stageStatusText: '正在验证邮箱验证码…' };
}

function expiredCaptcha(state: CustomLoginState) {
  if (state.phase === 'clean_submit_stage2' && state.submitKind === 'email-send') {
    return toEmailForm(state, {
      enteredAccount: state.enteredAccount,
      notice: { tone: 'warning', message: '人机验证已过期，请重新验证。' }
    });
  }
  return toCustomForm(state, {
    bumpInlineGeneration: true,
    notice: { tone: 'warning', message: '上次人机验证已过期，请重新验证。' }
  });
}

export function reduceCustomLoginState(state: CustomLoginState, event: CustomLoginEvent): CustomLoginState {
  if (event.sessionId !== state.sessionId) return state;
  // A result belongs to the current attempt. Only a start or an explicit handoff proposes the next ID.
  if ('attemptId' in event && (!event.attemptId || event.attemptId !== state.attemptId)) return state;
  if ('nextAttemptId' in event) {
    const id = trimNonEmpty(event.nextAttemptId);
    if (!id) return state;
    if (id !== event.nextAttemptId) event = { ...event, nextAttemptId: id };
  }

  if (event.type === 'stage2-dispatched') {
    if ((state.phase !== 'clean_submit_stage2' && state.phase !== 'browser_otp_redeem') || state.submissionDispatched)
      return state;
    return { ...state, submissionDispatched: true };
  }

  if (state.phase === 'confirmed' || state.phase === 'cancelled') return state;

  if (event.type === 'cancel') {
    return {
      ...baseFields(state),
      phase: 'cancelled',
      attemptId: null
    };
  }

  if (event.type === 'retry-ambiguous-account') {
    if (state.phase !== 'custom_form' || !accountAwaitingChoice(state)) return state;
    return { ...state, notice: null, lastOutcome: null, lastReceipt: null };
  }

  if (event.type === 'open-site-login-webview') {
    if (state.phase !== 'custom_form' && state.phase !== 'two_factor' && state.phase !== 'email_form') return state;
    const attemptId = event.nextAttemptId;
    const fromForm = state.phase === 'custom_form';
    return toSiteLoginWebView(state, {
      attemptId,
      ...(state.phase === 'email_form' ? { returnToEmail: emailReturn(state.enteredAccount) } : {}),
      notice: null,
      lastOutcome: fromForm ? null : state.lastOutcome
    });
  }

  if (event.type === 'login-webview-session') {
    if (
      (state.site !== 'linuxdo' && event.status !== 'navigated') ||
      (state.phase !== 'site_login_webview' && state.phase !== 'github_oauth') ||
      state.document.status === 'clearing'
    )
      return state;

    if (event.status === 'logged-out') {
      return state.linuxDoInitialization ? state : { ...state, linuxDoInitialization: 'check-after-logout' };
    }
    if (event.status !== 'navigated') {
      const linuxDoInitialization = event.status === 'initialization-pending' ? 'pending' : undefined;
      return state.linuxDoInitialization === linuxDoInitialization ? state : { ...state, linuxDoInitialization };
    }

    if (!event.reload && !state.lastOutcome && !state.lastReceipt) return state;
    const alternate = event.reload === 'alternate' || state.document.alternate;
    if (alternate && (state.phase !== 'site_login_webview' || state.site === 'nodeseek')) return state;
    return {
      ...state,
      document: event.reload ? { revision: state.document.revision + 1, alternate } : state.document,
      notice: state.lastOutcome ? null : state.notice,
      lastOutcome: null,
      lastReceipt: null
    };
  }

  if (
    event.type === 'confirm-ambiguous-account' &&
    (state.phase === 'custom_form' || state.phase === 'site_login_webview')
  ) {
    const attemptId = event.nextAttemptId;
    const selected = accountAwaitingChoice(state);
    if (!state.lastReceipt || !selected) return state;
    const initialize =
      state.site === 'linuxdo' && (event.needsSessionInit || state.linuxDoInitialization === 'pending');
    return {
      ...baseFields(state),
      ...(initialize ? { phase: 'session_init', linuxDoInitialization: 'pending' } : { phase: 'verifying' }),
      attemptId,
      notice: null,
      approvedUserId: selected.id,
      pendingReceipt: state.lastReceipt,
      returnOnUnconfirmed: { kind: state.phase }
    };
  }

  switch (state.phase) {
    case 'preparing': {
      if (state.preparationError) return state;
      if (event.type === 'prepare-ready') return toCustomForm(state);
      if (event.type === 'prepare-failed') return { ...state, preparationError: event.message };
      return state;
    }

    case 'email_form':
    case 'custom_form': {
      if (event.type === 'inline-captcha-ready') {
        if (
          !getCustomLoginInlineProvider(state.site, state.yaohuoEngine) ||
          event.inlineGeneration !== state.inlineCaptchaGeneration ||
          !trimNonEmpty(event.captcha.token)
        )
          return state;
        // LIVE-ACCOUNT-02: Inline Turnstile ready NEVER auto-transitions to submit.
        return {
          ...state,
          inlineCaptcha: event.captcha,
          notice: state.notice?.source === 'captcha' ? null : state.notice
        };
      }
      if (event.type === 'inline-captcha-invalidated') {
        if (event.inlineGeneration !== undefined && event.inlineGeneration !== state.inlineCaptchaGeneration) {
          return state;
        }
        return {
          ...state,
          inlineCaptcha: null,
          inlineCaptchaGeneration:
            event.remount === true ? state.inlineCaptchaGeneration + 1 : state.inlineCaptchaGeneration,
          notice: event.notice === undefined ? state.notice : event.notice && { ...event.notice, source: 'captcha' }
        };
      }
      if (state.phase === 'email_form') {
        if (event.type === 'email-back-to-form')
          return toCustomForm(state, { notice: null, bumpInlineGeneration: !!state.inlineCaptcha });
        if (event.type === 'edit-email') return { ...state, enteredAccount: event.enteredAccount, notice: null };
        if (event.type === 'submit-email') return submitEmail(state, event);
        return state;
      }
      if (event.type === 'open-email-login' && state.site === 'nodeseek') {
        // During the cooldown the email form removes the widget. Retire it now,
        // even if the user stays here until a new widget appears.
        return toEmailForm(state, {
          enteredAccount: event.enteredAccount,
          keepPendingCaptcha: !state.inlineCaptcha && emailResendRemainingMs(state.resendAt, event.now) === 0
        });
      }
      if (event.type === 'select-yaohuo-engine') {
        if (state.site !== 'yaohuo' || event.engine === state.yaohuoEngine) return state;
        return {
          ...state,
          yaohuoEngine: event.engine,
          inlineCaptcha: null,
          notice: state.notice?.source === 'captcha' ? null : state.notice,
          inlineCaptchaGeneration: state.inlineCaptchaGeneration + 1
        };
      }
      if (event.type === 'submit-form') {
        const attemptId = event.nextAttemptId;
        const enteredAccount = event.enteredAccount.trim();
        const popupProvider = getCustomLoginPopupProvider(state.site, state.yaohuoEngine);
        if (popupProvider) {
          return {
            ...baseFields(state),
            phase: 'captcha_popup_stage1',
            attemptId,
            provider: popupProvider,
            enteredAccount,
            notice: null,
            lastOutcome: null
          };
        }
        if (!state.inlineCaptcha) {
          return { ...state, notice: { tone: 'warning', message: '请先完成人机验证后再点击登录。' } };
        }
        return toCleanSubmitStage2(state, {
          attemptId,
          submitKind: 'credentials',
          enteredAccount,
          captchaPayload: state.inlineCaptcha,
          twoFactorChallenge: null,
          stageStatusText: '已取得验证参数，正在等待站点确认…',
          bumpInlineGeneration: true,
          clearLastOutcome: true
        });
      }
      if (event.type === 'start-github-oauth') {
        const attemptId = event.nextAttemptId;
        if (state.site !== 'linuxdo') return state;
        return {
          ...baseFields(state),
          phase: 'github_oauth',
          attemptId,
          document: { revision: 0 },
          notice: null,
          lastOutcome: null
        };
      }
      if (event.type === 'start-browser-otp') {
        const attemptId = event.nextAttemptId;
        if (state.site !== 'linuxdo') return state;
        if (event.proxyEnabled) {
          return {
            ...state,
            notice: {
              tone: 'warning',
              message:
                '已启用应用内代理时无法使用浏览器授权登录，因为外部浏览器不走应用内代理。请改用应用内 GitHub 登录或账号密码登录。'
            }
          };
        }
        return {
          ...baseFields(state),
          phase: 'browser_otp_wait',
          substage: 'awaiting-callback',
          attemptId,
          fallbackVisible: false,
          notice: null,
          lastOutcome: null
        };
      }
      return state;
    }

    case 'captcha_popup_stage1': {
      if (event.type === 'captcha-popup-succeeded') {
        if (event.captchaPayload.provider !== state.provider) return state;
        return toCleanSubmitStage2(state, {
          attemptId: state.attemptId,
          submitKind: 'credentials',
          enteredAccount: state.enteredAccount,
          captchaPayload: event.captchaPayload,
          twoFactorChallenge: null,
          stageStatusText: '已取得验证参数，正在等待站点确认…'
        });
      }
      if (event.type === 'captcha-popup-dismissed') return toCustomForm(state, { notice: null });
      if (event.type === 'captcha-popup-failed') {
        return toCustomForm(state, { notice: { tone: event.tone ?? 'warning', message: event.message } });
      }
      return state;
    }

    case 'clean_submit_stage2': {
      if (event.type === 'stage2-captcha-expired' && !state.submissionDispatched) return expiredCaptcha(state);
      if (state.submitKind === 'email-send' || state.submitKind === 'email-login') {
        if (event.type === 'stage2-rejected') {
          return toEmailForm(state, {
            enteredAccount: state.enteredAccount,
            notice: { tone: 'error', message: event.receipt.message }
          });
        }
        // Sending a code can never authenticate. Even a lost delivery response must not start an identity read.
        if (state.submitKind === 'email-send') {
          if (event.type === 'stage2-email-delivery') {
            const notice: CustomLoginNotice =
              event.delivery === 'sent'
                ? { tone: 'info', message: '验证码已发送，请查收邮件。' }
                : { tone: 'warning', message: '暂时无法确认是否发送成功，请先检查邮箱。' };
            return {
              ...toEmailForm(state, { enteredAccount: state.enteredAccount, notice }),
              resendAt: event.now + 60_000
            };
          }
          if (event.type === 'stage2-access-challenge') {
            return {
              ...baseFields(state),
              phase: 'access_challenge',
              attemptId: state.attemptId,
              continuation: emailReturn(state.enteredAccount)
            };
          }
          return state;
        }
      } else if (event.type === 'stage2-require-email' && state.site === 'nodeseek') {
        return toEmailForm(state, {
          enteredAccount: event.email ?? '',
          notice: { tone: 'info', message: 'NodeSeek 需要邮箱验证，请使用绑定的邮箱继续登录。' }
        });
      }
      if (event.type === 'stage2-require-2fa') {
        if (event.challenge.site !== state.site || state.submitKind === 'email-login') return state;
        return {
          ...baseFields(state),
          phase: 'two_factor',
          attemptId: null,
          challenge: event.challenge,
          ...(event.challenge.site === 'linuxdo'
            ? { selectedMethod: event.challenge.defaultMethod ?? state.selectedSecondFactorMethod ?? 1 }
            : {}),
          notice: event.notice ?? null
        };
      }
      if (event.type === 'stage2-rejected') {
        return toCustomForm(state, {
          notice: { tone: 'error', message: event.receipt.message },
          lastReceipt: event.receipt,
          bumpInlineGeneration: true
        });
      }
      if (event.type === 'stage2-access-challenge') {
        return {
          ...baseFields(state),
          phase: 'access_challenge',
          attemptId: state.attemptId,
          continuation: event.writeSent
            ? {
                kind: 'check',
                pendingReceipt: {
                  kind: 'uncertain',
                  site: state.site,
                  reason: 'cf-challenge'
                },
                returnOnUnconfirmed: verificationReturn(state)
              }
            : !event.captchaUnused
              ? { kind: 'restart' }
              : state.twoFactorChallenge?.site === 'linuxdo'
                ? { kind: 'two-factor', challenge: state.twoFactorChallenge, method: state.selectedSecondFactorMethod }
                : state.captchaPayload
                  ? { kind: 'submit', payload: state.captchaPayload, enteredAccount: state.enteredAccount }
                  : { kind: 'restart' },
          notice: null
        };
      }
      if (event.type === 'stage2-redirect-site-login') {
        return toSiteLoginWebView(state, {
          attemptId: state.attemptId,
          notice: event.message ? { tone: 'info', message: event.message } : null
        });
      }
      if (event.type === 'stage2-discourse-session-ok') {
        return state.site === 'linuxdo'
          ? beginReceiptVerification(state, event.receipt, { phase: 'session_init' })
          : state;
      }
      if (event.type === 'stage2-submit-completed') {
        return beginSubmissionVerification(state, event.receipt);
      }
      return state;
    }

    case 'two_factor': {
      if (event.type === 'select-two-factor-method') {
        if (state.challenge.site !== 'linuxdo') return state;
        if (state.challenge.availableMethods && !state.challenge.availableMethods.includes(event.method)) return state;
        return { ...state, selectedMethod: event.method };
      }
      if (event.type === 'submit-two-factor') {
        const attemptId = event.nextAttemptId;
        const selectedMethod = state.selectedMethod ?? 1;
        if (
          state.challenge.site === 'linuxdo' &&
          state.challenge.availableMethods &&
          !state.challenge.availableMethods.includes(selectedMethod)
        )
          return state;
        return toCleanSubmitStage2(state, {
          attemptId,
          submitKind: 'two-factor',
          enteredAccount: state.challenge.enteredAccount,
          captchaPayload: null,
          twoFactorChallenge: state.challenge,
          selectedSecondFactorMethod: state.challenge.site === 'linuxdo' ? selectedMethod : undefined,
          stageStatusText: '正在提交二步验证…'
        });
      }
      if (event.type === 'two-factor-back-to-form') {
        return toCustomForm(state, { notice: event.notice ?? null, bumpInlineGeneration: true });
      }
      return state;
    }

    case 'github_oauth': {
      if (event.type === 'github-oauth-landed') {
        return beginReceiptVerification(
          state,
          { kind: 'uncertain', site: 'linuxdo', reason: 'github-oauth' },
          event.initialized
            ? { phase: 'verifying', linuxDoInitialization: undefined }
            : { phase: 'session_init', linuxDoInitialization: 'pending' }
        );
      }
      if (event.type === 'github-oauth-back-to-form') {
        return toCustomForm(state, { notice: event.notice ?? null });
      }
      return state;
    }

    case 'browser_otp_wait': {
      if (event.type === 'browser-otp-foreground-timeout') {
        return { ...state, fallbackVisible: true };
      }
      if (event.type === 'browser-otp-reopen-started') {
        return awaitsBrowserOtpCallback(state) ? { ...state, substage: 'reopening' } : state;
      }
      if (event.type === 'browser-otp-reopen') {
        if (state.substage !== 'reopening') return state;
        const attemptId = event.nextAttemptId;
        return attemptId !== state.attemptId
          ? { ...state, substage: 'awaiting-callback', attemptId, fallbackVisible: false, notice: null }
          : state;
      }
      if (event.type === 'browser-otp-claimed') {
        return awaitsBrowserOtpCallback(state)
          ? toBrowserOtpPrepare(state, state.attemptId, event.restoredBaseline)
          : state;
      }
      if (event.type === 'browser-otp-switch-github') {
        const attemptId = event.nextAttemptId;
        return { ...baseFields(state), phase: 'github_oauth', attemptId, document: { revision: 0 }, notice: null };
      }
      if (event.type === 'browser-otp-cancel-wait') {
        return toCustomForm(state, { notice: event.notice ?? null });
      }
      return state;
    }

    case 'browser_otp_prepare': {
      if (event.type === 'browser-otp-prepare-ready') {
        return { ...baseFields(state), phase: 'browser_otp_redeem', attemptId: state.attemptId, notice: null };
      }
      if (event.type === 'browser-otp-prepare-failed') {
        return event.fallbackToForm
          ? toCustomForm(state, { notice: { tone: 'error', message: event.message } })
          : { ...baseFields(state), phase: 'preparing', preparationError: event.message };
      }
      return state;
    }

    case 'browser_otp_redeem': {
      if (event.type === 'browser-otp-preflight-challenge') {
        return {
          ...baseFields(state),
          phase: 'session_init',
          attemptId: state.attemptId,
          challengeVisible: true,
          resumeOtp: true
        };
      }
      if (event.type === 'browser-otp-redirected') {
        return beginReceiptVerification(state, { kind: 'otp-redirected', site: 'linuxdo' }, { phase: 'session_init' });
      }
      if (event.type === 'browser-otp-uncertain') {
        return beginSubmissionVerification(state, {
          kind: 'uncertain',
          site: 'linuxdo',
          ...(event.reason ? { reason: event.reason } : {})
        });
      }
      if (event.type === 'browser-otp-rejected') {
        return toCustomForm(state, {
          notice: { tone: 'error', message: event.message },
          lastReceipt: { kind: 'rejected', site: 'linuxdo', message: event.message }
        });
      }
      return state;
    }

    case 'access_challenge': {
      if (event.type === 'site-login-webview-back-to-form') {
        if (state.continuation.kind === 'check') return state;
        if (state.continuation.kind === 'email') {
          return toEmailForm(state, {
            enteredAccount: state.continuation.enteredAccount,
            notice: { tone: 'info', message: '请检查邮箱。如未收到验证码，请重新验证后再发送。' }
          });
        }
        return toCustomForm(state, {
          notice: { tone: 'info', message: '请重新完成人机验证后登录。' },
          bumpInlineGeneration: true
        });
      }
      const next = state.continuation;
      if (event.type === 'continue-after-challenge' && (next.kind === 'submit' || next.kind === 'two-factor')) {
        if (event.expired) return expiredCaptcha(state);
        if (next.kind === 'two-factor') {
          return {
            ...baseFields(state),
            phase: 'two_factor',
            attemptId: null,
            challenge: next.challenge,
            selectedMethod: next.method,
            notice: null
          };
        }
        if (event.nextAttemptId === state.attemptId) return state;
        return toCleanSubmitStage2(state, {
          attemptId: event.nextAttemptId,
          submitKind: 'credentials',
          enteredAccount: next.enteredAccount,
          captchaPayload: next.payload,
          twoFactorChallenge: null,
          stageStatusText: '正在提交登录…'
        });
      }
      if (event.type !== 'check-after-challenge' || next.kind !== 'check') return state;
      return {
        ...baseFields(state),
        phase: 'verifying',
        attemptId: state.attemptId,
        pendingReceipt: next.pendingReceipt,
        lastReceipt: next.pendingReceipt,
        returnOnUnconfirmed: next.returnOnUnconfirmed,
        approvedUserId: next.approvedUserId,
        verificationChallengeHandled: true,
        notice: null
      };
    }

    case 'site_login_webview': {
      if (event.type === 'site-login-webview-clear') {
        if (state.document.status === 'clearing') return state;
        return { ...state, document: { ...state.document, status: 'clearing' } };
      }
      if (event.type === 'site-login-webview-clear-finished') {
        if (state.document.status !== 'clearing') return state;
        if (event.result !== 'cleared') {
          const status = event.result === 'failed' && state.site === 'linuxdo' ? 'failed' : undefined;
          return { ...state, document: { ...state.document, status } };
        }
        return {
          ...state,
          document: { revision: state.document.revision + 1 },
          baseline: createInitialAuthBaseline({ site: state.site, status: 'anonymous', identityTrust: 'none' }),
          lastObservedUserId: undefined,
          returnToEmail: undefined,
          linuxDoInitialization: undefined,
          notice: null,
          lastReceipt: null,
          lastOutcome: null
        };
      }
      if (event.type === 'site-login-webview-login-detected') {
        if (state.document.status === 'clearing') return state;
        return beginReceiptVerification(
          state,
          { kind: 'uncertain', site: state.site, reason: 'site-login-webview' },
          event.needsSessionInit && state.site === 'linuxdo'
            ? { phase: 'session_init', linuxDoInitialization: 'pending' }
            : { phase: 'verifying', linuxDoInitialization: undefined }
        );
      }
      if (event.type === 'site-login-webview-back-to-form') {
        if (state.returnToEmail) return toEmailForm(state, state.returnToEmail);
        return toCustomForm(state, { notice: event.notice ?? null, bumpInlineGeneration: true });
      }
      return state;
    }

    case 'session_init': {
      if (event.type === 'session-init-challenge' || event.type === 'session-init-challenge-cleared') {
        const challengeVisible = event.type === 'session-init-challenge';
        return Boolean(state.challengeVisible) === challengeVisible ? state : { ...state, challengeVisible };
      }
      if (state.resumeOtp) {
        if (event.type === 'browser-otp-continue' && !state.challengeVisible) {
          return toBrowserOtpPrepare(state, state.attemptId);
        }
        if (event.type === 'session-init-failed') {
          return toCustomForm(state, { notice: { tone: 'warning', message: event.message } });
        }
        return state;
      }
      if (event.type === 'session-init-completed') {
        return { ...verificationFields(state), phase: 'verifying', linuxDoInitialization: undefined, notice: null };
      }
      if (event.type === 'session-init-failed') {
        return {
          ...verificationFields(state),
          phase: 'confirmation_pending',
          retryPhase: 'session_init',
          notice: { tone: 'warning', message: event.message }
        };
      }
      return state;
    }

    case 'confirmation_pending': {
      if (event.type === 'retry-confirmation') {
        const selected = accountAwaitingChoice(state);
        return {
          ...verificationFields(state),
          ...(selected && { approvedUserId: selected.id, lastOutcome: null }),
          ...(state.retryPhase === 'session_init' ? { phase: 'session_init' } : { phase: 'verifying' }),
          notice: null
        };
      }
      if (event.type === 'restart-login') {
        if (state.returnOnUnconfirmed.kind === 'email') return toEmailForm(state, state.returnOnUnconfirmed);
        return toCustomForm(state, { notice: null, lastOutcome: null, lastReceipt: null, bumpInlineGeneration: true });
      }
      return state;
    }

    case 'verifying': {
      if (event.type !== 'verify-resolved') return state;
      if (event.reopenError) {
        return {
          ...state,
          phase: 'confirmation_pending',
          retryPhase: 'verifying',
          notice: { tone: 'warning', message: event.reopenError }
        };
      }
      const outcome = evaluateLoginOutcome(state.baseline, state.pendingReceipt, event.reconciled, state);
      if (outcome.confirmed) {
        return {
          ...baseFields(state),
          phase: 'confirmed',
          attemptId: null,
          notice: null,
          lastOutcome: outcome,
          confirmedUser: outcome.actualUser,
          outcome
        };
      }
      const observed = outcome.actualUser ? { ...state, lastObservedUserId: outcome.actualUser.id } : state;
      const notice = formatLoginOutcomeNotice(outcome);
      if (
        outcome.kind === 'choose-current-account' ||
        event.reconciled.status === 'unknown' ||
        event.reconciled.status === 'stale'
      ) {
        if (
          !state.verificationChallengeHandled &&
          event.reconciled.status === 'unknown' &&
          event.reconciled.errorInfo?.kind === 'verification-required'
        ) {
          if (state.site !== 'linuxdo') {
            // The identity read was challenged. Keep the original receipt for the next read.
            return {
              ...baseFields(state),
              phase: 'access_challenge',
              attemptId: state.attemptId,
              continuation: {
                kind: 'check',
                pendingReceipt: state.pendingReceipt,
                approvedUserId: state.approvedUserId,
                returnOnUnconfirmed: state.returnOnUnconfirmed
              },
              notice
            };
          }
          return {
            ...state,
            phase: 'session_init',
            challengeVisible: true,
            verificationChallengeHandled: true,
            notice
          };
        }
        return { ...observed, phase: 'confirmation_pending', retryPhase: 'verifying', notice, lastOutcome: outcome };
      }
      const needsYaohuoVerification =
        state.site === 'yaohuo' &&
        state.pendingReceipt.kind === 'uncertain' &&
        state.pendingReceipt.reason === 'yaohuo-risk' &&
        !outcome.actualUser;
      // Keep the candidate on the native form once inspected, so it cannot outlive a WebView account change.
      if (state.returnOnUnconfirmed.kind === 'email' && outcome.kind !== 'ambiguous-baseline-account') {
        return toEmailForm(observed, { enteredAccount: state.returnOnUnconfirmed.enteredAccount, notice });
      }
      const confirmWithoutWebView = state.site === 'linuxdo' && outcome.kind === 'ambiguous-baseline-account';
      if (
        (state.returnOnUnconfirmed.kind === 'site_login_webview' && !confirmWithoutWebView) ||
        needsYaohuoVerification
      ) {
        return toSiteLoginWebView(observed, {
          attemptId: state.attemptId,
          alternate: state.returnOnUnconfirmed.kind === 'site_login_webview' && state.returnOnUnconfirmed.alternate,
          notice,
          lastOutcome: outcome
        });
      }
      return toCustomForm(observed, { notice, lastOutcome: outcome, bumpInlineGeneration: true });
    }
  }
}
