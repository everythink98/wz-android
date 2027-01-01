import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { sessionSources, sourceCatalog, type SessionSource as Site } from '@/domain/forum/sourceCatalog';
import {
  accountCheck,
  accountSessionIdentityKey,
  accountSessionSnapshotFromEvent,
  accountSessionSnapshotFromObservation,
  createAccountSessionSnapshot,
  createAccountSessionViewModel,
  type AccountSessionSnapshot as Snapshot,
  type ScopedSiteSessionEvent,
  type SiteSessionViewModels
} from '@/domain/session/siteSessionState';
import {
  accountAwaitingChoice,
  mayRequireLoginChoice,
  resolveLoginVerification,
  type CustomLoginState,
  type CustomLoginVerifyingState
} from '@/domain/session/customLoginMachine';
import type { AccountReconcileResult } from '@/domain/session/sessionContracts';
import {
  beginDiagnosticTrace,
  finishDiagnosticTrace,
  markDiagnosticStage,
  withDiagnosticFetcher
} from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason, type DiagnosticTrace } from '@/platform/diagnostics/diagnosticPolicy';
import { cookieNamesFromHeader } from '@/platform/network/cookieHeaderNames';
import { errorMessage, isCanceledRequest } from '@/platform/network/errors';
import { observeManagedLogin, readManagedCookieHeader } from '@/platform/network/managedCookies';
import type { Fetcher } from '@/platform/network/request';
import { CancelledError, type QueryClient } from '@tanstack/react-query';
import {
  AccountSessionWritePendingError,
  loadAccountSessionSnapshot,
  markAccountSessionHandoffPending,
  loadPendingAccountMigrations,
  saveAccountSessionSnapshot,
  savePendingAccountMigrations
} from '@/platform/storage/accountSessionStore';
import { readAccountStatus } from '@/sources/accountRead';
import { sourceErrorFromUnknown } from '@/sources/sourceErrors';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { forumQueryKeys } from '@/platform/query/serverState';
import { retainForumWriteReceipts } from '@/forum/forumWrites';
import { removeUnconfirmedForumSourceQueries, resetForumSourceQueries } from './sessionQueryOwnership';
import { nodeSeekLoginCookies } from './accountSessionSnapshot';

type Result = AccountReconcileResult & { persisted?: boolean; nextLogin?: CustomLoginState };
type Activity = 'logout' | 'handoff' | 'restore-failed' | 'restore-retrying' | undefined;
type Inputs = {
  appActive?: boolean;
  restoreNetwork?: string | null;
  accountActivity(site: Site): Activity;
  isSessionTransitionPending(site: Site): boolean;
  isSourceIdentityReady(site: Site): boolean;
  enabledSources: readonly Site[];
  enabledSourcesReady: boolean;
  initialIdentitiesReady?: boolean;
  getLinuxDoUserAgent(): string;
  getNodeSeekUserAgent(): string;
  fetcher: Fetcher;
  notify(message: string): void;
  onAccountStatusChanged(site: Site): void;
  readManagedCookieHeader?: CookieReader;
};
type CookieReader = NonNullable<Parameters<typeof readAccountStatus>[1]['readManagedCookieHeader']>;
type ProbeOptions = {
  initialRestore?: boolean;
  previousLinuxDoAccount?: string;
  publishAnonymous?: boolean;
  yaohuoIdentityOnly?: boolean;
  foreground?: boolean;
  signal?: AbortSignal;
  isCurrent?(): boolean;
  surfaceGeneration?: number;
  parentTraceId?: string;
  beforeProbe?(): Promise<void>;
  attempt?: CustomLoginVerifyingState;
  clearPendingLogout?(owns: () => boolean): Promise<boolean>;
  prepareReadRecheck?(): { ready: Promise<void>; release(): Promise<void> };
};
type Refresh = { reconcile(site: Site): Promise<Result>; onSiteChecked?(site: Site): void | Promise<unknown> };
type Check = {
  phase: 'reading' | 'applying';
  options: ProbeOptions;
  trace: DiagnosticTrace;
  controller: AbortController;
  result: Promise<Result>;
  login?: ReturnType<typeof observeManagedLogin>;
};
type Work =
  | { phase: 'idle' }
  | { phase: 'interrupted' }
  | { phase: 'waiting-network'; network: Inputs['restoreNetwork']; failed: Snapshot }
  | { phase: 'retry-ready'; lastError?: string }
  | { phase: 'opening'; generation?: number }
  | { phase: 'clearing' }
  | { phase: 'checking'; check: Check };
