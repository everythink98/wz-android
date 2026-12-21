import { expect } from '@jest/globals';
import type { TestInstance } from 'test-renderer';
import type { render } from './render';
import { groupedChecks } from '../helpers/groupedChecks';

export const { expectNoCalls, expectCalledOnce, expectIncludes, expectExcludes } = groupedChecks(expect);

type View = Awaited<ReturnType<typeof render>>;
// Locate the owner of a layout or accessibility behavior through incidental wrappers.
export function ancestor(node: TestInstance, matches: (parent: TestInstance) => boolean) {
  for (let parent = node.parent; parent; parent = parent.parent) if (matches(parent)) return parent;
  throw new Error(`No matching container for ${node.props.testID ?? node.props.accessibilityLabel ?? node.type}`);
}

export function expectTexts(view: Pick<View, 'getByText'>, ...texts: string[]) {
  for (const text of texts) expect(view.getByText(text)).toBeTruthy();
}
export function expectLabels(view: Pick<View, 'getByLabelText'>, ...labels: string[]) {
  for (const label of labels) expect(view.getByLabelText(label)).toBeTruthy();
}
export function expectNoTexts(view: Pick<View, 'queryByText'>, ...texts: string[]) {
  for (const text of texts) expect(view.queryByText(text)).toBeNull();
}
export function expectNoLabels(view: Pick<View, 'queryByLabelText'>, ...labels: string[]) {
  for (const label of labels) expect(view.queryByLabelText(label)).toBeNull();
}
