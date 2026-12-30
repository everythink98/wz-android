import { useEffect, useLayoutEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { AccountCenterCommand } from '@/domain/session/accountCenter';
import type { CredentialSite as Site } from '@/domain/session/sessionContracts';
import { isTrustedLoginFormMessageSource, parseLoginFormMessage } from '@/domain/session/loginForm';
import { LOGIN_FORM_ADAPTERS } from './loginFormAdapters';
import {
  credentialVault,
  CredentialDeletionIncompleteError,
  emptyCredentialSummaries,
  type CredentialSummaries
} from '@/platform/storage/credentialVault';
import { errorMessage } from '@/platform/network/errors';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import {
  normalizeDiagnosticReason,
  type DiagnosticOutcome,
  type DiagnosticReason
} from '@/platform/diagnostics/diagnosticPolicy';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { createCredentialFillSession, type LoginFormMessageHandler } from './credentialFillSession';
import {
  finishCredentialFillTraceForWebViewFailure,
  loadCredentialSummariesWithTrace,
  type LoginWebViewFailureReason
} from './credentialDiagnostics';

type Inputs = {
  canPrepareCredentialFill: (site: Site) => boolean;
  notify: (message: string) => void;
  webViewBlockMessage: string;
};
type Command = Extract<AccountCenterCommand, { type: 'save-credential' | 'delete-credential' }>;

export function useAccountCredentialController(options: Inputs) {
  const inputs = useCommittedRef(options);
  const [fills] = useState(createCredentialFillSession);
  const [snapshot, display] = useState(fills.snapshot);
  const [credentialSummaries, setSummaries] = useState<CredentialSummaries>(emptyCredentialSummaries);
  const [controller] = useState(() => createCredentialActions(() => inputs.current, fills, display, setSummaries));
  useLayoutEffect(() => controller.connect(), [controller]);
  useEffect(() => {
    void controller.reloadCredentialSummaries();
  }, [controller]);
  return {
    ...snapshot,
    credentialLoginSite: snapshot.credentialFillAttempt?.site ?? null,
    credentialSummaries,
    ...controller.actions
  };
}

function createCredentialActions(
  inputs: () => Inputs,
  fills: ReturnType<typeof createCredentialFillSession>,
  display: (next: typeof fills.snapshot) => void,
  setSummaries: Dispatch<SetStateAction<CredentialSummaries>>
) {
  let mounted = true;
  let load = 0;
  const versions = new Map<Site, number>();
  const notify = (message: string) => inputs().notify(message);
  const allowed = (site: Site) => mounted && inputs().canPrepareCredentialFill(site);

  const reloadCredentialSummaries = async () => {
    const generation = ++load;
    const before = new Map(versions);
    const current = () => mounted && load === generation;
    const siteCurrent = (site: Site) => current() && before.get(site) === versions.get(site);
    const result = await loadCredentialSummariesWithTrace(credentialVault.getSummary, {
      generation,
      isCurrent: current,
      isSiteCurrent: siteCurrent
    });
    if (!current()) return false;
    if (result.summaries) {
      const updates = Object.fromEntries(
        Object.entries(result.summaries).filter(([site]) => siteCurrent(site as Site))
      );
      setSummaries((previous) => ({ ...previous, ...updates }));
    }
    if (!result.ok && 'error' in result) notify('读取保存的登录信息失败：' + errorMessage(result.error));
    return result.ok;
  };
  const writeCredential = async (command: Command) => {
    if (command.type !== 'save-credential' && command.type !== 'delete-credential') return;
    const { site } = command;
    const save = command.type === 'save-credential';
    const version = (versions.get(site) ?? 0) + 1;
    versions.set(site, version);
    const current = () => mounted && versions.get(site) === version;
    const fields = { site, isAuthenticationRequired: save && !command.allowUnprotected };
    const trace = beginDiagnosticTrace('credential', save ? 'save' : 'delete', fields);
    try {
      markDiagnosticStage(trace, 'guard', { site });
      markDiagnosticStage(trace, 'credential', fields);
      const summary = save
        ? await credentialVault.save(site, {
            account: command.account,
            password: command.password,
            allowUnprotected: command.allowUnprotected
          })
        : (await credentialVault.delete(site),
          { site, state: 'missing', hasCredential: false, protection: null } as const);
      markDiagnosticStage(trace, 'persist', { site });
      if (!current()) {
        finishDiagnosticTrace(trace, 'stale', { site, reason: 'stale' });
        return;
      }
      setSummaries((previous) => ({ ...previous, [site]: summary }));
      markDiagnosticStage(trace, 'apply', { site });
      notify(save ? '登录信息已安全保存。' : '已删除保存的登录信息，当前网站登录未受影响。');
      finishDiagnosticTrace(trace, 'success', { site });
    } catch (error) {
      if (current() && error instanceof CredentialDeletionIncompleteError)
        setSummaries((previous) => ({ ...previous, [site]: error.summary }));
      const reason = normalizeDiagnosticReason(error);
      finishDiagnosticTrace(trace, reason === 'canceled' ? 'canceled' : 'failure', { site, reason });
      throw error;
    } finally {
      if (current()) versions.set(site, version + 1);
    }
  };

  const finish = (result: DiagnosticOutcome, reason?: DiagnosticReason) => {
    const active = fills.active;
    if (active) finishDiagnosticTrace(active.trace, result, { site: active.site, reason });
    fills.close();
    if (mounted) display(fills.snapshot);
  };
  const clearCredentialLoginIntent = (site: Site, reason: 'canceled' | 'storage_error' = 'canceled') => {
    if (fills.current?.site === site) finish(reason === 'storage_error' ? 'failure' : 'canceled', reason);
  };
  const begin = (site: Site, mode: 'probing' | 'reading-native') => {
    if (fills.current) finish('stale', 'stale');
    const trace = beginDiagnosticTrace('credential', 'load', { site });
    if (!allowed(site) || (mode === 'probing' && inputs().webViewBlockMessage)) {
      finishDiagnosticTrace(trace, 'blocked', { site });
      return;
    }
    const fill = fills.begin(site, trace, mode);
    display(fills.snapshot);
    return fill;
  };
  const read = async (
    fill: NonNullable<typeof fills.active>,
    current: () => boolean,
    apply: (value: NonNullable<Awaited<ReturnType<typeof credentialVault.readForFill>>>) => void
  ) => {
    const { site, trace } = fill;
    const valid = () => mounted && fills.active === fill && current() && allowed(site);
    if (!valid()) return false;
    try {
      markDiagnosticStage(trace, 'credential', { site, store: 'secure-store' });
      const value = await credentialVault.readForFill(site);
      if (!valid()) return false;
      if (!value || value.site !== site) {
        notify('没有可用的保存登录信息，请重新保存。');
        finish('blocked');
        void reloadCredentialSummaries();
        return false;
      }
      apply(value);
      return true;
    } catch (error) {
      if (valid()) {
        finish('failure', normalizeDiagnosticReason(error));
        notify('未填入登录信息：' + errorMessage(error));
        void reloadCredentialSummaries();
      }
      return false;
    } finally {
      if (mounted && fills.active === fill && !valid()) finish('stale', 'stale');
    }
  };

  const fillNativeForm = async (
    site: Site,
    onFill: (account: string, secret: string, generation: number) => void,
    isCurrent: () => boolean = () => true
  ) => {
    const fill = begin(site, 'reading-native');
    if (!fill) return false;
    return read(fill, isCurrent, (value) => {
      onFill(value.account, value.password, fill.attempt);
      finish('success');
    });
  };
  const isNativeFillPending = (site: Site) => fills.active?.phase === 'reading-native' && fills.active.site === site;
  const prepareNativeFill = (site: Site) => {
    if (fills.current) finish('stale', 'stale');
    fills.prepare(site);
    display(fills.snapshot);
  };

  const requestWebViewCredentialFill = (site: Site) => begin(site, 'probing')?.attempt ?? null;
  const cancelFill = () => {
    if (fills.current) finish('canceled', 'canceled');
  };
  const retireCredentialFillDocument = (site: Site, attempt: number) => {
    if (fills.active?.site === site && fills.active.attempt === attempt) finish('stale', 'stale');
  };
  const finishCredentialFillForLoginFailure = (site: Site, attempt: number, reason: LoginWebViewFailureReason) => {
    if (finishCredentialFillTraceForWebViewFailure(fills.active ?? null, site, attempt, reason)) {
      fills.close();
      display(fills.snapshot);
    }
  };

  const handleCredentialLoginFormMessage: LoginFormMessageHandler = (event, readDocument) => {
    const message = parseLoginFormMessage(event.nativeEvent.data);
    if (!message) return false;
    const { site, attempt, type } = message;
    const fill = fills.active;
    if (!fill || site !== fill.site || attempt !== fill.attempt || fill.phase === 'reading-native') return true;
    if (!message.ok || !isTrustedLoginFormMessageSource(message, event.nativeEvent.url)) {
      finish('blocked');
      notify('表单已变化，请手动登录。');
      return true;
    }
    if (type === 'login-form-fill') {
      if (fill.phase === 'injected') {
        finish('success');
        notify('已填入保存的登录信息，请完成验证后手动提交。');
      }
    } else if (fill.phase === 'probing') {
      const document = readDocument();
      if (!document) {
        finish('stale', 'stale');
        return true;
      }
      fill.phase = 'reading-web';
      void read(
        fill,
        () => readDocument() === document,
        (value) => {
          fill.phase = 'injected';
          document.injectJavaScript(LOGIN_FORM_ADAPTERS[site].fillScript(value, attempt));
        }
      );
    }
    return true;
  };
  return {
    connect() {
      mounted = true;
      return () => {
        mounted = false;
      };
    },
    reloadCredentialSummaries,
    actions: {
      writeCredential,
      prepareNativeFill,
      cancelFill,
      clearCredentialLoginIntent,
      fillNativeForm,
      isNativeFillPending,
      requestWebViewCredentialFill,
      handleCredentialLoginFormMessage,
      retireCredentialFillDocument,
      finishCredentialFillForLoginFailure
    }
  };
}