type Restore =
  | { phase: 'pending' }
  | { phase: 'loaded'; record: Snapshot | null; baseline: Snapshot }
  | { phase: 'failed' }
  | { phase: 'ready' }
  | { phase: 'migrating'; controller: AbortController };
type Account = { snapshot: Snapshot; work: Work; restore: Restore };
type Startup = {
  trace: DiagnosticTrace;
  pending?: Set<Site>;
  phase: 'reading' | 'applying' | 'failed' | 'complete';
  count: number;
  partial?: 'storage_error' | 'timeout';
};

const stale = { status: 'stale' } as const;

function restoreAction(snapshot: Snapshot, online: boolean) {
  if (snapshot.isVerifying) return;
  const action = accountCheck(snapshot).action;
  if (action !== 'initial' || online) return action;
}

function interruptedSession(snapshot: Snapshot) {
  return !!(snapshot.handoffPending || snapshot.logoutPending);
}

// An ordinary reader can wait for a closing page, but cannot relax its identity or publication checks.
function canJoin(source: Site, active: ProbeOptions, next: ProbeOptions) {
  return (
    (next.surfaceGeneration === undefined || active.surfaceGeneration === next.surfaceGeneration) &&
    active.signal === next.signal &&
    active.attempt === next.attempt &&
    active.previousLinuxDoAccount === next.previousLinuxDoAccount &&
    !!active.beforeProbe === !!next.beforeProbe &&
    !!active.clearPendingLogout === !!next.clearPendingLogout &&
    (active.publishAnonymous !== false) === (next.publishAnonymous !== false) &&
    (source === 'yaohuo' || !next.foreground || !!active.foreground) &&
    (source !== 'yaohuo' || !!active.yaohuoIdentityOnly === !!next.yaohuoIdentityOnly) &&
    (!next.prepareReadRecheck || !!active.prepareReadRecheck)
  );
}

const migrationUrls: Record<Site, string> = {
  linuxdo: sourceCatalog.linuxdo.baseUrl + '/session/current.json',
  nodeseek: sourceCatalog.nodeseek.baseUrl + '/',
  yaohuo: sourceCatalog.yaohuo.baseUrl + '/wapindex.aspx?sid=-2'
};

function migrationCandidate(site: Site, header: string) {
  const keys =
    site === 'nodeseek' ? nodeSeekLoginCookies : site === 'linuxdo' ? ['_t', '_forum_session'] : ['sidyaohuo'];
  return cookieNamesFromHeader(header).some((name) => keys.includes(name));
}

