type Ticket = Readonly<{ scope: string }>;

export function createSearchRecoveryOwner() {
  let current: Ticket | null = null;
  const seen = new WeakSet<object>();
  return {
    observe(scope: string | null) {
      if (scope !== (current?.scope ?? null)) current = scope === null ? null : { scope };
    },
    newIntent() {
      if (current) current = { scope: current.scope };
    },
    capture(): Ticket | null {
      return current;
    },
    current(ticket: Ticket | null) {
      return ticket !== null && ticket === current;
    },
    accept(result: object) {
      if (seen.has(result)) return false;
      seen.add(result);
      return true;
    },
    remember(result: object) {
      seen.add(result);
    }
  };
}
