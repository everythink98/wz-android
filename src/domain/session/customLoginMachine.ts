import type { UserIdentity } from '@/domain/forum/models';
import type { AccountReconcileResult } from './sessionContracts';
import {
  accountSessionAccess,
  accountSessionIdentityKey,
  type AccountSessionSnapshot,
  type IdentityTrust,
  type SessionSite,
  type SiteSessionStatus
} from './siteSessionState';

export type CustomLoginSite = SessionSite;

export type CustomLoginEntryMode = 'account' | 'fill' | 'cf-recovery' | 'cold-start-otp';

export type YaohuoCaptchaEngine = 'cloudflare' | 'engagelab' | 'aliyun';

export type Stage1CaptchaProvider = 'turnstile' | 'hcaptcha' | 'engagelab' | 'aliyun';

export type DiscourseSecondFactorMethod = 1 | 2;

export type CustomLoginPhase =
  | 'preparing'
  | 'custom_form'
  | 'captcha_popup_stage1'
  | 'clean_submit_stage2'
  | 'two_factor'
  | 'github_oauth'
  | 'browser_otp_wait'
  | 'browser_otp_prepare'
  | 'browser_otp_redeem'
  | 'legacy_webview'
  | 'session_init'
  | 'confirmation_pending'
  | 'verifying'
  | 'confirmed'
  | 'cancelled';

export type CustomFormSubstate = 'form_idle' | 'inline_ready';

export type RevokeStatus = 'revoked' | 'failed' | 'skipped';

export type LegacyWebViewReason =
  | 'cf-recovery'
  | 'user-fallback'
  | 'nodeseek-email-signin'
  | 'nodeseek-risk-403'
  | 'yaohuo-risk'
  | 'cf-challenge'
  | 'two-factor-fallback';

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
  username?: string;
};

export type TurnstileCaptchaPayload = {
  provider: 'turnstile';
  token: string;
  obtainedAt: number;
};

