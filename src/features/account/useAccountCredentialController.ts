import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errorMessage } from '@/platform/network/errors';
import {
  CredentialDeletionIncompleteError,
  CredentialVaultError,
  credentialVault,
  emptyCredentialSummaries,
  type CredentialSummaries
} from '@/platform/storage/credentialVault';
import type { CredentialSite } from '@/domain/session/sessionContracts';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import {
  isTrustedLoginFormMessageSource,
  LOGIN_FORM_ADAPTERS,
  parseLoginFormMessage
} from '@/domain/session/loginFormAdapters';
import type { SessionSite } from '@/domain/session/siteSessionState';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticFields,
  type DiagnosticOutcome,
  type DiagnosticTrace
} from '@/platform/diagnostics/diagnosticPolicy';
import {
  finishCredentialFillTraceForWebViewFailure,
  loadCredentialSummariesWithTrace,
  type LoginWebViewFailureReason
} from './credentialDiagnostics';
import { createCredentialFillSession, type LoginFormMessageHandler } from './credentialFillSession';

type CredentialWrite = { owner: AbortSignal };

export function useAccountCredentialController({
  changeLinuxDoPanel,
  changeNodeSeekLoginPanel,
  changeYaohuoLoginPanel,
  canPrepareCredentialFill,
  notify,
  openCustomLogin,
  refreshAccountStatus,
  setYaohuoLoginPrompt,
  webViewBlockMessage
}: {
  changeLinuxDoPanel: (visible: boolean, startAtChallenge?: boolean) => boolean;
  changeNodeSeekLoginPanel: (visible: boolean) => void;
  changeYaohuoLoginPanel: (visible: boolean) => void;
  canPrepareCredentialFill?: (site: CredentialSite) => boolean;
  notify: (message: string) => void;
  openCustomLogin?: (site: SessionSite, fill: boolean) => boolean;
  refreshAccountStatus: (onSiteChecked?: (site: SessionSite) => void | Promise<unknown>) => Promise<unknown>;
  setYaohuoLoginPrompt: (message: string) => void;
  webViewBlockMessage: string;
}) {
  const [credentialSummaries, setCredentialSummaries] = useState<CredentialSummaries>(emptyCredentialSummaries);
  const [fillSession] = useState(createCredentialFillSession);
  const [fillSnapshot, setFillSnapshot] = useState(fillSession.snapshot);
  const [nativeFillPendingSite, setNativeFillPendingSite] = useState<CredentialSite | null>(null);
  const { attempt: credentialFillAttempt, pendingSite: legacyPendingCredentialFillSite } = fillSnapshot;
  const pendingCredentialFillSite = legacyPendingCredentialFillSite ?? nativeFillPendingSite;
  const publishFill = useCallback(() => setFillSnapshot(fillSession.snapshot), [fillSession]);
  const credentialFillAttemptRef = useRef(0);
  const nativeFillGenerationRef = useRef(0);
  const nativeFillSiteRef = useRef<CredentialSite | null>(null);
  const summaryLoadGenerationRef = useRef(0);
  const summaryRevisionRef = useRef({ nodeseek: 0, linuxdo: 0, yaohuo: 0 });
  const lifetimeRef = useRef(new AbortController());
  const pendingWritesRef = useRef(new Set<CredentialWrite>());
  const notifyRef = useCommittedRef(notify);
  const canPrepareCredentialFillRef = useCommittedRef(canPrepareCredentialFill);
  const openCustomLoginRef = useCommittedRef(openCustomLogin);

  useLayoutEffect(() => {
    if (lifetimeRef.current.signal.aborted) lifetimeRef.current = new AbortController();
    const lifetime = lifetimeRef.current;
    const owner = lifetime.signal;
    // Strict effect reconstruction keeps the same logical fill and dispatched writes.
    fillSession.adopt(owner);
    for (const write of pendingWritesRef.current) write.owner = owner;
    return () => lifetime.abort();
  }, [fillSession]);

  const reloadCredentialSummaries = useCallback(async () => {
    const owner = lifetimeRef.current.signal;
    if (owner.aborted) return false;
    const generation = ++summaryLoadGenerationRef.current;
    const revisions = { ...summaryRevisionRef.current };
    const result = await loadCredentialSummariesWithTrace((site) => credentialVault.getSummary(site), {
      generation,
      isCurrent: () =>
        !owner.aborted && lifetimeRef.current.signal === owner && summaryLoadGenerationRef.current === generation,
      isSiteCurrent: (site) => summaryRevisionRef.current[site] === revisions[site]
    });
    if (!result.ok) {
      if (result.summaries) setCredentialSummaries((current) => ({ ...current, ...result.summaries }));
      if ('stale' in result) {
        return false;
      }
      notifyRef.current(`读取保存的登录信息失败：${errorMessage(result.error)}`);
      return false;
    }
    setCredentialSummaries(result.summaries);
    return true;
  }, [notifyRef]);

  const finishCredentialFillTrace = useCallback(
    (
      site: CredentialSite,
      outcome: DiagnosticOutcome,
      fields: DiagnosticFields = {},
      expectedTrace?: DiagnosticTrace
    ) => {
      const current = fillSession.active;
      if (!current || current.site !== site || (expectedTrace && current.trace !== expectedTrace)) {
        return;
      }
      finishDiagnosticTrace(current.trace, outcome, { site, ...fields });
      fillSession.finishTrace(current);
    },
    [fillSession]
  );

  const clearCredentialLoginIntent = useCallback(
    (site: CredentialSite, reason: 'canceled' | 'storage_error' = 'canceled') => {
      if (nativeFillSiteRef.current === site) {
        nativeFillGenerationRef.current += 1;
        nativeFillSiteRef.current = null;
        setNativeFillPendingSite(null);
      }
      finishCredentialFillTrace(site, reason === 'canceled' ? 'canceled' : 'failure', { reason });
      fillSession.close(site);
      publishFill();
    },
    [fillSession, finishCredentialFillTrace, publishFill]
  );

  const fillNativeForm = useCallback(
    async (
      site: CredentialSite,
      onFill: (account: string, secret: string) => void,
      isCurrent?: () => boolean
    ): Promise<boolean> => {
      const owner = lifetimeRef.current.signal;
      if (owner.aborted) return false;
      if (canPrepareCredentialFillRef.current?.(site) === false) return false;
      const generation = ++nativeFillGenerationRef.current;
      nativeFillSiteRef.current = site;
      setNativeFillPendingSite(site);
      const stillActive = () =>
        !owner.aborted &&
        lifetimeRef.current.signal === owner &&
        nativeFillGenerationRef.current === generation &&
        nativeFillSiteRef.current === site &&
        isCurrent?.() !== false;
      const clearNativePending = () => {
        if (nativeFillGenerationRef.current === generation && nativeFillSiteRef.current === site) {
          nativeFillSiteRef.current = null;
          setNativeFillPendingSite(null);
        }
      };
      const trace = beginDiagnosticTrace('credential', 'load', {
        site,
        store: 'secure-store',
        flow: 'foreground',
        generation
      });
      markDiagnosticStage(trace, 'credential', { site, store: 'secure-store', state: 'pending', generation });
      try {
        const credential = await credentialVault.readForFill(site);
        if (!stillActive()) {
          finishDiagnosticTrace(trace, 'stale', { site, reason: 'superseded' });
          return false;
        }
        if (!credential) {
          markDiagnosticStage(trace, 'credential', {
            site,
            store: 'secure-store',
            state: 'empty',
            reason: 'missing_credential'
          });
          finishDiagnosticTrace(trace, 'blocked', { site, reason: 'missing_credential' });
          notifyRef.current('没有可用的保存登录信息，请重新保存。');
          void reloadCredentialSummaries();
          return false;
        }
        markDiagnosticStage(trace, 'credential', { site, store: 'secure-store', state: 'loaded' });
        // Pass (account, secret) positionally so no file outside this controller ever accesses .password.
        // Filling populates the native form inputs only and NEVER auto-submits.
        onFill(credential.account, credential.password);
        markDiagnosticStage(trace, 'apply', { site, state: 'success' });
        finishDiagnosticTrace(trace, 'success', { site });
        notifyRef.current('已填入保存的登录信息，请完成验证后手动登录。');
        return true;
      } catch (error) {
        if (!stillActive()) {
          finishDiagnosticTrace(trace, 'stale', { site, reason: 'superseded' });
          return false;
        }
        const reason = normalizeDiagnosticReason(error);
        markDiagnosticStage(trace, 'credential', {
          site,
          store: 'secure-store',
          state: 'error',
          reason
        });
        finishDiagnosticTrace(trace, reason === 'canceled' ? 'canceled' : 'failure', { site, reason });
        notifyRef.current(`未填入登录信息：${errorMessage(error)}`);
        void reloadCredentialSummaries();
        return false;
      } finally {
        clearNativePending();
      }
    },
    [canPrepareCredentialFillRef, notifyRef, reloadCredentialSummaries]
  );

  const retireCredentialFillDocument = useCallback(
    (site: CredentialSite, attempt: number) => {
      const fill = fillSession.active;
      if (fill?.site !== site || fill.attempt !== attempt) return;
      finishCredentialFillTrace(site, 'stale', { reason: 'stale' }, fill.trace);
      fillSession.consumeForm(site);
      publishFill();
    },
    [fillSession, finishCredentialFillTrace, publishFill]
  );

  const finishCredentialFillForLoginFailure = useCallback(
    (site: CredentialSite, attempt: number, reason: LoginWebViewFailureReason) => {
      const fill = fillSession.active;
      if (!fill || !finishCredentialFillTraceForWebViewFailure(fill, site, attempt, reason)) return;
      fillSession.finishTrace(fill);
      fillSession.consumeForm(site);
      publishFill();
    },
    [fillSession, publishFill]
  );

  useEffect(() => {
    void reloadCredentialSummaries();
  }, [reloadCredentialSummaries]);

  const requestWebViewCredentialFill = useCallback(
    (site: CredentialSite) => {
      const owner = lifetimeRef.current.signal;
      if (owner.aborted) return null;
      if (canPrepareCredentialFillRef.current?.(site) === false) {
        clearCredentialLoginIntent(site);
        return null;
      }

      const previousTrace = fillSession.active;
      if (previousTrace) {
        finishCredentialFillTrace(previousTrace.site, 'stale', { reason: 'superseded' }, previousTrace.trace);
      }
      const attempt = ++credentialFillAttemptRef.current;
      const trace = beginDiagnosticTrace('credential', 'load', {
        site,
        store: 'secure-store',
        flow: 'foreground',
        generation: attempt
      });
      markDiagnosticStage(trace, 'guard', { site, state: 'pending', generation: attempt });
      fillSession.begin({ site, attempt, trace, owner });
      publishFill();
      if (webViewBlockMessage) {
        markDiagnosticStage(trace, 'guard', { site, state: 'failure', reason: 'network_error' });
        finishCredentialFillTrace(site, 'blocked', { reason: 'network_error' }, trace);
        fillSession.consumeForm(site);
        publishFill();
        return null;
      }
      return attempt;
    },
    [
      canPrepareCredentialFillRef,
      clearCredentialLoginIntent,
      fillSession,
      finishCredentialFillTrace,
      publishFill,
      webViewBlockMessage
    ]
  );

  const openAccountLogin = useCallback(
    (site: SessionSite, fill: boolean, startAtChallenge = false) => {
      if (lifetimeRef.current.signal.aborted) return;
      const previousSite = fillSession.site;
      if (previousSite && previousSite !== site) {
        clearCredentialLoginIntent(previousSite);
      }
      if (!fill) {
        clearCredentialLoginIntent(site);
      }
      let opened = true;
      if (site === 'nodeseek') {
        changeNodeSeekLoginPanel(true);
      } else if (site === 'yaohuo') {
        setYaohuoLoginPrompt('');
        changeYaohuoLoginPanel(true);
      } else {
        opened = changeLinuxDoPanel(true, startAtChallenge);
      }
      if (!opened) {
        clearCredentialLoginIntent(site);
        return;
      }
      if (fill) requestWebViewCredentialFill(site);
    },
    [
      changeLinuxDoPanel,
      changeNodeSeekLoginPanel,
      changeYaohuoLoginPanel,
      clearCredentialLoginIntent,
      fillSession,
      requestWebViewCredentialFill,
      setYaohuoLoginPrompt
    ]
  );

  const handleCredentialLoginFormMessage = useCallback<LoginFormMessageHandler>(
    (event, readDocument) => {
      const message = parseLoginFormMessage(event.nativeEvent.data);
      if (!message) {
        return false;
      }
      if (lifetimeRef.current.signal.aborted) return true;
      const site = message.site;
      if (fillSession.site !== site) {
        return true;
      }
      const trustedSource = isTrustedLoginFormMessageSource(message, event.nativeEvent.url);
      const fillState = fillSession.active;
      if (!fillState || fillState.site !== site || fillState.attempt !== message.attempt) {
        return true;
      }
      const webView = readDocument();
      if (!webView) {
        retireCredentialFillDocument(site, fillState.attempt);
        return true;
      }
      const fillTrace = fillState.trace;
      if (message.type === 'login-form-fill') {
        const filled = message.ok && trustedSource;
        markDiagnosticStage(fillTrace, 'apply', {
          site,
          state: filled ? 'success' : 'failure',
          ...(filled ? {} : { reason: 'unsupported' })
        });
        finishCredentialFillTrace(
          site,
          filled ? 'success' : 'blocked',
          filled ? {} : { reason: 'unsupported' },
          fillTrace
        );
        notifyRef.current(filled ? '已填入保存的登录信息，请完成验证后手动提交。' : '表单已变化，请手动登录。');
        return true;
      }
      if (fillSession.pendingSite !== site) {
        return true;
      }
      if (!message.ok || !trustedSource) {
        fillSession.consumeForm(site);
        publishFill();
        if (fillTrace) {
          markDiagnosticStage(fillTrace, 'guard', { site, state: 'failure', reason: 'unsupported' });
          finishCredentialFillTrace(site, 'blocked', { reason: 'unsupported' }, fillTrace);
        }
        notifyRef.current('表单已变化，请手动登录。');
        return true;
      }

      if (fillTrace) {
        markDiagnosticStage(fillTrace, 'guard', { site, state: 'confirmed' });
        markDiagnosticStage(fillTrace, 'credential', { site, store: 'secure-store', state: 'pending' });
      }
      fillSession.consumeForm(site);
      publishFill();
      const canFinish = () => {
        if (
          fillState.owner.aborted ||
          lifetimeRef.current.signal !== fillState.owner ||
          fillSession.active !== fillState
        ) {
          return false;
        }
        if (readDocument() !== webView) {
          retireCredentialFillDocument(site, fillState.attempt);
          return false;
        }
        return true;
      };
      void credentialVault
        .readForFill(site)
        .then((credential) => {
          if (!canFinish()) return;
          if (!credential || fillSession.site !== site) {
            if (!credential) {
              markDiagnosticStage(fillTrace, 'credential', {
                site,
                store: 'secure-store',
                state: 'empty',
                reason: 'missing_credential'
              });
              finishCredentialFillTrace(site, 'blocked', { reason: 'missing_credential' }, fillTrace);
              notifyRef.current('没有可用的保存登录信息，请重新保存。');
              void reloadCredentialSummaries();
            } else {
              finishCredentialFillTrace(site, 'stale', { reason: 'superseded' }, fillTrace);
            }
            return;
          }
          markDiagnosticStage(fillTrace, 'credential', { site, store: 'secure-store', state: 'loaded' });
          webView.injectJavaScript(LOGIN_FORM_ADAPTERS[site].fillScript(credential, fillState.attempt));
          markDiagnosticStage(fillTrace, 'apply', { site, state: 'pending' });
        })
        .catch((error) => {
          if (!canFinish()) return;
          markDiagnosticStage(fillTrace, 'credential', {
            site,
            store: 'secure-store',
            state: 'error',
            reason: 'storage_error'
          });
          finishCredentialFillTrace(site, 'failure', { reason: 'storage_error' }, fillTrace);
          notifyRef.current(`未填入登录信息：${errorMessage(error)}`);
          void reloadCredentialSummaries();
        });
      return true;
    },
    [
      fillSession,
      finishCredentialFillTrace,
      notifyRef,
      publishFill,
      reloadCredentialSummaries,
      retireCredentialFillDocument
    ]
  );

  const handleAccountCenterCommand = useCallback(
    async (command: Exclude<AccountCenterCommand, { type: 'open-user' | 'check-site' }>) => {
      if (lifetimeRef.current.signal.aborted) return;
      if (command.type === 'refresh') {
        await refreshAccountStatus(command.onSiteChecked);
        return;
      }
      if (command.type === 'open-linuxdo-verification') {
        openAccountLogin('linuxdo', false, true);
        return;
      }
      if (command.type === 'open-login' || command.type === 'open-login-with-fill') {
        const fill = command.type === 'open-login-with-fill';
        if (openCustomLoginRef.current) {
          if (fill) {
            if (canPrepareCredentialFillRef.current?.(command.site) === false) {
              openCustomLoginRef.current(command.site, false);
              return;
            }
            const armedGeneration = ++nativeFillGenerationRef.current;
            nativeFillSiteRef.current = command.site;
            setNativeFillPendingSite(command.site);
            const opened = openCustomLoginRef.current(command.site, true);
            if (
              !opened &&
              nativeFillGenerationRef.current === armedGeneration &&
              nativeFillSiteRef.current === command.site
            ) {
              nativeFillSiteRef.current = null;
              setNativeFillPendingSite(null);
            }
            return;
          }
          clearCredentialLoginIntent(command.site);
          openCustomLoginRef.current(command.site, false);
          return;
        }
        openAccountLogin(command.site, fill);
        return;
      }

      const generation = ++summaryRevisionRef.current[command.site];
      if (command.type === 'save-credential') {
        const isAuthenticationRequired = command.allowUnprotected !== true;
        const trace = beginDiagnosticTrace('credential', 'save', {
          site: command.site,
          store: 'secure-store',
          generation,
          isAuthenticationRequired
        });
        markDiagnosticStage(trace, 'guard', { site: command.site, state: 'pending', generation });
        markDiagnosticStage(trace, 'credential', {
          site: command.site,
          state: isAuthenticationRequired ? 'pending' : 'not-required',
          isAuthenticationRequired
        });
        const write = { owner: lifetimeRef.current.signal };
        pendingWritesRef.current.add(write);
        try {
          const summary = await credentialVault.save(command.site, {
            account: command.account,
            password: command.password,
            ...(command.allowUnprotected ? { allowUnprotected: true } : {})
          });
          const didUseBiometric = summary.protection === 'biometric';
          markDiagnosticStage(trace, 'persist', {
            site: command.site,
            store: 'secure-store',
            state: 'saved',
            didUseBiometric
          });
          if (write.owner.aborted || lifetimeRef.current.signal !== write.owner) {
            finishDiagnosticTrace(trace, 'stale', { site: command.site, reason: 'canceled' });
            return;
          }
          setCredentialSummaries((current) => ({ ...current, [command.site]: summary }));
          markDiagnosticStage(trace, 'apply', { site: command.site, state: 'status-updated' });
          finishDiagnosticTrace(trace, 'success', { site: command.site, didUseBiometric });
          notifyRef.current('登录信息已安全保存。');
          return;
        } catch (error) {
          const blocked =
            error instanceof CredentialVaultError &&
            (error.code === 'biometric-unavailable' || error.code === 'invalid-input');
          const reason = blocked ? 'unsupported' : normalizeDiagnosticReason(error);
          markDiagnosticStage(trace, blocked ? 'guard' : 'persist', {
            site: command.site,
            state: 'failure',
            reason
          });
          finishDiagnosticTrace(trace, blocked ? 'blocked' : reason === 'canceled' ? 'canceled' : 'failure', {
            site: command.site,
            reason
          });
          throw error;
        } finally {
          pendingWritesRef.current.delete(write);
          summaryRevisionRef.current[command.site] += 1;
        }
      }

      const trace = beginDiagnosticTrace('credential', 'delete', {
        site: command.site,
        store: 'secure-store',
        generation
      });
      markDiagnosticStage(trace, 'guard', { site: command.site, state: 'confirmed', generation });
      let deleted = false;
      const write = { owner: lifetimeRef.current.signal };
      pendingWritesRef.current.add(write);
      try {
        await credentialVault.delete(command.site);
        deleted = true;
        markDiagnosticStage(trace, 'persist', { site: command.site, store: 'secure-store', state: 'cleared' });
        const summary = await credentialVault.getSummary(command.site);
        if (write.owner.aborted || lifetimeRef.current.signal !== write.owner) {
          finishDiagnosticTrace(trace, 'stale', { site: command.site, reason: 'canceled' });
          return;
        }
        setCredentialSummaries((current) => ({ ...current, [command.site]: summary }));
        markDiagnosticStage(trace, 'apply', { site: command.site, state: 'status-updated' });
        finishDiagnosticTrace(trace, 'success', { site: command.site });
        notifyRef.current('已删除保存的登录信息，当前网站登录未受影响。');
      } catch (error) {
        if (
          error instanceof CredentialDeletionIncompleteError &&
          !write.owner.aborted &&
          lifetimeRef.current.signal === write.owner
        ) {
          setCredentialSummaries((current) => ({ ...current, [command.site]: error.summary }));
        }
        markDiagnosticStage(trace, deleted ? 'apply' : 'persist', {
          site: command.site,
          state: 'error',
          reason: 'storage_error'
        });
        finishDiagnosticTrace(trace, 'failure', { site: command.site, reason: 'storage_error' });
        throw error;
      } finally {
        pendingWritesRef.current.delete(write);
        summaryRevisionRef.current[command.site] += 1;
      }
    },
    [
      canPrepareCredentialFillRef,
      clearCredentialLoginIntent,
      notifyRef,
      openAccountLogin,
      openCustomLoginRef,
      refreshAccountStatus
    ]
  );

  return {
    clearCredentialLoginIntent,
    credentialFillAttempt,
    credentialLoginSite: credentialFillAttempt?.site ?? null,
    credentialSummaries,
    fillNativeForm,
    finishCredentialFillForLoginFailure,
    handleAccountCenterCommand,
    handleCredentialLoginFormMessage,
    nativeFillPendingSite,
    openAccountLogin,
    pendingCredentialFillSite,
    reloadCredentialSummaries,
    requestWebViewCredentialFill,
    retireCredentialFillDocument
  };
}
