import { expect } from 'vitest';
import { groupedChecks } from '../helpers/groupedChecks';

export const { expectNoCalls, expectCalledOnce, expectIncludes, expectExcludes } = groupedChecks(expect);