export type HCaptchaPayload = {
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

export type DiscourseSessionReceipt = {
  kind: 'discourse-session';
  site: 'linuxdo';
  userId: string;
  username: string;
};

export type OtpRedirectedReceipt = {
  kind: 'otp-redirected';
  site: 'linuxdo';
};

export type CredentialSubmitReceipt = {
  kind: 'credential-submit';
  site: SessionSite;
  enteredAccount?: string;
  userId?: string;
  username?: string;
};

export type RejectedReceipt = {
  kind: 'rejected';
  site: SessionSite;
  message: string;
  code?: string;
};

export type UncertainReceipt = {
  kind: 'uncertain';
  site: SessionSite;
  reason?: string;
  message?: string;
  enteredAccount?: string;
};

export type LoginSubmissionReceipt =
  DiscourseSessionReceipt | OtpRedirectedReceipt | CredentialSubmitReceipt | RejectedReceipt | UncertainReceipt;

export type LoginOutcomeKind =
  | 'confirmed-login'
  | 'confirmed-switch'
  | 'confirmed-reauth'
  | 'still-previous-account'
  | 'ambiguous-baseline-account'
  | 'still-logged-out'
  | 'unconfirmed';

export type LoginOutcomeEvaluation = {
  kind: LoginOutcomeKind;
  confirmed: boolean;
  actualUser?: UserIdentity;
  previousUserId?: string;
  previousUsername?: string;
  reason?: string;
};

export type NodeSeekSecondFactorChallenge = {
  site: 'nodeseek';
  otpSession: string;
  enteredAccount: string;
};

export type LinuxDoSecondFactorChallenge = {
  site: 'linuxdo';
  enteredAccount: string;
  hCaptchaTempId?: string;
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
  entryMode: CustomLoginEntryMode;
  baseline: InitialAuthBaseline;
  yaohuoEngine: YaohuoCaptchaEngine;
  inlineCaptchaGeneration: number;
  attemptId: string | null;
  notice: CustomLoginNotice | null;
  lastReceipt: LoginSubmissionReceipt | null;
  lastOutcome: LoginOutcomeEvaluation | null;
  linuxDoInitialization?: LinuxDoInitialization;
  revokeStatus?: RevokeStatus;
};

export type CustomLoginPreparingState = CustomLoginBaseState & {
  phase: 'preparing';
  preparationError?: string;
};

export type CustomLoginFormState = CustomLoginBaseState & {
  phase: 'custom_form';
  formSubstate: CustomFormSubstate;
  inlineCaptcha: TurnstileCaptchaPayload | null;
};

export type CustomLoginCaptchaPopupState = CustomLoginBaseState & {
  phase: 'captcha_popup_stage1';
  attemptId: string;
  provider: Exclude<Stage1CaptchaProvider, 'turnstile'>;
  enteredAccount: string;
};

export type CustomLoginStage2State = CustomLoginBaseState & {
  phase: 'clean_submit_stage2';
  submissionDispatched?: true;
  attemptId: string;
  submitKind: 'credentials' | 'two-factor';
  enteredAccount: string;
  captchaPayload: Stage1CaptchaPayload | null;
  twoFactorChallenge: SecondFactorChallenge | null;
  selectedSecondFactorMethod?: DiscourseSecondFactorMethod;
  stageStatusText: string;
};

export type CustomLoginTwoFactorState = CustomLoginBaseState & {
  phase: 'two_factor';
  challenge: SecondFactorChallenge;
  selectedMethod?: DiscourseSecondFactorMethod;
};

export type CustomLoginGitHubOAuthState = CustomLoginBaseState & {
  phase: 'github_oauth';
  attemptId: string;
};

export type CustomLoginBrowserOtpWaitState = CustomLoginBaseState & {
  phase: 'browser_otp_wait';
  attemptId: string;
  fallbackVisible: boolean;
};

export type CustomLoginBrowserOtpPrepareState = CustomLoginBaseState & {
  phase: 'browser_otp_prepare';
  substage: 'preparing-redemption';
  attemptId: string;
};

export type CustomLoginBrowserOtpRedeemState = CustomLoginBaseState & {
  phase: 'browser_otp_redeem';
  submissionDispatched?: true;
  attemptId: string;
};

export type CustomLoginLegacyWebViewState = CustomLoginBaseState & {
  phase: 'legacy_webview';
  attemptId: string;
  legacyReason: LegacyWebViewReason;
  targetUrl?: string;
};

type LoginVerification = {
  attemptId: string;
  verificationChallengeHandled?: true;
  approvedUserId?: string;
  pendingReceipt: LoginSubmissionReceipt;
  returnPhaseOnUnconfirmed: 'custom_form' | 'legacy_webview';
};

export type CustomLoginSessionInitState = CustomLoginBaseState & {
  phase: 'session_init';
  challengeVisible?: boolean;
} & ({ resumeOtp: true; attemptId: string } | ({ resumeOtp?: false } & LoginVerification));

export type CustomLoginVerifyingState = CustomLoginBaseState & LoginVerification & { phase: 'verifying' };

type CustomLoginConfirmationPendingState = Omit<CustomLoginVerifyingState, 'phase'> & {
  phase: 'confirmation_pending';
  retryPhase: 'session_init' | 'verifying';
};

export type CustomLoginConfirmedState = CustomLoginBaseState & {
  phase: 'confirmed';
  confirmedUser: UserIdentity;
  outcome: LoginOutcomeEvaluation;
};

export type CustomLoginCancelledState = CustomLoginBaseState & {
  phase: 'cancelled';
  cancelReason?: string;
};

export type CustomLoginState =
  | CustomLoginPreparingState
  | CustomLoginFormState
  | CustomLoginCaptchaPopupState
  | CustomLoginStage2State
  | CustomLoginTwoFactorState
  | CustomLoginGitHubOAuthState
  | CustomLoginBrowserOtpWaitState
  | CustomLoginBrowserOtpPrepareState
  | CustomLoginBrowserOtpRedeemState
  | CustomLoginLegacyWebViewState
  | CustomLoginSessionInitState
  | CustomLoginVerifyingState
  | CustomLoginConfirmationPendingState
  | CustomLoginConfirmedState
  | CustomLoginCancelledState;

export type CustomLoginEvent =
  | { type: 'stage2-dispatched'; sessionId: string; attemptId: string }
  | { type: 'browser-otp-preflight-challenge' | 'browser-otp-continue'; sessionId: string; attemptId: string }
  | {
      type: 'prepare-ready';
      sessionId: string;
      target?: 'custom_form' | 'legacy_webview' | 'browser_otp_prepare' | 'browser_otp_redeem';
      attemptId?: string;
      restoredBaseline?: InitialAuthBaseline;
      legacyReason?: LegacyWebViewReason;
      targetUrl?: string;
      notice?: CustomLoginNotice | null;
    }
  | {
      type: 'prepare-failed';
      sessionId: string;
      message: string;
      fallbackTarget?: 'custom_form' | 'legacy_webview';
      attemptId?: string;
    }
  | {
      type: 'inline-captcha-ready';
      sessionId: string;
      inlineGeneration: number;
      captcha: TurnstileCaptchaPayload;
    }
  | {
      type: 'inline-captcha-invalidated';
      sessionId: string;
      inlineGeneration?: number;
      remount?: boolean;
      notice?: CustomLoginNotice | null;
    }
  | {
      type: 'select-yaohuo-engine';
      sessionId: string;
      engine: YaohuoCaptchaEngine;
    }
  | {
      type: 'submit-form';
      sessionId: string;
      attemptId: string;
      enteredAccount: string;
    }
  | {
      type: 'captcha-popup-succeeded';
      sessionId: string;
      attemptId: string;
      captchaPayload: Exclude<Stage1CaptchaPayload, TurnstileCaptchaPayload>;
    }
  | {
      type: 'captcha-popup-dismissed';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'captcha-popup-failed';
      sessionId: string;
      attemptId: string;
      message: string;
      tone?: 'warning' | 'error';
    }
  | {
      type: 'stage2-require-2fa';
      sessionId: string;
      attemptId: string;
      challenge: SecondFactorChallenge;
      notice?: CustomLoginNotice | null;
    }
  | {
      type: 'stage2-rejected';
      sessionId: string;
      attemptId: string;
      receipt: RejectedReceipt;
    }
  | {
      type: 'stage2-redirect-legacy';
      sessionId: string;
      attemptId: string;
      reason: Exclude<LegacyWebViewReason, 'cf-recovery' | 'user-fallback' | 'two-factor-fallback'>;
      targetUrl?: string;
      message?: string;
    }
  | {
      type: 'stage2-discourse-session-ok';
      sessionId: string;
      attemptId: string;
      receipt: DiscourseSessionReceipt;
    }
  | {
      type: 'stage2-submit-completed';
      sessionId: string;
      attemptId: string;
      receipt: CredentialSubmitReceipt | UncertainReceipt;
    }
  | {
      type: 'select-two-factor-method';
      sessionId: string;
      method: DiscourseSecondFactorMethod;
    }
  | {
      type: 'submit-two-factor';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'two-factor-back-to-form';
      sessionId: string;
      notice?: CustomLoginNotice | null;
    }
  | {
      type: 'start-github-oauth';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'github-oauth-landed';
      initialized?: boolean;
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'github-oauth-back-to-form';
      sessionId: string;
      notice?: CustomLoginNotice | null;
    }
  | {
      type: 'start-browser-otp';
      sessionId: string;
      attemptId: string;
      proxyEnabled: boolean;
    }
  | {
      type: 'browser-otp-foreground-timeout';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'browser-otp-reopen';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'browser-otp-claimed';
      sessionId: string;
      attemptId: string;
      restoredBaseline?: InitialAuthBaseline;
    }
  | {
      type: 'browser-otp-switch-github';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'browser-otp-cancel-wait';
      sessionId: string;
      notice?: CustomLoginNotice | null;
    }
  | {
      type: 'browser-otp-prepare-ready';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'browser-otp-prepare-failed';
      sessionId: string;
      attemptId: string;
      message: string;
      fallbackToForm?: boolean;
    }
  | {
      type: 'browser-otp-redirected';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'browser-otp-uncertain';
      sessionId: string;
      attemptId: string;
      reason?: string;
      message?: string;
    }
  | {
      type: 'browser-otp-rejected';
      sessionId: string;
      attemptId: string;
      message: string;
    }
  | {
      type: 'open-legacy-webview';
      sessionId: string;
      attemptId: string;
      reason?: LegacyWebViewReason;
      targetUrl?: string;
      notice?: CustomLoginNotice | null;
    }
  | {
      type: 'legacy-webview-login-cleared';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'login-webview-session';
      sessionId: string;
      attemptId: string;
      status: 'navigated' | 'logged-out' | 'initialization-pending' | 'initialization-completed';
    }
  | {
      type: 'legacy-webview-login-detected';
      sessionId: string;
      attemptId: string;
      needsSessionInit: boolean;
    }
  | {
      type: 'legacy-webview-back-to-form';
      sessionId: string;
      notice?: CustomLoginNotice | null;
    }
  | {
      type: 'session-init-completed' | 'session-init-challenge' | 'session-init-challenge-cleared';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'session-init-failed';
      sessionId: string;
      attemptId: string;
      message: string;
    }
  | {
      type: 'retry-confirmation' | 'restart-login';
      sessionId: string;
      attemptId: string;
    }
  | {
      type: 'verify-resolved';
      sessionId: string;
      attemptId: string;
      reconciled: AccountReconcileResult;
      reopenError?: string;
    }
  | {
      type: 'confirm-ambiguous-account';
      sessionId: string;
      attemptId: string;
      needsSessionInit?: boolean;
    }
  | {
      type: 'retry-ambiguous-account';
      sessionId: string;
    }
  | {
      type: 'otp-revoke-settled';
      sessionId: string;
      attemptId?: string;
      revokeStatus: RevokeStatus;
    }
  | {
      type: 'dismiss-notice';
      sessionId: string;
    }
  | {
      type: 'cancel';
      sessionId: string;
      reason?: string;
    };

export type CreateCustomLoginStateOptions = {
  sessionId: string;
  site: CustomLoginSite;
  entryMode: CustomLoginEntryMode;
  baseline: InitialAuthBaseline;
  yaohuoEngine?: YaohuoCaptchaEngine;
  notice?: CustomLoginNotice | null;
  linuxDoInitialization?: LinuxDoInitialization;
};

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

export function createInitialAuthBaseline(
  snapshot: Pick<
    AccountSessionSnapshot,
    'site' | 'status' | 'identityTrust' | 'currentUser' | 'handoffPending' | 'logoutPending'
  >
): InitialAuthBaseline {
  const normalizedSnapshot: AccountSessionSnapshot = {
    site: snapshot.site,
    status: snapshot.status,
    cookieSummary: [],
    isVerifying: false,
    identityTrust: snapshot.identityTrust,
    handoffPending: snapshot.handoffPending,
    logoutPending: snapshot.logoutPending,
    ...(snapshot.currentUser ? { currentUser: snapshot.currentUser } : {})
  };
  const access = accountSessionAccess(normalizedSnapshot);
  const user =
    normalizedSnapshot.status === 'logged-in'
      ? validUserForSite(normalizedSnapshot.site, normalizedSnapshot.currentUser)
      : undefined;
  return {
    site: normalizedSnapshot.site,
    status: normalizedSnapshot.status,
    identityTrust: access.identityTrust,
    identityKey: access.identityKey,
    ...(user ? { userId: user.id, username: user.username } : {})
  };
}

export function normalizeInitialAuthBaseline(value: unknown, expectedSite: SessionSite): InitialAuthBaseline | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Partial<InitialAuthBaseline>;
  if (record.site !== expectedSite) return null;
  if (!record.status || !VALID_SESSION_STATUSES.has(record.status)) return null;
  if (!record.identityTrust || !VALID_IDENTITY_TRUSTS.has(record.identityTrust)) return null;
  const userId = trimNonEmpty(record.userId);
  const username = trimNonEmpty(record.username);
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
    ...(authenticated && userId ? { userId } : {}),
    ...(authenticated && username ? { username } : {})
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

function matchesCredentialSubmitReceipt(receipt: CredentialSubmitReceipt, actualUser: UserIdentity) {
  if (receipt.site !== actualUser.source) return false;
  const receiptUserId = trimNonEmpty(receipt.userId);
  const receiptUsername = trimNonEmpty(receipt.username);
  if (receiptUserId || receiptUsername) {
    if (receiptUserId && receiptUserId !== actualUser.id.trim()) return false;
    if (receiptUsername && receiptUsername.toLowerCase() !== actualUser.username.trim().toLowerCase()) return false;
    return true;
  }
  const entered = trimNonEmpty(receipt.enteredAccount)?.toLowerCase();
  if (!entered) return false;
  return entered === actualUser.id.trim().toLowerCase() || entered === actualUser.username.trim().toLowerCase();
}

function matchesTargetIdentityReceipt(
  receipt: LoginSubmissionReceipt | null | undefined,
  actualUser: UserIdentity
): boolean {
  if (!receipt) return false;
  if (receipt.kind === 'discourse-session') {
    return matchesDiscourseSessionReceipt(receipt, actualUser);
  }
  if (receipt.kind === 'credential-submit') {
    return matchesCredentialSubmitReceipt(receipt, actualUser);
  }
  return false;
}

export function evaluateLoginOutcome(
  baseline: InitialAuthBaseline | null | undefined,
  receipt: LoginSubmissionReceipt | null | undefined,
  reconciled: AccountReconcileResult
): LoginOutcomeEvaluation {
  const previousUserId = baseline?.status === 'logged-in' ? trimNonEmpty(baseline.userId) : undefined;
  const previousUsername = baseline?.status === 'logged-in' ? trimNonEmpty(baseline.username) : undefined;
  const previousMeta = {
    ...(previousUserId ? { previousUserId } : {}),
    ...(previousUsername ? { previousUsername } : {})
  };

  if (reconciled.status === 'unknown') {
    return {
      kind: 'unconfirmed',
      confirmed: false,
      reason: reconciled.error,
      ...previousMeta
    };
  }
  if (reconciled.status === 'stale') {
    return {
      kind: 'unconfirmed',
      confirmed: false,
      reason: 'stale',
      ...previousMeta
    };
  }

  // Explicitly ignore reconciled.status === 'same' | 'changed' and evaluate directly against session.currentUser.
  const session = reconciled.session;
  if (baseline && session.site !== baseline.site) {
    return {
      kind: 'unconfirmed',
      confirmed: false,
      reason: 'site-mismatch',
      ...previousMeta
    };
  }

  const actualUser = session.status === 'logged-in' ? validUserForSite(session.site, session.currentUser) : undefined;
  if (session.status !== 'logged-in' || !actualUser) {
    return {
      kind: 'still-logged-out',
      confirmed: false,
      ...previousMeta
    };
  }

  const hasReceiptIdentity =
    receipt?.kind === 'discourse-session' ||
    (receipt?.kind === 'credential-submit' && Boolean(trimNonEmpty(receipt.userId) || trimNonEmpty(receipt.username)));
  if (hasReceiptIdentity && !matchesTargetIdentityReceipt(receipt, actualUser)) {
    return {
      kind: 'unconfirmed',
      confirmed: false,
      actualUser,
      reason: receipt.kind === 'discourse-session' ? 'discourse-session-mismatch' : 'credential-receipt-mismatch',
      ...previousMeta
    };
  }

  if (baseline && baseline.status !== 'logged-in' && baseline.identityTrust === 'none') {
    return {
      kind: 'confirmed-login',
      confirmed: true,
      actualUser
    };
  }

  if (baseline && baseline.status === 'logged-in' && baseline.identityTrust === 'confirmed' && previousUserId) {
    if (actualUser.id !== previousUserId) {
      return {
        kind: 'confirmed-switch',
        confirmed: true,
        actualUser,
        ...previousMeta
      };
    }
    if (matchesTargetIdentityReceipt(receipt, actualUser)) {
      return {
        kind: 'confirmed-reauth',
        confirmed: true,
        actualUser,
        ...previousMeta
      };
    }
    return {
      kind: 'still-previous-account',
      confirmed: false,
      actualUser,
      ...previousMeta
    };
  }

  if (matchesTargetIdentityReceipt(receipt, actualUser)) {
    return {
      kind: 'confirmed-login',
      confirmed: true,
      actualUser,
      ...previousMeta
    };
  }

  return {
    kind: 'ambiguous-baseline-account',
    confirmed: false,
    actualUser,
    ...previousMeta
  };
}

export function formatLoginOutcomeNotice(outcome: LoginOutcomeEvaluation): CustomLoginNotice | null {
  if (outcome.confirmed) return null;
  if (outcome.kind === 'still-previous-account') {
    const accountLabel = outcome.actualUser ? `@${outcome.actualUser.username}` : '原账号';
    return {
      tone: 'warning',
      message: `当前登录账号仍为 ${accountLabel}，尚未确认切换到新账号，请检查后重试。`
    };
  }
  if (outcome.kind === 'ambiguous-baseline-account') {
    const accountLabel = outcome.actualUser ? `@${outcome.actualUser.username}` : '未知账号';
    return {
      tone: 'warning',
      message: `当前读取到的账号为 ${accountLabel}。由于登录前基线未能核实，请确认这是你要使用的账号，或重新登录。`
    };
  }
  if (outcome.kind === 'still-logged-out') {
    return {
      tone: 'warning',
      message: '站点尚未确认登录状态，请检查凭据或重新完成验证后重试。'
    };
  }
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

export function getCustomLoginInlineProvider(
  site: CustomLoginSite,
  yaohuoEngine: YaohuoCaptchaEngine
): 'turnstile' | null {
  if (site === 'nodeseek') return 'turnstile';
  if (site === 'yaohuo' && yaohuoEngine === 'cloudflare') return 'turnstile';
  return null;
}

export function getCustomLoginPopupProvider(
  site: CustomLoginSite,
  yaohuoEngine: YaohuoCaptchaEngine
): Exclude<Stage1CaptchaProvider, 'turnstile'> | null {
  if (site === 'linuxdo') return 'hcaptcha';
  if (site === 'yaohuo') {
    if (yaohuoEngine === 'engagelab') return 'engagelab';
    if (yaohuoEngine === 'aliyun') return 'aliyun';
  }
  return null;
}

export function canSubmitCustomLoginForm(state: CustomLoginState): boolean {
  if (state.phase !== 'custom_form') return false;
  if (getCustomLoginPopupProvider(state.site, state.yaohuoEngine)) return true;
  return state.formSubstate === 'inline_ready' && state.inlineCaptcha !== null;
}

export function getCustomLoginPrimaryButtonLabel(state: CustomLoginState): string {
  if (state.phase === 'clean_submit_stage2') return state.stageStatusText;
  if (state.phase === 'session_init' || state.phase === 'verifying') return '正在确认登录状态…';
  if (state.phase === 'browser_otp_prepare' || state.phase === 'browser_otp_redeem') return '正在确认浏览器授权…';
  return '登录';
}

export function isCustomLoginAttemptCurrent(state: CustomLoginState, sessionId: string, attemptId?: string): boolean {
  if (state.sessionId !== sessionId) return false;
  if (attemptId !== undefined && state.attemptId !== attemptId) return false;
  return true;
}

export function createCustomLoginState({
  sessionId,
  site,
  entryMode,
  baseline,
  yaohuoEngine = 'cloudflare',
  notice = null,
  linuxDoInitialization
}: CreateCustomLoginStateOptions): CustomLoginState {
  const normalizedBaseline =
    baseline.site === site
      ? {
          ...baseline,
          identityKey:
            baseline.identityKey ||
            accountSessionIdentityKey({
              site,
              status: baseline.status,
              currentUser:
                baseline.status === 'logged-in' && baseline.userId
                  ? {
                      source: site,
                      id: baseline.userId,
                      username: baseline.username || baseline.userId,
                      url: ''
                    }
                  : undefined
            })
        }
      : createUnknownAuthBaseline(site);
  return {
    phase: 'preparing',
    sessionId,
    site,
    entryMode,
    baseline: normalizedBaseline,
    yaohuoEngine,
    inlineCaptchaGeneration: 1,
    attemptId: null,
    notice,
    lastReceipt: null,
    lastOutcome: null,
    ...(linuxDoInitialization ? { linuxDoInitialization } : {})
  };
}

function baseFields(state: CustomLoginBaseState): CustomLoginBaseState {
  return {
    sessionId: state.sessionId,
    site: state.site,
    entryMode: state.entryMode,
    baseline: state.baseline,
    yaohuoEngine: state.yaohuoEngine,
    inlineCaptchaGeneration: state.inlineCaptchaGeneration,
    attemptId: state.attemptId,
    notice: state.notice,
    lastReceipt: state.lastReceipt,
    lastOutcome: state.lastOutcome,
    ...(state.linuxDoInitialization ? { linuxDoInitialization: state.linuxDoInitialization } : {}),
    ...(state.revokeStatus ? { revokeStatus: state.revokeStatus } : {})
  };
}

function verificationFields(state: CustomLoginBaseState & LoginVerification): CustomLoginBaseState & LoginVerification {
  return {
    ...baseFields(state),
    attemptId: state.attemptId,
    pendingReceipt: state.pendingReceipt,
    returnPhaseOnUnconfirmed: state.returnPhaseOnUnconfirmed,
    ...(state.verificationChallengeHandled ? { verificationChallengeHandled: true } : {}),
    ...(state.approvedUserId ? { approvedUserId: state.approvedUserId } : {})
  };
}

function toCustomForm(
  state: CustomLoginState,
  overrides: {
    baseline?: InitialAuthBaseline;
    notice?: CustomLoginNotice | null;
    lastReceipt?: LoginSubmissionReceipt | null;
    lastOutcome?: LoginOutcomeEvaluation | null;
    bumpInlineGeneration?: boolean;
  } = {}
): CustomLoginFormState {
  const base = baseFields(state);
  return {
    ...base,
    phase: 'custom_form',
    attemptId: null,
    formSubstate: 'form_idle',
    inlineCaptcha: null,
    inlineCaptchaGeneration: overrides.bumpInlineGeneration
      ? base.inlineCaptchaGeneration + 1
      : base.inlineCaptchaGeneration,
    baseline: overrides.baseline ?? base.baseline,
    notice: overrides.notice !== undefined ? overrides.notice : base.notice,
    lastReceipt: overrides.lastReceipt !== undefined ? overrides.lastReceipt : base.lastReceipt,
    lastOutcome: overrides.lastOutcome !== undefined ? overrides.lastOutcome : base.lastOutcome
  };
}

function matchesAttempt(state: CustomLoginState, attemptId: string | undefined) {
  return Boolean(attemptId) && state.attemptId === attemptId;
}

export function reduceCustomLoginState(state: CustomLoginState, event: CustomLoginEvent): CustomLoginState {
  if (event.sessionId !== state.sessionId) return state;

  if (event.type === 'stage2-dispatched') {
    if (
      (state.phase !== 'clean_submit_stage2' && state.phase !== 'browser_otp_redeem') ||
      state.attemptId !== event.attemptId ||
      state.submissionDispatched
    )
      return state;
    return { ...state, submissionDispatched: true };
  }

  if (event.type === 'otp-revoke-settled') {
    if (state.phase === 'cancelled') return state;
    return {
      ...state,
      revokeStatus: event.revokeStatus
    };
  }

  if (state.phase === 'confirmed' || state.phase === 'cancelled') {
    return state;
  }

  if (event.type === 'cancel') {
    return {
      ...baseFields(state),
      phase: 'cancelled',
      attemptId: null,
      ...(event.reason ? { cancelReason: event.reason } : {})
    };
  }

  if (event.type === 'dismiss-notice') {
    if (!state.notice) return state;
    return { ...state, notice: null };
  }

  if (event.type === 'retry-ambiguous-account') {
    if (state.phase !== 'custom_form' || state.lastOutcome?.kind !== 'ambiguous-baseline-account') return state;
    return { ...state, notice: null, lastOutcome: null, lastReceipt: null };
  }

  if (event.type === 'login-webview-session') {
    if (
      (state.site !== 'linuxdo' && event.status !== 'navigated') ||
      (state.phase !== 'legacy_webview' && state.phase !== 'github_oauth') ||
      !matchesAttempt(state, event.attemptId)
    )
      return state;

    if (event.status === 'logged-out') {
      return state.linuxDoInitialization ? state : { ...state, linuxDoInitialization: 'check-after-logout' };
    }
    if (event.status !== 'navigated') {
      const linuxDoInitialization = event.status === 'initialization-pending' ? 'pending' : undefined;
      return state.linuxDoInitialization === linuxDoInitialization ? state : { ...state, linuxDoInitialization };
    }

    if (!state.lastOutcome && !state.lastReceipt) return state;
    return {
      ...state,
      notice: state.lastOutcome ? null : state.notice,
      lastOutcome: null,
      lastReceipt: null
    };
  }

  if (
    event.type === 'confirm-ambiguous-account' &&
    (state.phase === 'custom_form' || state.phase === 'legacy_webview')
  ) {
    const attemptId = trimNonEmpty(event.attemptId);
    if (
      !attemptId ||
      !state.lastReceipt ||
      state.lastOutcome?.kind !== 'ambiguous-baseline-account' ||
      !state.lastOutcome.actualUser
    ) {
      return state;
    }
    const initialize =
      state.site === 'linuxdo' && (event.needsSessionInit || state.linuxDoInitialization === 'pending');
    return {
      ...baseFields(state),
      ...(initialize ? { phase: 'session_init', linuxDoInitialization: 'pending' } : { phase: 'verifying' }),
      attemptId,
      notice: null,
      approvedUserId: state.lastOutcome.actualUser.id,
      pendingReceipt: state.lastReceipt,
      returnPhaseOnUnconfirmed: state.phase
    };
  }

  switch (state.phase) {
    case 'preparing': {
      if (state.preparationError) return state;
      if (event.type === 'prepare-ready') {
        const baseline =
          event.restoredBaseline && event.restoredBaseline.site === state.site
            ? event.restoredBaseline
            : state.baseline;
        const target =
          event.target ??
          (state.entryMode === 'cf-recovery'
            ? 'legacy_webview'
            : state.entryMode === 'cold-start-otp'
              ? 'browser_otp_prepare'
              : 'custom_form');
        if (target === 'legacy_webview') {
          const attemptId = trimNonEmpty(event.attemptId);
          if (!attemptId) return state;
          return {
            ...baseFields(state),
            phase: 'legacy_webview',
            baseline,
            attemptId,
            legacyReason: event.legacyReason ?? (state.entryMode === 'cf-recovery' ? 'cf-recovery' : 'user-fallback'),
            ...(event.targetUrl ? { targetUrl: event.targetUrl } : {}),
            notice: event.notice !== undefined ? event.notice : state.notice
          };
        }
        if (target === 'browser_otp_prepare') {
          const attemptId = trimNonEmpty(event.attemptId);
          if (state.site !== 'linuxdo' || !attemptId) return state;
          return {
            ...baseFields(state),
            phase: 'browser_otp_prepare',
            substage: 'preparing-redemption',
            baseline,
            attemptId,
            notice: event.notice !== undefined ? event.notice : null
          };
        }
        if (target === 'browser_otp_redeem') {
          const attemptId = trimNonEmpty(event.attemptId);
          if (state.site !== 'linuxdo' || !attemptId) return state;
          return {
            ...baseFields(state),
            phase: 'browser_otp_redeem',
            baseline,
            attemptId,
            notice: event.notice !== undefined ? event.notice : null
          };
        }
        return toCustomForm(state, {
          baseline,
          notice: event.notice !== undefined ? event.notice : state.notice
        });
      }
      if (event.type === 'prepare-failed') {
        const notice: CustomLoginNotice = { tone: 'error', message: event.message };
        if (event.fallbackTarget === 'legacy_webview') {
          const attemptId = trimNonEmpty(event.attemptId);
          if (!attemptId) return { ...state, preparationError: event.message };
          return {
            ...baseFields(state),
            phase: 'legacy_webview',
            attemptId,
            legacyReason: state.entryMode === 'cf-recovery' ? 'cf-recovery' : 'user-fallback',
            notice
          };
        }
        return event.fallbackTarget === 'custom_form'
          ? toCustomForm(state, { notice })
          : { ...state, preparationError: event.message };
      }
      return state;
    }

    case 'custom_form': {
      if (event.type === 'inline-captcha-ready') {
        if (!getCustomLoginInlineProvider(state.site, state.yaohuoEngine)) return state;
        if (event.inlineGeneration !== state.inlineCaptchaGeneration) return state;
        if (!trimNonEmpty(event.captcha.token)) return state;
        // LIVE-ACCOUNT-02: Inline Turnstile ready NEVER auto-transitions to submit.
        return {
          ...state,
          formSubstate: 'inline_ready',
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
          formSubstate: 'form_idle',
          inlineCaptcha: null,
          inlineCaptchaGeneration:
            event.remount === true ? state.inlineCaptchaGeneration + 1 : state.inlineCaptchaGeneration,
          notice: event.notice === undefined ? state.notice : event.notice && { ...event.notice, source: 'captcha' }
        };
      }
      if (event.type === 'select-yaohuo-engine') {
        if (state.site !== 'yaohuo' || event.engine === state.yaohuoEngine) return state;
        return {
          ...state,
          yaohuoEngine: event.engine,
          formSubstate: 'form_idle',
          inlineCaptcha: null,
          notice: state.notice?.source === 'captcha' ? null : state.notice,
          inlineCaptchaGeneration: state.inlineCaptchaGeneration + 1
        };
      }
      if (event.type === 'submit-form') {
        const attemptId = trimNonEmpty(event.attemptId);
        if (!attemptId) return state;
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
        if (state.formSubstate !== 'inline_ready' || !state.inlineCaptcha) {
          return {
            ...state,
            notice: { tone: 'warning', message: '请先完成人机验证后再点击登录。' }
          };
        }
        return {
          ...baseFields(state),
          phase: 'clean_submit_stage2',
          attemptId,
          inlineCaptchaGeneration: state.inlineCaptchaGeneration + 1,
          submitKind: 'credentials',
          enteredAccount,
          captchaPayload: state.inlineCaptcha,
          twoFactorChallenge: null,
          stageStatusText: '已取得验证参数，正在等待站点确认…',
          notice: null,
          lastOutcome: null
        };
      }
      if (event.type === 'start-github-oauth') {
        const attemptId = trimNonEmpty(event.attemptId);
        if (state.site !== 'linuxdo' || !attemptId) return state;
        return {
          ...baseFields(state),
          phase: 'github_oauth',
          attemptId,
          notice: null,
          lastOutcome: null
        };
      }
      if (event.type === 'start-browser-otp') {
        const attemptId = trimNonEmpty(event.attemptId);
        if (state.site !== 'linuxdo' || !attemptId) return state;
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
          attemptId,
          fallbackVisible: false,
          notice: null,
          lastOutcome: null
        };
      }
      if (event.type === 'open-legacy-webview') {
        const attemptId = trimNonEmpty(event.attemptId);
        if (!attemptId) return state;
        return {
          ...baseFields(state),
          phase: 'legacy_webview',
          attemptId,
          legacyReason: event.reason ?? 'user-fallback',
          ...(event.targetUrl ? { targetUrl: event.targetUrl } : {}),
          notice: event.notice !== undefined ? event.notice : null,
          lastOutcome: null
        };
      }
      return state;
    }

    case 'captcha_popup_stage1': {
      if (!('attemptId' in event) || !matchesAttempt(state, event.attemptId)) return state;
      if (event.type === 'captcha-popup-succeeded') {
        if (event.captchaPayload.provider !== state.provider) return state;
        return {
          ...baseFields(state),
          phase: 'clean_submit_stage2',
          attemptId: state.attemptId,
          submitKind: 'credentials',
          enteredAccount: state.enteredAccount,
          captchaPayload: event.captchaPayload,
          twoFactorChallenge: null,
          stageStatusText: '已取得验证参数，正在等待站点确认…',
          notice: null
        };
      }
      if (event.type === 'captcha-popup-dismissed') {
        return toCustomForm(state, { notice: null });
      }
      if (event.type === 'captcha-popup-failed') {
        return toCustomForm(state, {
          notice: { tone: event.tone ?? 'warning', message: event.message }
        });
      }
      return state;
    }

    case 'clean_submit_stage2': {
      if (!('attemptId' in event) || !matchesAttempt(state, event.attemptId)) return state;
      if (event.type === 'stage2-require-2fa') {
        if (event.challenge.site !== state.site) return state;
        return {
          ...baseFields(state),
          phase: 'two_factor',
          attemptId: null,
          challenge: event.challenge,
          ...(event.challenge.site === 'linuxdo'
            ? { selectedMethod: event.challenge.defaultMethod ?? state.selectedSecondFactorMethod ?? 1 }
            : {}),
          notice: event.notice !== undefined ? event.notice : null
        };
      }
      if (event.type === 'stage2-rejected') {
        return toCustomForm(state, {
          notice: { tone: 'error', message: event.receipt.message },
          lastReceipt: event.receipt,
          bumpInlineGeneration: true
        });
      }
      if (event.type === 'stage2-redirect-legacy') {
        return {
          ...baseFields(state),
          phase: 'legacy_webview',
          attemptId: state.attemptId,
          legacyReason: event.reason,
          ...(event.targetUrl ? { targetUrl: event.targetUrl } : {}),
          notice: event.message ? { tone: 'info', message: event.message } : null
        };
      }
      if (event.type === 'stage2-discourse-session-ok') {
        if (state.site !== 'linuxdo') return state;
        return {
          ...baseFields(state),
          phase: 'session_init',
          attemptId: state.attemptId,
          pendingReceipt: event.receipt,
          lastReceipt: event.receipt,
          returnPhaseOnUnconfirmed: 'custom_form',
          notice: null
        };
      }
      if (event.type === 'stage2-submit-completed') {
        const challenged =
          state.site === 'linuxdo' && event.receipt.kind === 'uncertain' && event.receipt.reason === 'cf-challenge';
        const initializeSession = challenged || (state.site === 'linuxdo' && state.linuxDoInitialization === 'pending');
        return {
          ...baseFields(state),
          ...(initializeSession ? { phase: 'session_init', challengeVisible: challenged } : { phase: 'verifying' }),
          attemptId: state.attemptId,
          pendingReceipt: event.receipt,
          lastReceipt: event.receipt,
          returnPhaseOnUnconfirmed: 'custom_form',
          notice: null
        };
      }
      return state;
    }

    case 'two_factor': {
      if (event.type === 'select-two-factor-method') {
        if (state.challenge.site !== 'linuxdo') return state;
        if (state.challenge.availableMethods && !state.challenge.availableMethods.includes(event.method)) return state;
        return {
          ...state,
          selectedMethod: event.method
        };
      }
      if (event.type === 'submit-two-factor') {
        const attemptId = trimNonEmpty(event.attemptId);
        if (!attemptId) return state;
        if (
          state.challenge.site === 'linuxdo' &&
          state.challenge.availableMethods &&
          !state.challenge.availableMethods.includes(state.selectedMethod ?? 1)
        )
          return state;
        return {
          ...baseFields(state),
          phase: 'clean_submit_stage2',
          attemptId,
          submitKind: 'two-factor',
          enteredAccount: state.challenge.enteredAccount,
          captchaPayload: null,
          twoFactorChallenge: state.challenge,
          ...(state.challenge.site === 'linuxdo' ? { selectedSecondFactorMethod: state.selectedMethod ?? 1 } : {}),
          stageStatusText: '正在提交二步验证…',
          notice: null
        };
      }
      if (event.type === 'two-factor-back-to-form') {
        return toCustomForm(state, {
          notice: event.notice !== undefined ? event.notice : null,
          bumpInlineGeneration: true
        });
      }
      if (event.type === 'open-legacy-webview') {
        const attemptId = trimNonEmpty(event.attemptId);
        if (!attemptId) return state;
        return {
          ...baseFields(state),
          phase: 'legacy_webview',
          attemptId,
          legacyReason: event.reason ?? 'two-factor-fallback',
          ...(event.targetUrl ? { targetUrl: event.targetUrl } : {}),
          notice: event.notice !== undefined ? event.notice : null
        };
      }
      return state;
    }

    case 'github_oauth': {
      if (event.type === 'github-oauth-landed') {
        if (!matchesAttempt(state, event.attemptId)) return state;
        const receipt: UncertainReceipt = {
          kind: 'uncertain',
          site: 'linuxdo',
          reason: 'github-oauth'
        };
        return {
          ...baseFields(state),
          ...(event.initialized
            ? { phase: 'verifying', linuxDoInitialization: undefined }
            : { phase: 'session_init', linuxDoInitialization: 'pending' }),
          attemptId: state.attemptId,
          pendingReceipt: receipt,
          lastReceipt: receipt,
          returnPhaseOnUnconfirmed: 'custom_form',
          notice: null
        };
      }
      if (event.type === 'github-oauth-back-to-form') {
        return toCustomForm(state, {
          notice: event.notice !== undefined ? event.notice : null
        });
      }
      return state;
    }

    case 'browser_otp_wait': {
      if (event.type === 'browser-otp-foreground-timeout') {
        if (!matchesAttempt(state, event.attemptId)) return state;
        return {
          ...state,
          fallbackVisible: true
        };
      }
      if (event.type === 'browser-otp-reopen') {
        const attemptId = trimNonEmpty(event.attemptId);
        if (!attemptId) return state;
        return {
          ...state,
          attemptId,
          fallbackVisible: false,
          notice: null
        };
      }
      if (event.type === 'browser-otp-claimed') {
        if (!matchesAttempt(state, event.attemptId)) return state;
        const baseline =
          event.restoredBaseline && event.restoredBaseline.site === state.site
            ? event.restoredBaseline
            : state.baseline;
        return {
          ...baseFields(state),
          phase: 'browser_otp_prepare',
          substage: 'preparing-redemption',
          baseline,
          attemptId: state.attemptId,
          notice: null
        };
      }
      if (event.type === 'browser-otp-switch-github') {
        const attemptId = trimNonEmpty(event.attemptId);
        if (!attemptId) return state;
        return {
          ...baseFields(state),
          phase: 'github_oauth',
          attemptId,
          notice: null
        };
      }
      if (event.type === 'browser-otp-cancel-wait') {
        return toCustomForm(state, {
          notice: event.notice !== undefined ? event.notice : null
        });
      }
      return state;
    }

    case 'browser_otp_prepare': {
      if (!('attemptId' in event) || !matchesAttempt(state, event.attemptId)) return state;
      if (event.type === 'browser-otp-prepare-ready') {
        return {
          ...baseFields(state),
          phase: 'browser_otp_redeem',
          attemptId: state.attemptId,
          notice: null
        };
      }
      if (event.type === 'browser-otp-prepare-failed') {
        return event.fallbackToForm
          ? toCustomForm(state, { notice: { tone: 'error', message: event.message } })
          : { ...baseFields(state), phase: 'preparing', preparationError: event.message };
      }
      return state;
    }

    case 'browser_otp_redeem': {
      if (!('attemptId' in event) || !matchesAttempt(state, event.attemptId)) return state;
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
        const receipt: OtpRedirectedReceipt = {
          kind: 'otp-redirected',
          site: 'linuxdo'
        };
        return {
          ...baseFields(state),
          phase: 'session_init',
          attemptId: state.attemptId,
          pendingReceipt: receipt,
          lastReceipt: receipt,
          returnPhaseOnUnconfirmed: 'custom_form',
          notice: null
        };
      }
      if (event.type === 'browser-otp-uncertain') {
        const receipt: UncertainReceipt = {
          kind: 'uncertain',
          site: 'linuxdo',
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.message ? { message: event.message } : {})
        };
        const challenged = event.reason === 'cf-challenge';
        const initializeSession = challenged || state.linuxDoInitialization === 'pending';
        return {
          ...baseFields(state),
          ...(initializeSession ? { phase: 'session_init', challengeVisible: challenged } : { phase: 'verifying' }),
          attemptId: state.attemptId,
          pendingReceipt: receipt,
          lastReceipt: receipt,
          returnPhaseOnUnconfirmed: 'custom_form',
          notice: null
        };
      }
      if (event.type === 'browser-otp-rejected') {
        const receipt: RejectedReceipt = {
          kind: 'rejected',
          site: 'linuxdo',
          message: event.message
        };
        return toCustomForm(state, {
          notice: { tone: 'error', message: event.message },
          lastReceipt: receipt
        });
      }
      return state;
    }

    case 'legacy_webview': {
      if (event.type === 'legacy-webview-login-cleared') {
        if (!matchesAttempt(state, event.attemptId)) return state;
        return {
          ...state,
          baseline: createInitialAuthBaseline({ site: state.site, status: 'anonymous', identityTrust: 'none' }),
          linuxDoInitialization: undefined,
          notice: null,
          lastReceipt: null,
          lastOutcome: null
        };
      }
      if (event.type === 'legacy-webview-login-detected') {
        if (!matchesAttempt(state, event.attemptId)) return state;
        const receipt: UncertainReceipt = {
          kind: 'uncertain',
          site: state.site,
          reason: 'legacy-webview'
        };
        if (event.needsSessionInit && state.site === 'linuxdo') {
          return {
            ...baseFields(state),
            phase: 'session_init',
            linuxDoInitialization: 'pending',
            attemptId: state.attemptId,
            pendingReceipt: receipt,
            lastReceipt: receipt,
            returnPhaseOnUnconfirmed: 'legacy_webview',
            notice: null
          };
        }
        return {
          ...baseFields(state),
          phase: 'verifying',
          linuxDoInitialization: undefined,
          attemptId: state.attemptId,
          pendingReceipt: receipt,
          lastReceipt: receipt,
          returnPhaseOnUnconfirmed: 'legacy_webview',
          notice: null
        };
      }
      if (event.type === 'legacy-webview-back-to-form') {
        if (state.entryMode === 'cf-recovery') return state;
        return toCustomForm(state, {
          notice: event.notice !== undefined ? event.notice : null,
          bumpInlineGeneration: true
        });
      }
      return state;
    }

    case 'session_init': {
      if (!('attemptId' in event) || !matchesAttempt(state, event.attemptId)) return state;
      if (event.type === 'session-init-challenge' || event.type === 'session-init-challenge-cleared') {
        const challengeVisible = event.type === 'session-init-challenge';
        return Boolean(state.challengeVisible) === challengeVisible ? state : { ...state, challengeVisible };
      }
      if (state.resumeOtp) {
        if (event.type === 'browser-otp-continue' && !state.challengeVisible)
          return {
            ...baseFields(state),
            phase: 'browser_otp_prepare',
            substage: 'preparing-redemption',
            attemptId: state.attemptId
          };
        if (event.type === 'session-init-failed')
          return toCustomForm(state, { notice: { tone: 'warning', message: event.message } });
        return state;
      }
      if (event.type === 'session-init-completed') {
        return {
          ...verificationFields(state),
          phase: 'verifying',
          linuxDoInitialization: undefined,
          notice: null
        };
      }
      if (event.type === 'session-init-failed') {
        const notice: CustomLoginNotice = { tone: 'warning', message: event.message };
        return { ...verificationFields(state), phase: 'confirmation_pending', retryPhase: 'session_init', notice };
      }
      return state;
    }

    case 'confirmation_pending': {
      if (!('attemptId' in event) || !matchesAttempt(state, event.attemptId)) return state;
      if (event.type === 'retry-confirmation')
        return {
          ...verificationFields(state),
          ...(state.retryPhase === 'session_init' ? { phase: 'session_init' } : { phase: 'verifying' }),
          notice: null
        };
      if (event.type === 'restart-login') return toCustomForm(state, { notice: null, bumpInlineGeneration: true });
      return state;
    }

    case 'verifying': {
      if (event.type !== 'verify-resolved' || !matchesAttempt(state, event.attemptId)) return state;
      if (event.reopenError)
        return {
          ...state,
          phase: 'confirmation_pending',
          retryPhase: 'verifying',
          notice: { tone: 'warning', message: event.reopenError }
        };
      let outcome = evaluateLoginOutcome(state.baseline, state.pendingReceipt, event.reconciled);
      if (
        state.approvedUserId &&
        outcome.actualUser &&
        (outcome.confirmed || outcome.kind === 'ambiguous-baseline-account')
      ) {
        const confirmed = outcome.actualUser.id === state.approvedUserId;
        outcome = { ...outcome, confirmed, kind: confirmed ? 'confirmed-login' : 'ambiguous-baseline-account' };
      }
      if (outcome.confirmed && outcome.actualUser) {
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
      const notice = formatLoginOutcomeNotice(outcome);
      if (event.reconciled.status === 'unknown' || event.reconciled.status === 'stale') {
        if (
          state.site === 'linuxdo' &&
          !state.verificationChallengeHandled &&
          event.reconciled.status === 'unknown' &&
          event.reconciled.errorInfo?.kind === 'verification-required'
        ) {
          return {
            ...state,
            phase: 'session_init',
            challengeVisible: true,
            verificationChallengeHandled: true,
            notice
          };
        }
        return { ...state, phase: 'confirmation_pending', retryPhase: 'verifying', notice, lastOutcome: outcome };
      }
      const needsYaohuoVerification =
        state.site === 'yaohuo' &&
        state.pendingReceipt.kind === 'uncertain' &&
        state.pendingReceipt.reason === 'yaohuo-risk' &&
        !outcome.actualUser;
      // Keep the candidate on the native form once inspected, so it cannot outlive a WebView account change.
      const confirmWithoutWebView = state.site === 'linuxdo' && outcome.kind === 'ambiguous-baseline-account';
      if ((state.returnPhaseOnUnconfirmed === 'legacy_webview' && !confirmWithoutWebView) || needsYaohuoVerification) {
        return {
          ...baseFields(state),
          phase: 'legacy_webview',
          attemptId: state.attemptId,
          legacyReason: needsYaohuoVerification
            ? 'yaohuo-risk'
            : state.entryMode === 'cf-recovery'
              ? 'cf-recovery'
              : 'user-fallback',
          notice,
          lastOutcome: outcome
        };
      }
      return toCustomForm(state, {
        notice,
        lastOutcome: outcome,
        bumpInlineGeneration: true
      });
    }
  }
}