function createAccountOwner(client: QueryClient) {
  let inputs: Inputs;
  const accounts = new Map<Site, Account>();
  const listeners = new Set<() => void>();
  let revision = 0;
  let epochs = initialForumSessionEpochs;
  let startup: Startup | undefined;

  const site = (source: Site) => accounts.get(source)!;
  const snapshot = (source: Site) => site(source).snapshot;
  const enabled = (source: Site) => !!startup && inputs.enabledSources.includes(source);
  const cookies = () => inputs.readManagedCookieHeader ?? readManagedCookieHeader;
  const ready = (source: Site, value = snapshot(source), current = inputs) => {
    const restore = site(source).restore;
    return (
      !!startup &&
      current.enabledSources.includes(source) &&
      current.isSourceIdentityReady(source) &&
      !value.restoreFailed &&
      restore.phase === 'ready' &&
      !startup?.pending?.has(source)
    );
  };
  function changed() {
    ++revision;
    listeners.forEach((listener) => listener());
  }
  // A host can remount in the same JS runtime after a failed save. Only that new
  // host consults this entry when restoring. Eviction never signs out a live owner.
  const remountKey = (source: Site) => ['account', source, 'snapshot'] as const;
  for (const source of sessionSources) {
    accounts.set(source, {
      snapshot: client.getQueryData<Snapshot>(remountKey(source)) ?? createAccountSessionSnapshot(source),
      work: { phase: 'idle' },
      restore: { phase: 'pending' }
    });
  }

  const readSessionEpoch = (source: Site) => epochs[source];
  function retireAccess(source: Site, reason: 'disabled' | 'identity' | 'reauthentication') {
    const sessionEpoch = epochs[source];
    epochs = { ...epochs, [source]: sessionEpoch + 1 };
    if (reason === 'disabled') {
      const identityKey = accountSessionIdentityKey(snapshot(source));
      retainForumWriteReceipts(client, { source, identityKey, sessionEpoch }, epochs[source]);
    } else {
      resetForumSourceQueries(source, client);
      if (reason === 'identity') inputs.onAccountStatusChanged(source);
    }
    changed();
  }

  function publish(next: Snapshot, invalidate = false) {
    const source = next.site;
    const previous = snapshot(source);
    site(source).snapshot = next;
    client.setQueryData(remountKey(source), next);
    if (invalidate && accountSessionIdentityKey(previous) !== accountSessionIdentityKey(next))
      retireAccess(source, 'identity');
    else changed();
    return snapshot(source);
  }

  function replace(source: Site, work: Work) {
    const account = site(source);
    const previous = account.work;
    account.work = work;
    if (previous.phase === 'checking') previous.check.controller.abort();
    return () => enabled(source) && account.work === work;
  }

  function beginAccountIdentityCheck(source: Site, generation?: number) {
    if (!enabled(source)) return;
    replace(source, { phase: 'opening', generation });
    publish({ ...snapshot(source), isVerifying: true, lastError: undefined });
  }
  function beginAccountSessionClear(source: Site) {
    const owns = replace(source, { phase: 'clearing' });
    if (snapshot(source).isVerifying) publish({ ...snapshot(source), isVerifying: false });
    return owns;
  }
  function applyAccountSessionEvent(event: ScopedSiteSessionEvent) {
    const { site: source, type } = event;
    if (!enabled(source)) return false;
    const terminal = type === 'cleared' || type === 'login-expired';
    const owns = terminal ? replace(source, { phase: 'idle' }) : undefined;
    const saved = publish(accountSessionSnapshotFromEvent(snapshot(source), event), terminal);
    if (owns)
      void saveAccountSessionSnapshot(saved, { isCurrent: owns }).catch(() => {
        if (owns() && snapshot(source) === saved) publish({ ...saved, lastError: '本机账号记录保存失败，请重试' });
      });
    return true;
  }
  async function setLogoutPending(source: Site, pending: boolean, owns: () => boolean) {
    if (!owns()) return false;
    const next: Snapshot = { ...snapshot(source), logoutPending: pending ? true : undefined };
    try {
      if (!(await saveAccountSessionSnapshot(next, { isCurrent: owns })) || !owns()) return false;
    } catch (error) {
      // A timed-out native write can still leave a pending logout on disk.
      if (pending && error instanceof AccountSessionWritePendingError && owns())
        publish({ ...snapshot(source), logoutPending: true });
      throw error;
    }
    publish({ ...snapshot(source), logoutPending: next.logoutPending });
    return true;
  }
  function settleAccountSessionHandoff(source: Site, error?: string) {
    const current = snapshot(source);
    publish({
      ...current,
      handoffPending: error ? (current.handoffPending ?? true) : undefined,
      lastError: error ?? current.lastError,
      isVerifying: false
    });
  }

  async function inspect(source: Site, check: Check, owns: () => boolean): Promise<Result> {
    const {
      trace,
      options,
      controller: { signal }
    } = check;
    const protection = options.prepareReadRecheck?.();
    try {
      if (protection) await protection.ready;
      if (!owns()) return stale;
      if (options.beforeProbe) await options.beforeProbe();
      if (!owns()) return stale;
      const observed = await readAccountStatus(source, {
        fetcher: withDiagnosticFetcher(trace, inputs.fetcher),
        nodeSeekUserAgent: inputs.getNodeSeekUserAgent(),
        linuxDoUserAgent: inputs.getLinuxDoUserAgent(),
        requireLinuxDoInitialization: options.previousLinuxDoAccount !== undefined,
        yaohuoIdentityOnly: options.yaohuoIdentityOnly,
        foreground: options.foreground,
        readManagedCookieHeader: check.login?.read ?? cookies(),
        signal
      });
      if (!owns()) return stale;

      if (observed.failed && !observed.session.currentUser) throw new Error('主站访问暂时无法确认');
      const previous = snapshot(source);
      let account = accountSessionSnapshotFromObservation(previous, observed);
      if (
        account.identityTrust === 'unknown' ||
        observed.session.site !== source ||
        (observed.session.currentUser && observed.session.currentUser.source !== source)
      )
        throw Object.assign(new Error('无法确认当前登录账号'), { reason: 'invalid_account_observation' });
      const anonymous = !account.currentUser;
      if (anonymous && options.publishAnonymous === false) return { status: 'anonymous', session: account };
      if (
        anonymous &&
        previous.currentUser &&
        previous.identityTrust === 'unknown' &&
        !previous.logoutPending &&
        !previous.handoffPending
      ) {
        account = { ...account, status: 'expired' };
      }
      // A route change can retire a pending read, but must not interrupt local
      // logout cleanup or persistence once this session has been observed.
      check.phase = 'applying';
      if (anonymous && previous.logoutPending) {
        if (!(await options.clearPendingLogout?.(owns)) || !owns()) return stale;
        // This check owns the transition. Dispatching a separate clear would cancel it.
        account = accountSessionSnapshotFromEvent(previous, { type: 'cleared' });
      }
      const former =
        options.previousLinuxDoAccount ??
        (previous.identityTrust === 'unknown' && !previous.currentUser
          ? undefined
          : accountSessionIdentityKey(previous));
      const changedIdentity = former !== undefined && former !== accountSessionIdentityKey(account);
      if (!anonymous && options.previousLinuxDoAccount && changedIdentity)
        throw new Error('原登录账号已变化，请重新登录');
      const status = anonymous ? 'anonymous' : changedIdentity ? 'changed' : 'same';
      const nextLogin =
        options.attempt &&
        resolveLoginVerification(options.attempt, { status, session: account, partial: observed.failed });
      if (nextLogin && accountAwaitingChoice(nextLogin)) account = { ...account, handoffPending: 'choice' };
      // A late logout marker can still reach disk. Keep private access closed until the check replaces it.
      const save = (value: Snapshot) => saveAccountSessionSnapshot(value, { isCurrent: owns }).catch(() => false);
      const settlingLogout = previous.logoutPending && !anonymous;
      if (settlingLogout) {
        if (!(await save(account))) throw new Error('本机退出记录未能更新，请稍后核对账号');
        if (!owns()) return stale;
      }
      const committed = publish(account, changedIdentity);
      if (previous.identityTrust === 'unknown') removeUnconfirmedForumSourceQueries(source, client);
      const overview = observed.nodeSeekHomepage;
      if (overview) client.setQueryData(forumQueryKeys.nodeSeekHomepage(overview.userId, epochs.nodeseek), overview);
      const persisted = settlingLogout || (await save(committed));
      if (!owns()) return stale;
      if (!persisted) publish({ ...committed, lastError: '本机账号记录保存失败，请重试' });
      markDiagnosticStage(trace, 'persist', { didPersist: persisted });
      return {
        status,
        ...(nextLogin && { nextLogin }),
        session: committed,
        partial: observed.failed,
        persisted
      };
    } finally {
      await protection?.release();
    }
  }

  function isProbeRunning(source: Site) {
    return site(source).work.phase === 'checking';
  }
  function restoredAccountAction(source: Site) {
    // Several visible consumers can ask before React commits the first check.
    if (!ready(source) || isProbeRunning(source) || inputs.isSessionTransitionPending(source)) return;
    return restoreAction(snapshot(source), inputs.restoreNetwork !== null);
  }
  function probeAccountStatus(source: Site, options: ProbeOptions = {}): Promise<Result> {
    const { work } = site(source);
    const pending =
      work.phase === 'checking' && !work.check.controller.signal.aborted && work.check.options.isCurrent?.() !== false
        ? work.check
        : undefined;
    const { surfaceGeneration: generation, parentTraceId } = options;
    const generationInUse = work.phase === 'opening' ? work.generation : pending?.options.surfaceGeneration;
    const allowed = enabled(source) && !options.signal?.aborted && options.isCurrent?.() !== false;
    const superseded =
      generationInUse !== undefined && (generation !== undefined ? generation < generationInUse : !!pending);
    if (allowed && pending && canJoin(source, pending.options, options)) {
      markDiagnosticStage(pending.trace, 'guard', { source, reason: 'duplicate', parentTraceId });
      return pending.result;
    }
    const trace = beginDiagnosticTrace('session', 'account-reconcile', {
      source,
      parentTraceId,
      accountCheckTrigger:
        generation !== undefined
          ? 'surface-close'
          : parentTraceId || options.prepareReadRecheck
            ? 'read-failure'
            : 'explicit-refresh'
    });
    if (!allowed || superseded) {
      finishDiagnosticTrace(trace, 'stale', { source, reason: !enabled(source) ? 'source_disabled' : 'superseded' });
      return Promise.resolve(stale);
    }
    const controller = new AbortController();
    const check: Check = { phase: 'reading', options, controller, trace, result: Promise.resolve(stale) };
    if (
      options.initialRestore &&
      accountCheck(snapshot(source)).action === 'initial' &&
      !inputs.isSessionTransitionPending(source)
    ) {
      check.login = observeManagedLogin(cookies(), source);
    }
    const owner = replace(source, { phase: 'checking', check });
    const owns = () => owner() && !controller.signal.aborted && options.isCurrent?.() !== false;
    const stop = () => controller.abort();
    options.signal?.addEventListener('abort', stop, { once: true });
    const canceled = new Promise<typeof stale>((resolve) =>
      controller.signal.addEventListener('abort', () => resolve(stale), { once: true })
    );
    const request = Promise.resolve().then(() => (owns() ? inspect(source, check, owns) : stale));
    check.result = Promise.race([canceled, request])
      .catch((error): Result => {
        if (!owns() || isCanceledRequest(error) || error instanceof CancelledError) return stale;
        return { status: 'unknown', error: errorMessage(error), errorInfo: sourceErrorFromUnknown(source, error) };
      })
      .then((result): Result => {
        check.login?.finish();
        options.signal?.removeEventListener('abort', stop);
        if (!owns()) result = stale;
        if (owner()) {
          const account = site(source);
          account.work = { phase: 'idle' };
          if (result.status === 'unknown') {
            const failed = accountSessionSnapshotFromEvent(account.snapshot, {
              type: options.previousLinuxDoAccount ? 'check-failed' : 'recovery-failed',
              message: result.error
            });
            // The transport can fail before Android announces the replacement network.
            const { kind, reason } = result.errorInfo;
            if (
              options.initialRestore &&
              check.phase === 'reading' &&
              work.phase !== 'retry-ready' &&
              kind === 'ordinary' &&
              (reason === 'network_error' || reason === 'timeout')
            )
              account.work = { phase: 'waiting-network', network: inputs.restoreNetwork, failed };
            publish(failed);
          } else if (account.snapshot.isVerifying) {
            // A replacement route can arrive before the failed read settles. Only
            // the first interrupted startup check may transfer to that route.
            if (work.phase === 'interrupted' && options.initialRestore && controller.signal.aborted)
              account.work = { phase: 'retry-ready' };
            // A second network change cancels the retry without arming another one.
            const lastError =
              options.initialRestore && work.phase === 'retry-ready' ? work.lastError : account.snapshot.lastError;
            publish({ ...account.snapshot, isVerifying: false, lastError });
          } else changed();
        }
        if (result.status === 'stale') finishDiagnosticTrace(trace, 'stale', { reason: 'superseded' });
        else if (result.status === 'unknown')
          finishDiagnosticTrace(trace, 'failure', { reason: normalizeDiagnosticReason(result.errorInfo) });
        else if (result.persisted === false)
          finishDiagnosticTrace(trace, 'partial', { didPersist: false, reason: 'storage_error' });
        else finishDiagnosticTrace(trace, result.partial ? 'partial' : 'success', { didPersist: true });
        return result;
      });
    // Opening a browser only prepares the durable recovery marker. Once the
    // login check starts, closing the browser cannot settle it in its place.
    publish({
      ...snapshot(source),
      ...(options.attempt && mayRequireLoginChoice(options.attempt) && { handoffPending: 'choice' as const }),
      isVerifying: true,
      lastError: undefined
    });
    return check.result;
  }

  async function refreshAccountStatus({ reconcile, onSiteChecked }: Refresh) {
    const ordered = sessionSources.filter(enabled);
    const trace = beginDiagnosticTrace('session', 'account-refresh');
    const results = await Promise.all(
      ordered.map(async (source) => {
        try {
          const check = await reconcile(source);
          if (check.status === 'stale' || check.status === 'unknown' || check.partial) return 'incomplete';
          await onSiteChecked?.(source);
          if (check.persisted === false) return 'storage';
        } catch {
          return 'incomplete';
        }
      })
    );
    const failed = ordered.filter((_, index) => results[index] === 'incomplete');
    const errorCount = results.filter(Boolean).length;
    finishDiagnosticTrace(trace, errorCount ? 'partial' : 'success', {
      itemCount: ordered.length,
      errorCount,
      reason: failed.length ? 'refresh_failed' : errorCount ? 'storage_error' : undefined
    });
    if (!startup) return;
    inputs.notify(
      failed.length
        ? '账号状态部分刷新失败：' + failed.map((s) => sourceCatalog[s].label).join('、')
        : errorCount
          ? '账号状态已刷新，但本机保存失败'
          : '账号状态已刷新'
    );
  }

  async function loadSite(source: Site, owner: Startup) {
    const account = site(source);
    const baseline = account.snapshot;
    const attempt: Restore = { phase: 'pending' };
    account.restore = attempt;
    try {
      const record = await loadAccountSessionSnapshot(source);
      if (owner !== startup || account.restore !== attempt) return;
      account.restore = { phase: 'loaded', record, baseline };
    } catch {
      if (owner !== startup || account.restore !== attempt) return;
      account.restore = baseline === account.snapshot ? { phase: 'failed' } : { phase: 'ready' };
      owner.partial = 'storage_error';
    }
    advance();
  }
  function retryStoredSite(source: Site) {
    return startup && site(source).restore.phase === 'failed' ? loadSite(source, startup) : Promise.resolve();
  }
  function beginRestore() {
    const owner: Startup = { phase: 'reading', trace: beginDiagnosticTrace('session', 'account-restore'), count: 0 };
    startup = owner;
    void loadPendingAccountMigrations().then(
      (sources) => {
        if (owner !== startup) return;
        owner.pending = new Set(sources);
        owner.phase = 'applying';
        advance();
      },
      () => {
        if (owner !== startup) return;
        owner.phase = 'failed';
        finishDiagnosticTrace(owner.trace, 'failure', { reason: 'storage_error' });
        changed();
      }
    );
    for (const source of sessionSources) void loadSite(source, owner);
  }
  function retryStoredAccounts() {
    if (startup?.phase === 'failed') {
      beginRestore();
      changed();
    } else for (const source of sessionSources) void retryStoredSite(source);
  }

  // The discovery deadline must not cancel a later manual check.
  async function migrate(source: Site, owner: Startup, controller: AbortController) {
    const account = site(source);
    const before = account.work;
    const signal = controller.signal;
    const trace = beginDiagnosticTrace('session', 'account-migration', { source, parentTraceId: owner.trace.traceId });
    let reason: 'storage_error' | 'timeout' | undefined;
    const limit = setTimeout(() => {
      reason = 'timeout';
      controller.abort();
    }, 5000);
    const canceled = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    const lookup = async () => {
      if (
        account.snapshot.currentUser ||
        account.snapshot.handoffPending ||
        account.snapshot.logoutPending ||
        before.phase !== 'idle'
      )
        return;
      const result = await cookies()(migrationUrls[source]);
      if (
        !signal.aborted &&
        account.work === before &&
        result.status === 'ok' &&
        migrationCandidate(source, result.header)
      )
        await probeAccountStatus(source, { signal });
    };
    try {
      await Promise.race([lookup(), canceled]).catch(() => {
        reason = 'storage_error';
      });
      if (startup !== owner || account.restore.phase !== 'migrating' || account.restore.controller !== controller) {
        finishDiagnosticTrace(trace, 'canceled', { reason: 'canceled' });
        return;
      }
      owner.pending?.delete(source);
      // The store serializes marker writes. A stalled write must not hold startup past discovery's deadline.
      await Promise.race([savePendingAccountMigrations(Array.from(owner.pending ?? [])), canceled]);
    } catch {
      reason = 'storage_error';
    } finally {
      clearTimeout(limit);
    }
    if (reason) owner.partial = reason;
    finishDiagnosticTrace(trace, reason ? 'partial' : 'success', { reason });
    if (owner !== startup || account.restore.phase !== 'migrating' || account.restore.controller !== controller) return;
    account.restore = { phase: 'ready' };
    changed();
    advance();
  }

  function advance() {
    const owner = startup;
    if (!owner || !owner.pending || !inputs.enabledSourcesReady) return;
    for (const source of sessionSources) {
      const account = site(source);
      const { restore } = account;
      if (restore.phase === 'loaded') {
        const record = restore.record;
        account.restore = { phase: 'ready' };
        if (record) owner.count++;
        if (account.work.phase === 'idle' && restore.baseline === account.snapshot) {
          const value = record ?? { ...account.snapshot, restoreFailed: undefined };
          // A disabled source requires explicit confirmation if enabled later.
          if (enabled(source) && interruptedSession(value)) account.work = { phase: 'interrupted' };
          publish(value);
        }
      } else if (restore.phase === 'failed' && !account.snapshot.restoreFailed) {
        publish({ ...account.snapshot, restoreFailed: true });
      }
      if (
        enabled(source) &&
        account.restore.phase === 'ready' &&
        owner.pending.has(source) &&
        inputs.isSourceIdentityReady(source)
      ) {
        const controller = new AbortController();
        account.restore = { phase: 'migrating', controller };
        void migrate(source, owner, controller);
      }
    }
    if (
      owner.phase !== 'applying' ||
      inputs.initialIdentitiesReady === false ||
      inputs.enabledSources.some((source) => ['pending', 'loaded', 'migrating'].includes(site(source).restore.phase))
    )
      return;
    owner.phase = 'complete';
    finishDiagnosticTrace(owner.trace, owner.partial ? 'partial' : 'success', {
      reason: owner.partial,
      state: 'restored',
      itemCount: owner.count
    });
    changed();
  }

  function update(next: Inputs) {
    const prior = inputs;
    inputs = next;
    for (const source of prior?.enabledSources ?? []) {
      const account = site(source);
      if (next.enabledSources.includes(source)) {
        // A lost default route makes this automatic probe stale. Its owner releases
        // isVerifying and the normal foreground consumers resume on the next network.
        const { work } = account;
        if (
          prior.restoreNetwork !== next.restoreNetwork &&
          work.phase === 'checking' &&
          work.check.phase === 'reading' &&
          work.check.options.initialRestore
        )
          work.check.controller.abort();
        // Reoffer the same candidate once. A foreground consumer still has to
        // request the check, and any later account operation owns its own result.
        if (
          work.phase === 'waiting-network' &&
          work.failed === account.snapshot &&
          next.appActive !== false &&
          next.restoreNetwork !== null &&
          next.restoreNetwork !== work.network &&
          (interruptedSession(account.snapshot) || restoredAccountAction(source) === 'retry')
        ) {
          account.work = { phase: 'retry-ready', lastError: account.snapshot.lastError };
          publish({ ...account.snapshot, lastError: undefined });
        }
        continue;
      }
      retireAccess(source, 'disabled');
      replace(source, { phase: 'idle' });
      if (account.snapshot.isVerifying)
        publish(accountSessionSnapshotFromEvent(account.snapshot, { type: 'recovery-failed', message: '验证已取消' }));
      if (account.restore.phase === 'migrating') {
        account.restore.controller.abort();
        account.restore = { phase: 'ready' };
      }
    }
    advance();
  }
  function connect() {
    beginRestore();
    return () => {
      if (startup && (startup.phase === 'reading' || startup.phase === 'applying'))
        finishDiagnosticTrace(startup.trace, 'canceled', { reason: 'canceled' });
      startup = undefined;
      for (const source of sessionSources) {
        const { restore } = site(source);
        if (restore.phase === 'migrating') restore.controller.abort();
        replace(source, { phase: 'idle' });
      }
    };
  }
  const commands = {
    readAccountSessionSnapshot: snapshot,
    readSessionEpoch,
    onConfirmedReauthentication: (source: Site) => retireAccess(source, 'reauthentication'),
    canResumeInterrupted(source: Site) {
      const { work, snapshot } = site(source);
      return (
        (work.phase === 'interrupted' || work.phase === 'retry-ready') &&
        interruptedSession(snapshot) &&
        snapshot.handoffPending !== 'choice' &&
        inputs.restoreNetwork !== null &&
        ready(source)
      );
    },
    getRestoringFeedSession(source: Site) {
      const work = site(source).work;
      if (work.phase === 'checking' && work.check.login) {
        return {
          ready: work.check.login.ready,
          signal: work.check.controller.signal,
          accepted: work.check.result.then((result) => result.status === 'same')
        };
      }
    },
    probeAccountStatus,
    refreshAccountStatus,
    isProbeRunning,
    applyAccountSessionEvent,
    beginAccountSessionClear,
    beginAccountIdentityCheck,
    setLogoutPending,
    prepareAccountChoice: (site: Site) => markAccountSessionHandoffPending(site, 'choice'),
    settleAccountSessionHandoff,
    retryStoredAccounts,
    retryStoredSite,
    isSiteReady: ready,
    restoredAccountAction
  };
  return {
    connect,
    update,
    snapshot,
    canRestore: (site: Site, current: Inputs) => ready(site, snapshot(site), current),
    commands,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    revision: () => revision,
    get epochs() {
      return epochs;
    },
    get hydrated() {
      return startup?.phase === 'complete';
    },
    get failed() {
      return startup?.phase === 'failed';
    }
  };
}

