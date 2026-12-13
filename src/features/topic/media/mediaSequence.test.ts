import { expect, it } from 'vitest';
import { projectRegionRows } from './mediaSequence';

it('keeps the original ordinal for visible rows and clamps a collapsed tail only once', () => {
  const before = ['a', 'b', 'c', 'd', 'e'];
  expect(projectRegionRows(before, ['x', 'y', 'z'], ['b', 'd', 'e', 'outside'])).toEqual(['y', 'z']);
  expect(projectRegionRows(before, ['header'], ['e'])).toEqual(['header']);
  expect(projectRegionRows(before, ['header'], ['outside'])).toEqual([]);
  expect(projectRegionRows(before, undefined, ['a', 'b'])).toEqual([]);
});
