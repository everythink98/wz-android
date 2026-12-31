import { createAuthSurfacePreparation, type AuthSurfacePreparation } from './authSurfacePreparation';
import type { SessionSite } from './siteSessionState';
import { isSameSessionScope, type SessionRuntimeSnapshot } from './writableSessionGate';

export type AuthSurface =
  | 'site-verification'
  | 'linuxdo-login'
  | 'linuxdo-credit'
  | 'linuxdo-packet'
  | 'linuxdo-store'
  | 'nodeimage-auth'
  | 'nodeseek-login'
  | 'yaohuo-login';

export type AccountSurface = Exclude<AuthSurface, 'site-verification'>;

// The packet document belongs to its topic. Account navigation cannot dismiss it.
const accountSurfaces = {
  'linuxdo-login': { source: 'linuxdo', owner: 'account' },
  'linuxdo-credit': { source: 'linuxdo', owner: 'account' },
  'linuxdo-packet': { source: 'linuxdo', owner: 'topic' },
  'linuxdo-store': { source: 'linuxdo', owner: 'account' },
  'nodeimage-auth': { source: 'nodeseek', owner: 'account' },
  'nodeseek-login': { source: 'nodeseek', owner: 'account' },
  'yaohuo-login': { source: 'yaohuo', owner: 'account' }
} as const satisfies Record<AccountSurface, { source: SessionSite; owner: 'account' | 'topic' }>;

export function accountSurfaceSource(surface: AccountSurface): SessionSite {
  return accountSurfaces[surface].source;
}

export type AuthSurfaceCloseReason =
  | 'authoritative-recovery'
  | 'cancel'
  | 'close-button'
  | 'hardware-back'
  | 'initialization-incomplete'
  | 'navigation-away'
  | 'source-disabled'
  | 'success'
  | 'switch-surface';

export type AuthSurfaceTicket = {
  source: SessionSite;
  surface: AuthSurface;
  generation: number;
  identityKey: string;
  sessionEpoch: number;
};

type AuthSurfaceLifecycle = AuthSurfaceTicket & { phase: 'open' | 'reconciling' | 'awaiting-retry' };

export type AccountSurfacePreparation = AuthSurfacePreparation & {
  ticket: AuthSurfaceTicket;
  preserveOnCancel: boolean;
};

export type AuthSurfaceSnapshot = {
  visible: AuthSurface | null;
  active: Partial<Record<AuthSurface, AuthSurfaceLifecycle>>;
};

type AuthSurfaceRegistry = {
  snapshot: () => AuthSurfaceSnapshot;
  subscribe: (listener: () => void) => () => void;
  publish: () => void;
  generation: number;
  active: Partial<Record<AuthSurface, AuthSurfaceLifecycle>>;
  // Remains owned after closing until the authoritative account result has been saved.
  preparations: Partial<Record<SessionSite, AccountSurfacePreparation>>;
  reconciliations: Map<Promise<unknown>, SessionSite>;
  visible: AuthSurface | null;
  loginCompanions: AuthSurfaceLifecycle[];
};

const accountSurfaceNames = Object.keys(accountSurfaces) as AccountSurface[];
const linuxDoCompanions: readonly AuthSurface[] = accountSurfaceNames.filter(
  (surface) => accountSurfaceSource(surface) === 'linuxdo' && surface !== 'linuxdo-login'
);
const AUTH_SURFACES: readonly AuthSurface[] = ['site-verification', ...accountSurfaceNames];

export function createAuthSurfaceRegistry(): AuthSurfaceRegistry {
  const listeners = new Set<() => void>();
  let snapshot: AuthSurfaceSnapshot = { visible: null, active: {} };
  const registry: AuthSurfaceRegistry = {
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish() {
      snapshot = { visible: registry.visible, active: { ...registry.active } };
      listeners.forEach((notify) => notify());
    },
    generation: 0,
    active: {},
    preparations: {},
    reconciliations: new Map(),
    visible: null,
    loginCompanions: []
  };
  return registry;
}

// Failed reconciliations keep their ticket for a later check. Only unfinished work
// must exclude a verification document, including the final handoff save.
export function trackAuthReconciliation<T>(registry: AuthSurfaceRegistry, source: SessionSite, work: Promise<T>) {
  registry.reconciliations.set(work, source);
  return work.finally(() => {
    registry.reconciliations.delete(work);
    promoteUnresolvedReconciliations(registry, source);
  });
}

