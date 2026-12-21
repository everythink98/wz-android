import assert from 'node:assert/strict';
export function feedGestures(focus) {
  const kinds = [
    'settling-vertical',
    'horizontal',
    'short-horizontal',
    'short-slow-horizontal',
    'vertical-diagonal',
    'vertical-horizontal',
    'horizontal-vertical',
    'fling-horizontal',
    'fling-short-horizontal',
    'handoff-short-horizontal',
    'handoff-diagonal-short-horizontal',
    'fling-tap',
    'reverse',
    'cancel'
  ];

  const selectedKinds = focus ? focus.split(',') : kinds;
  assert(
    selectedKinds.every((kind) => kinds.includes(kind)),
    'Select existing gesture kinds for a focused reproduction.'
  );
  const cases = [];
  for (const kind of selectedKinds) {
    for (const duration of kind === 'short-slow-horizontal'
      ? [800]
      : kind.includes('short-horizontal')
        ? [80, 120]
        : [120, 350, 800]) {
      for (const direction of [1, -1]) {
        cases.push({ kind, duration, direction });
      }
    }
  }
  return cases;
}
