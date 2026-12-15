type Check = (actual: unknown) => {
  not: { toHaveBeenCalled(): unknown; toContain(expected: string): unknown };
  toHaveBeenCalledTimes(n: number): unknown;
  toContain(expected: string): unknown;
};

type Spies = Record<string, ((...args: never[]) => unknown) | { mock: { calls: unknown } } | undefined>;
type Content = string | readonly string[] | undefined | null;

function checkSpies(spies: Spies, check: (spy: Spies[string]) => void) {
  for (const [name, spy] of Object.entries(spies)) {
    try {
      check(spy);
    } catch (error) {
      if (error instanceof Error) error.message = name + ' — ' + error.message;
      throw error;
    }
  }
}

// Use the current runner's matchers so each entry still counts as a separate assertion.
export function groupedChecks(expect: Check) {
  return {
    expectNoCalls: (spies: Spies) => checkSpies(spies, (spy) => expect(spy).not.toHaveBeenCalled()),
    expectCalledOnce: (spies: Spies) => checkSpies(spies, (spy) => expect(spy).toHaveBeenCalledTimes(1)),
    expectIncludes(content: Content, ...fragments: string[]) {
      for (const fragment of fragments) expect(content).toContain(fragment);
    },
    expectExcludes(content: Content, ...fragments: string[]) {
      for (const fragment of fragments) expect(content).not.toContain(fragment);
    }
  };
}