function useSiteView(owner: ReturnType<typeof createAccountOwner>, options: Inputs, site: Site) {
  const snapshot = owner.snapshot(site);
  const activity = options.accountActivity(site);
  const localReady = owner.canRestore(site, options);
  const online = options.restoreNetwork !== null;
  return useMemo(() => {
    if (activity === 'restore-failed' || activity === 'restore-retrying')
      return createAccountSessionViewModel({
        ...snapshot,
        restoreFailed: true,
        isVerifying: activity === 'restore-retrying'
      });
    if (activity === 'handoff' && !snapshot.handoffPending)
      return createAccountSessionViewModel({ ...snapshot, handoffPending: true });
    const view = createAccountSessionViewModel(snapshot);
    if (activity === 'logout')
      return {
        ...view,
        loggingOut: true as const,
        summaryLabel: '正在退出',
        hasConfirmedAccount: false,
        identityTrust: 'unknown' as const
      };
    if (!localReady && !snapshot.restoreFailed) view.localRestorePending = true;
    if (localReady && restoreAction(snapshot, online) === 'initial') view.restoredAccountPending = true;
    return view;
  }, [snapshot, activity, localReady, online]);
}

export function useAccountOwner(client: QueryClient) {
  const [owner] = useState(() => createAccountOwner(client));
  return owner;
}

export function useAccountStatusController(options: Inputs, owner: ReturnType<typeof createAccountOwner>) {
  useLayoutEffect(() => owner.update(options));
  useLayoutEffect(() => owner.connect(), [owner]);
  useSyncExternalStore(owner.subscribe, owner.revision);
  const nodeseek = useSiteView(owner, options, 'nodeseek');
  const linuxdo = useSiteView(owner, options, 'linuxdo');
  const yaohuo = useSiteView(owner, options, 'yaohuo');
  const accountSessionViewModels = useMemo<SiteSessionViewModels>(
    () => ({ linuxdo, nodeseek, yaohuo }),
    [linuxdo, nodeseek, yaohuo]
  );
  return {
    ...owner.commands,
    accountSessionViewModels,
    forumSessionEpochs: owner.epochs,
    hydrated: owner.hydrated,
    restoreFailed: owner.failed,
    statusBusy: sessionSources.some(owner.commands.isProbeRunning)
  };
}
