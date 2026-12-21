import { expect } from 'vitest';

export type ProofOutcome = { kind: 'passed' } | { kind: 'failed'; error: unknown };

export function thrownBy(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the operation to fail');
}

export async function rejectionOf(operation: Promise<unknown>) {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the operation to reject');
}

// A cleanup error can itself be undefined. Match the number, order and identity of every cause.
export function expectCauses(error: unknown, ...expected: unknown[]) {
  expect(error).toBeInstanceOf(AggregateError);
  const { errors } = error as AggregateError;
  expect(errors).toHaveLength(expected.length);
  expect(errors).toEqual(expected);
  expected.forEach((value, index) => expect(errors[index]).toBe(value));
}

export function expectProofCauses(outcome: ProofOutcome, ...expected: unknown[]) {
  if (outcome.kind !== 'failed') throw new Error('Expected the proof to fail');
  expectCauses(outcome.error, ...expected);
}
