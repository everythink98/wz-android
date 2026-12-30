import { HTMLElement, parse } from 'node-html-parser';
import { expect, it } from 'vitest';
import { withHtmlWorkBudget } from '../helpers/htmlWorkBudget';

it('counts traversal on roots produced inside the measured operation', () => {
  expect(() =>
    withHtmlWorkBudget(1, (register) => {
      const root = parse('<div>body</div>');
      register(root);
      return root.childNodes.length;
    })
  ).toThrow('exceeded 1 DOM reads');
});

it('restores already wrapped HTML methods if installing a later probe fails', () => {
  const prototype = HTMLElement.prototype;
  const { querySelector, querySelectorAll, getAttribute } = Object.getOwnPropertyDescriptors(prototype);
  try {
    Object.defineProperty(prototype, 'getAttribute', { ...getAttribute, value: undefined });
    expect(() => withHtmlWorkBudget(1, () => null)).toThrow('Missing HTML method getAttribute');
    expect(Object.getOwnPropertyDescriptor(prototype, 'querySelector')).toEqual(querySelector);
    expect(Object.getOwnPropertyDescriptor(prototype, 'querySelectorAll')).toEqual(querySelectorAll);
  } finally {
    Object.defineProperties(prototype, { querySelector, querySelectorAll, getAttribute });
  }
});
