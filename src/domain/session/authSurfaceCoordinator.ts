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

export type AuthSurfaceHandoff = { handoffOwner?: number };

type AuthSurfaceLifecycle = AuthSurfaceTicket &
  ({ phase: 'open' } | ({ phase: 'reconciling' | 'awaiting-retry' } & AuthSurfaceHandoff));

type ClosedAuthSurfaceTicket = AuthSurfaceTicket & {
  closeReason: AuthSurfaceCloseReason;
  shouldReconcile: boolean;
};

export type AccountSurfacePreparation = AuthSurfacePreparation & {
  ticket: AuthSurfaceTicket;
  preserveOnCancel: boolean;
};

type AuthSurfaceRegistry = {
  generation: number;
  active: Partial<Record<AuthSurface, AuthSurfaceLifecycle>>;
  // Remains owned after closing until the authoritative account result has been saved.
  preparations: Partial<Record<SessionSite, AccountSurfacePreparation>>;
  reconciliations: Map<Promise<unknown>, SessionSite>;
  visible: AuthSurface | null;
  nextVisibleInstance: number;
  visibleInstance?: number;
  pendingVisibleInstance?: number;
};

const accountSurfaceNames = Object.keys(accountSurfaces) as AccountSurface[];
const linuxDoCompanions = accountSurfaceNames.filter(
  (surface) => accountSurfaceSource(surface) === 'linuxdo' && surface !== 'linuxdo-login'
);
const AUTH_SURFACES: readonly AuthSurface[] = ['site-verification', ...accountSurfaceNames];

export function createAuthSurfaceRegistry(): AuthSurfaceRegistry {
  return {
    generation: 0,
    active: {},
    preparations: {},
    reconciliations: new Map(),
    visible: null,
    nextVisibleInstance: 0
  };
}

// Failed reconciliations keep their ticket for a later check. Only unfinished work
// must exclude a verification document, including the final handoff save.
export function trackAuthReconciliation<T>(
  registry: AuthSurfaceRegistry,
  source: SessionSite,
  work: Promise<T>,
  onUnresolved?: () => void
) {
  registry.reconciliations.set(work, source);
  return work.finally(() => {
    registry.reconciliations.delete(work);
    if (promoteUnresolvedReconciliations(registry, source)) onUnresolved?.();
  });
}

