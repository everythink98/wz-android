import { describe, expect, it, vi } from 'vitest';
import * as htmlRenderingStyles from './htmlStyles';

vi.mock('react-native', () => ({ StyleSheet: { hairlineWidth: 1 } }));

describe('Topic content boundaries', () => {
  it.each([
    ['first', false, true],
    ['middle', true, true],
    ['last', true, false],
    ['only', false, false]
  ] as const)('keeps exact leading and trailing spacing for the %s fragment', (part, trimLeading, trimTrailing) => {
    expect(htmlRenderingStyles.contentBoundaryForContinuation(part)).toEqual({ trimLeading, trimTrailing });
  });
});