// A reading document can take over a companion ticket without opening one of its own.
// Wait for both the document and any work it scheduled before offering a retry.
export function promoteUnresolvedReconciliations(registry: AuthSurfaceRegistry, source: SessionSite) {
  if (!canBeginSiteVerification(registry, source)) return false;
  let changed = false;
  for (const ticket of Object.values(registry.active)) {
    if (ticket?.source !== source || ticket.phase !== 'reconciling') continue;
    registry.active[ticket.surface] = { ...ticket, phase: 'awaiting-retry' };
    changed = true;
  }
  if (changed) registry.publish();
  return changed;
}

function activeReconciliations(registry: AuthSurfaceRegistry, source: SessionSite) {
  return Array.from(registry.reconciliations.keys()).filter((work) => registry.reconciliations.get(work) === source);
}

export function canBeginSiteVerification(registry: AuthSurfaceRegistry, source: SessionSite) {
  return !hasOpenAuthDocument(registry, source) && !activeReconciliations(registry, source).length;
}

export function needsAccountHandoff(registry: AuthSurfaceRegistry, source: SessionSite) {
  return Object.values(registry.active).some(
    (ticket) =>
      ticket?.source === source &&
      (ticket.phase === 'awaiting-retry' || (ticket.phase === 'reconciling' && ticket.surface === source + '-login'))
  );
}

export function pendingAuthHandoff(registry: AuthSurfaceRegistry, source: SessionSite) {
  if (!hasAuthSurfaceBarrierForSource(registry, source) || hasOpenAuthDocument(registry, source)) return;
  const work = activeReconciliations(registry, source);
  if (work.length) return Promise.allSettled(work);
}

export function showAuthSurface(registry: AuthSurfaceRegistry, surface: AuthSurface) {
  if (surface !== 'linuxdo-login') registry.loginCompanions = [];
  registry.visible = surface;
  registry.publish();
}

type CloseAuthSurface = (surface: AuthSurface, reason: AuthSurfaceCloseReason) => void;

export function closeDisabledSourceSurfaces(source: SessionSite, close: CloseAuthSurface) {
  // The read-only verification page owns cancellation when its read plan becomes stale.
  for (const surface of accountSurfaceNames) {
    if (accountSurfaceSource(surface) === source) close(surface, 'source-disabled');
  }
}

export function closeAccountNavigationSurfaces(close: CloseAuthSurface) {
  close('site-verification', 'navigation-away');
  for (const surface of accountSurfaceNames) {
    if (accountSurfaces[surface].owner === 'account') close(surface, 'navigation-away');
  }
}

export function closeOtherAuthSurfaces(registry: AuthSurfaceRegistry, opening: AuthSurface, close: CloseAuthSurface) {
  for (const surface of AUTH_SURFACES) {
    if (surface === opening) continue;
    const before = registry.active[surface];
    close(surface, 'switch-surface');
    // The host closes synchronously. Only the documents this switch actually retired belong to the login.
    if (opening !== 'linuxdo-login' || before?.phase !== 'open' || !linuxDoCompanions.includes(surface)) continue;
    const closed = registry.active[surface];
    if (closed?.generation === before.generation && closed.phase !== 'open') registry.loginCompanions.push(closed);
  }
}

export function discardLinuxDoHandoffs(registry: AuthSurfaceRegistry) {
  registry.loginCompanions = [];
}

export function isAuthSurfaceVisible(registry: AuthSurfaceRegistry, surface: AuthSurface) {
  return registry.visible === surface;
}

// Preparation, the active document and reconciliation can hold different copies of one opening.
export function isSameAuthTicket(expected: AuthSurfaceTicket, current: AuthSurfaceTicket | undefined) {
  return current?.generation === expected.generation && current.surface === expected.surface;
}

export function isAuthTicketOpen(registry: AuthSurfaceRegistry, ticket: AuthSurfaceTicket) {
  const active = registry.active[ticket.surface];
  return active?.phase === 'open' && isSameAuthTicket(ticket, active);
}

export function openSurfacePreparation(registry: AuthSurfaceRegistry, source: SessionSite) {
  const preparation = registry.preparations[source];
  return preparation && isAuthTicketOpen(registry, preparation.ticket) ? preparation : undefined;
}