// A reading document can take over a companion ticket without opening one of its own.
// Wait for both the document and any work it scheduled before offering a retry.
export function promoteUnresolvedReconciliations(registry: AuthSurfaceRegistry, source: SessionSite) {
  if (!canBeginSiteVerification(registry, source)) return false;
  let changed = false;
  for (const ticket of Object.values(registry.active)) {
    if (ticket?.source !== source || ticket.phase !== 'reconciling') continue;
    ticket.phase = 'awaiting-retry';
    changed = true;
  }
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

export function prepareLinuxDoSurfaceOpen(registry: AuthSurfaceRegistry) {
  return registry.visibleInstance ?? (registry.pendingVisibleInstance ??= ++registry.nextVisibleInstance);
}

export function showAuthSurface(registry: AuthSurfaceRegistry, surface: AuthSurface) {
  registry.visibleInstance = surface === 'linuxdo-login' ? prepareLinuxDoSurfaceOpen(registry) : undefined;
  if (surface === 'linuxdo-login') delete registry.pendingVisibleInstance;
  registry.visible = surface;
}

type CloseAuthSurface = (surface: AuthSurface, reason: AuthSurfaceCloseReason, handoff?: AuthSurfaceHandoff) => void;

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

export function closeOtherAuthSurfaces(
  openingSurface: AuthSurface,
  close: CloseAuthSurface,
  handoff?: AuthSurfaceHandoff
) {
  for (const surface of AUTH_SURFACES) {
    if (surface === openingSurface) continue;
    if (handoff) close(surface, 'switch-surface', handoff);
    else close(surface, 'switch-surface');
  }
}

export function takeLinuxDoCompanionHandoffs(registry: AuthSurfaceRegistry) {
  const closingInstance = registry.visibleInstance;
  if (closingInstance === undefined) return [];
  return linuxDoCompanions.flatMap((surface) => {
    const ticket = registry.active[surface];
    if (!ticket || ticket.phase === 'open' || ticket.handoffOwner !== closingInstance) return [];
    delete ticket.handoffOwner;
    return [ticket];
  });
}

export function discardLinuxDoHandoffs(registry: AuthSurfaceRegistry) {
  delete registry.pendingVisibleInstance;
  for (const surface of linuxDoCompanions) {
    const ticket = registry.active[surface];
    if (ticket && ticket.phase !== 'open') delete ticket.handoffOwner;
  }
}

export function isAuthSurfaceVisible(registry: AuthSurfaceRegistry, surface: AuthSurface) {
  return registry.visible === surface;
}

export function isAuthTicketOpen(registry: AuthSurfaceRegistry, ticket: AuthSurfaceTicket) {
  const active = registry.active[ticket.surface];
  return active?.phase === 'open' && active.generation === ticket.generation;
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
  const preparation = Object.assign(createAuthSurfacePreparation(!!existing?.reusable && existing.ready, marker), {
    ticket,
    preserveOnCancel:
      (surface === source + '-login' || surface === 'linuxdo-store') &&
      !account.sessionTransitionPending &&
      account.identityTrust !== 'unknown'
  });
  registry.preparations[source] = preparation;
  return { ticket, preparation };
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
  const ticket = {
    ...input,
    generation: registry.generation + 1
  };
  registry.generation = ticket.generation;
  registry.active[input.surface] = { ...ticket, phase: 'open' };
  if (visible) showAuthSurface(registry, input.surface);
  return ticket;
}

export function finishAuthSurface(
  registry: AuthSurfaceRegistry,
  surface: AuthSurface,
  closeReason: AuthSurfaceCloseReason,
  handoff?: AuthSurfaceHandoff
): ClosedAuthSurfaceTicket | null {
  if (registry.visible === surface) {
    registry.visible = null;
    delete registry.visibleInstance;
  }
  const lifecycle = registry.active[surface];
  if (!lifecycle || lifecycle.phase !== 'open') {
    return null;
  }
  const { phase: _phase, ...ticket } = lifecycle;
  const closed = {
    ...ticket,
    closeReason,
    shouldReconcile:
      closeReason !== 'authoritative-recovery' &&
      closeReason !== 'source-disabled' &&
      (closeReason !== 'initialization-incomplete' || surface === 'linuxdo-packet')
  };
  // Disabling a source does not confirm any session changes made by its open page.
  if (closeReason !== 'authoritative-recovery') {
    registry.active[surface] = {
      ...lifecycle,
      phase: closed.shouldReconcile ? 'reconciling' : 'awaiting-retry',
      ...(closeReason === 'switch-surface' && linuxDoCompanions.some((companion) => companion === surface)
        ? handoff
        : undefined)
    };
  } else {
    delete registry.active[surface];
  }
  return closed;
}

export function releaseAuthSurface(registry: AuthSurfaceRegistry, surface: AuthSurface, generation: number) {
  const lifecycle = registry.active[surface];
  if (lifecycle?.generation !== generation || lifecycle.phase === 'open') return false;
  delete registry.active[surface];
  return true;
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

export function claimAuthSurfaceReconciliation(
  registry: AuthSurfaceRegistry,
  source: SessionSite,
  options: {
    onlyTickets?: readonly AuthSurfaceTicket[];
    open?: { surface?: AuthSurface; generation?: number };
    untouchedLogin?: boolean;
  }
) {
  const contains = (tickets: readonly AuthSurfaceTicket[], ticket: AuthSurfaceTicket) =>
    tickets.some((candidate) => candidate.surface === ticket.surface && candidate.generation === ticket.generation);
  const reconciling = () =>
    Object.values(registry.active).filter(
      (ticket): ticket is AuthSurfaceLifecycle => ticket?.source === source && ticket.phase !== 'open'
    );
  const { onlyTickets, open } = options;
  const preparation = registry.preparations[source];
  const tickets = onlyTickets ? reconciling().filter((ticket) => contains(onlyTickets, ticket)) : reconciling();
  const openHandoff =
    open &&
    Object.values(registry.active).find(
      (ticket) =>
        ticket?.source === source &&
        ticket.phase === 'open' &&
        (!open.surface || ticket.surface === open.surface) &&
        (open.generation === undefined || ticket.generation === open.generation)
    );
  const isCurrent = () =>
    registry.preparations[source] === preparation &&
    (!openHandoff || registry.active[openHandoff.surface] === openHandoff) &&
    tickets.every((ticket) => {
      const current = registry.active[ticket.surface];
      return !current || current.generation === ticket.generation;
    });
  return {
    tickets,
    openHandoff,
    preparation,
    untouchedTicket:
      options.untouchedLogin &&
      preparation?.preserveOnCancel &&
      tickets.length === 1 &&
      contains(tickets, preparation.ticket)
        ? preparation.ticket
        : undefined,
    needsLinuxDoHandoff: source === 'linuxdo' && (tickets.length > 0 || Boolean(openHandoff)),
    unmountLogin:
      source !== 'linuxdo' && tickets.some((ticket) => ticket.surface === source + '-login') ? source : undefined,
    isCurrent,
    ownsDocuments: () => isCurrent() && !hasOpenAuthDocument(registry, source, openHandoff),
    canComplete: () =>
      isCurrent() &&
      !hasOpenAuthSurfaceTicket(registry, source, openHandoff) &&
      reconciling().every((ticket) => contains(tickets, ticket))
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