export function beginAccountSurface(
  registry: AuthSurfaceRegistry,
  surface: AccountSurface,
  visible: boolean,
  readSession: (source: SessionSite) => SessionRuntimeSnapshot,
  prepare: (account: SessionRuntimeSnapshot, ticket: AuthSurfaceTicket, newlyOpened: boolean) => Promise<void>
) {
  const source = accountSurfaceSource(surface);
  const previous = registry.visible === surface ? openSurfacePreparation(registry, source) : undefined;
  const existing = previous?.ticket.surface === surface ? previous : undefined;
  if (existing?.reusable && !existing.error) {
    // Even a replacement that never mounts inherits the first document's possible cookie changes.
    existing.preserveOnCancel = false;
    return { ticket: existing.ticket, preparation: undefined };
  }
  const account = readSession(source);
  const { identityKey, sessionEpoch } = account;
  const newlyOpened = registry.active[surface]?.phase !== 'open';
  const ticket = beginAuthSurface(registry, { surface, source, identityKey, sessionEpoch }, visible);
  const marker = prepare(account, ticket, newlyOpened);
  const preparation = Object.assign(
    createAuthSurfacePreparation(marker, () => {
      if (registry.preparations[source] === preparation) registry.publish();
    }),
    {
      ticket,
      preserveOnCancel:
        (surface === source + '-login' || surface === 'linuxdo-store') &&
        !account.sessionTransitionPending &&
        account.identityTrust !== 'unknown'
    }
  );
  registry.preparations[source] = preparation;
  registry.publish();
  return { ticket, preparation };
}

export function advanceAuthSurfaceGeneration(registry: AuthSurfaceRegistry) {
  return ++registry.generation;
}

export function beginAuthSurface(
  registry: AuthSurfaceRegistry,
  input: Omit<AuthSurfaceTicket, 'generation'>,
  visible = true
): AuthSurfaceTicket {
  const active = registry.active[input.surface];
  if (active?.phase === 'open') {
    if (visible) showAuthSurface(registry, input.surface);
    const { phase: _phase, ...ticket } = active;
    return ticket;
  }
  const ticket = { ...input, generation: advanceAuthSurfaceGeneration(registry) };
  registry.active[input.surface] = { ...ticket, phase: 'open' };
  if (visible) showAuthSurface(registry, input.surface);
  else registry.publish();
  return ticket;
}

// Only a dedicated reading challenge has a visible document without an account ticket.
export type AuthSurfaceOwner = AuthSurfaceTicket | 'linuxdo-reading';

export function finishAuthSurface(
  registry: AuthSurfaceRegistry,
  owner: AuthSurfaceOwner,
  reason: AuthSurfaceCloseReason
) {
  const surface = owner === 'linuxdo-reading' ? 'linuxdo-login' : owner.surface;
  const visible = registry.visible === surface;
  const active = registry.active[surface];
  const ticket = active?.phase === 'open' ? active : undefined;
  if (owner === 'linuxdo-reading' ? !visible || ticket : !isSameAuthTicket(owner, ticket)) return null;
  if (visible) registry.visible = null;
  // A reading challenge can own companion documents without owning a login ticket.
  const companions =
    visible && surface === 'linuxdo-login'
      ? registry.loginCompanions.splice(0).filter((entry) => registry.active[entry.surface] === entry)
      : [];
  const shouldReconcile =
    !!ticket &&
    reason !== 'authoritative-recovery' &&
    reason !== 'source-disabled' &&
    (reason !== 'initialization-incomplete' || surface === 'linuxdo-packet');
  if (ticket) {
    if (reason === 'authoritative-recovery') delete registry.active[surface];
    else registry.active[surface] = { ...ticket, phase: shouldReconcile ? 'reconciling' : 'awaiting-retry' };
  }
  registry.publish();
  return { surface, ticket, shouldReconcile, companions };
}

// Reconciliation may still finish in the background, but only the most recent
// dismissed document can ask for a follow-up on the original login session.
export function canContinueAuthSurface(
  registry: AuthSurfaceRegistry,
  ticket: AuthSurfaceTicket,
  current: Pick<SessionRuntimeSnapshot, 'identityKey' | 'sessionEpoch'>
) {
  const pending = registry.active[ticket.surface];
  return (
    registry.visible === null &&
    registry.generation === ticket.generation &&
    pending?.generation === ticket.generation &&
    pending.phase === 'awaiting-retry' &&
    isSameSessionScope(current, ticket)
  );
}

export function releaseAuthSurfaceTickets(registry: AuthSurfaceRegistry, tickets: readonly AuthSurfaceTicket[]) {
  let changed = false;
  for (const { surface, generation } of tickets) {
    const lifecycle = registry.active[surface];
    if (lifecycle?.generation !== generation || lifecycle.phase === 'open') continue;
    delete registry.active[surface];
    changed = true;
  }
  if (changed) registry.publish();
}

export function hasOpenAuthSurfaceTicket(
  registry: AuthSurfaceRegistry,
  source: SessionSite,
  except?: AuthSurfaceTicket
) {
  return Object.values(registry.active).some(
    (ticket) => ticket?.source === source && ticket.phase === 'open' && ticket !== except
  );
}

export function hasOpenAuthDocument(registry: AuthSurfaceRegistry, source: SessionSite, except?: AuthSurfaceTicket) {
  // A dedicated linux.do reading verification can display its login document without an account ticket.
  return (
    (source === 'linuxdo' && registry.visible === 'linuxdo-login' && except?.surface !== 'linuxdo-login') ||
    hasOpenAuthSurfaceTicket(registry, source, except)
  );
}

export type AuthReconciliationOrigin =
  | { kind: 'closed'; ticket: AuthSurfaceTicket; untouchedLogin?: boolean }
  | { kind: 'companions'; tickets: readonly AuthSurfaceTicket[] }
  | { kind: 'verification'; generation?: number }
  | { kind: 'custom-login' };

export function claimAuthSurfaceReconciliation(
  registry: AuthSurfaceRegistry,
  source: SessionSite,
  origin?: AuthReconciliationOrigin
) {
  const contains = (tickets: readonly AuthSurfaceTicket[], ticket: AuthSurfaceTicket) =>
    tickets.some((candidate) => isSameAuthTicket(ticket, candidate));
  const reconciling = () =>
    Object.values(registry.active).filter(
      (ticket): ticket is AuthSurfaceLifecycle => ticket?.source === source && ticket.phase !== 'open'
    );
  const preparation = registry.preparations[source];
  const tickets = reconciling();
  const companions = origin?.kind === 'companions';
  if (origin?.kind === 'closed' && !contains(tickets, origin.ticket)) return null;
  if ((companions || origin?.kind === 'closed') && hasOpenAuthDocument(registry, source)) return null;
  const claimed = companions ? tickets.filter((ticket) => contains(origin.tickets, ticket)) : tickets;
  if (companions && claimed.length !== origin.tickets.length) return null;
  const openHandoff =
    origin?.kind === 'verification' || origin?.kind === 'custom-login'
      ? Object.values(registry.active).find(
          (ticket) =>
            ticket?.source === source &&
            ticket.phase === 'open' &&
            (origin.kind === 'custom-login'
              ? ticket.surface === source + '-login'
              : origin.generation === undefined || ticket.generation === origin.generation)
        )
      : undefined;
  if (origin?.kind === 'custom-login' && !openHandoff) return null;
  const isCurrent = () =>
    registry.preparations[source] === preparation &&
    (!openHandoff || registry.active[openHandoff.surface] === openHandoff) &&
    claimed.every((ticket) => {
      const current = registry.active[ticket.surface];
      return !current || current.generation === ticket.generation;
    });
  return {
    tickets: claimed,
    openHandoff,
    preparation,
    untouchedTicket:
      origin?.kind === 'closed' &&
      origin.untouchedLogin &&
      preparation?.preserveOnCancel &&
      claimed.length === 1 &&
      contains(claimed, preparation.ticket)
        ? preparation.ticket
        : undefined,
    needsLinuxDoHandoff: source === 'linuxdo' && (claimed.length > 0 || Boolean(openHandoff)),
    unmountLogin:
      source !== 'linuxdo' && claimed.some((ticket) => ticket.surface === source + '-login') ? source : undefined,
    isCurrent,
    ownsDocuments: () => isCurrent() && !hasOpenAuthDocument(registry, source, openHandoff),
    canComplete: () =>
      isCurrent() &&
      !hasOpenAuthSurfaceTicket(registry, source, openHandoff) &&
      reconciling().every((ticket) => contains(claimed, ticket))
  };
}

/** Only a continuing foreground read can use these exceptions. Writes and background reads keep the barrier. */
export function allowsForegroundReadDuringHandoff(
  registry: AuthSurfaceRegistry,
  snapshot: SessionRuntimeSnapshot,
  appActive: boolean,
  recovery: (Pick<SessionRuntimeSnapshot, 'identityKey' | 'sessionEpoch'> & { surfaceGeneration: number }) | undefined
) {
  if (!snapshot.sessionTransitionPending || snapshot.identityTrust !== 'confirmed') return false;
  if (snapshot.source === 'yaohuo') {
    const ticket = registry.active['site-verification'];
    return ticket?.source === 'yaohuo' && isSameSessionScope(ticket, snapshot);
  }
  if (snapshot.source !== 'nodeseek' || !snapshot.sourceEnabled || !appActive || !recovery) return false;
  const surface = registry.active['nodeseek-login'];
  return (
    isSameSessionScope(recovery, snapshot) &&
    surface?.phase === 'open' &&
    surface.generation === recovery.surfaceGeneration &&
    isAuthSurfaceVisible(registry, 'nodeseek-login')
  );
}

export function hasAuthSurfaceBarrierForSource(registry: AuthSurfaceRegistry, source: SessionSite) {
  return Object.values(registry.active).some((ticket) => ticket?.source === source);
}
