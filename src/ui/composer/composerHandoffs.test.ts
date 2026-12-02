import { describe, expect, it } from 'vitest';
import { createComposerHandoffs } from './composerHandoffs';

type Owner = 'witness' | 'other';
type Panel = 'idle' | `${Owner}-claimed` | `${Owner}-waiting`;
type Image = 'idle' | `${Owner}-current` | `${Owner}-invalidated`;
type Model = { panel: Panel; image: Image };
const events = [
  'claim-panel',
  'wait-panel-witness',
  'wait-panel-current',
  'wait-panel-foreign',
  'release-panel-witness',
  'release-panel-current',
  'release-panel-foreign',
  'invalidate-panel',
  'claim-image',
  'release-image-witness',
  'release-image-current',
  'release-image-foreign',
  'invalidate-image'
] as const;
type Event = (typeof events)[number];

// Track an arbitrary original request. Objects distinct from it can be the current owner or a foreign caller.
function transition({ panel, image }: Model, event: Event): Model {
  switch (event) {
    case 'claim-panel':
      panel = 'other-claimed';
      break;
    case 'wait-panel-witness':
      if (panel === 'witness-claimed') panel = 'witness-waiting';
      break;
    case 'wait-panel-current':
      if (panel === 'witness-claimed') panel = 'witness-waiting';
      else if (panel === 'other-claimed') panel = 'other-waiting';
      break;
    case 'release-panel-witness':
      if (panel.startsWith('witness-')) panel = 'idle';
      break;
    case 'release-panel-current':
    case 'invalidate-panel':
      panel = 'idle';
      break;
    case 'claim-image':
      image = 'other-current';
      break;
    case 'release-image-witness':
      if (image.startsWith('witness-')) image = 'idle';
      break;
    case 'release-image-current':
      image = 'idle';
      break;
    case 'invalidate-image':
      if (image === 'witness-current') image = 'witness-invalidated';
      else if (image === 'other-current') image = 'other-invalidated';
      break;
    case 'wait-panel-foreign':
    case 'release-panel-foreign':
    case 'release-image-foreign':
      break;
  }
  return { panel, image };
}

function replay(trace: Event[]): Model {
  const handoffs = createComposerHandoffs();
  const panel = handoffs.claimPanel();
  const image = handoffs.claimImage('same', 1);
  const foreign = { ...image };
  for (const event of trace) {
    switch (event) {
      case 'claim-panel':
        handoffs.claimPanel();
        break;
      case 'wait-panel-witness':
        handoffs.waitForPanel(panel);
        break;
      case 'wait-panel-current':
        if (handoffs.panel) handoffs.waitForPanel(handoffs.panel);
        break;
      case 'wait-panel-foreign':
        handoffs.waitForPanel(foreign);
        break;
      case 'release-panel-witness':
        handoffs.releasePanel(panel);
        break;
      case 'release-panel-current':
        if (handoffs.panel) handoffs.releasePanel(handoffs.panel);
        break;
      case 'release-panel-foreign':
        handoffs.releasePanel(foreign);
        break;
      case 'invalidate-panel':
        handoffs.invalidatePanel();
        break;
      case 'claim-image':
        handoffs.claimImage('same', 1);
        break;
      case 'release-image-witness':
        handoffs.releaseImage(image);
        break;
      case 'release-image-current':
        if (handoffs.image) handoffs.releaseImage(handoffs.image);
        break;
      case 'release-image-foreign':
        handoffs.releaseImage(foreign);
        break;
      case 'invalidate-image':
        handoffs.invalidateImage('owner-changed');
        break;
    }
  }
  expect(handoffs.snapshot.imagePending).toBe(handoffs.image !== null);
  expect(handoffs.ownsImage(foreign)).toBe(false);
  const panelOwner = handoffs.panel === panel ? 'witness' : 'other';
  const imageOwner = handoffs.image === image ? 'witness' : 'other';
  return {
    panel: !handoffs.panel ? 'idle' : `${panelOwner}-${handoffs.snapshot.panelPending ? 'waiting' : 'claimed'}`,
    image: !handoffs.image ? 'idle' : `${imageOwner}-${handoffs.ownsImage(handoffs.image) ? 'current' : 'invalidated'}`
  };
}

describe('composer keyboard handoff ownership', () => {
  it('preserves request identity and leaves the independent channel untouched on every reachable transition', () => {
    const initial: Model = { panel: 'witness-claimed', image: 'witness-current' };
    expect(replay([])).toEqual(initial);
    const work: { state: Model; trace: Event[] }[] = [{ state: initial, trace: [] }];
    const seen = new Set([JSON.stringify(initial)]);
    for (const { state, trace } of work) {
      for (const event of events) {
        const nextTrace = [...trace, event];
        const next = transition(state, event);
        expect(replay(nextTrace), nextTrace.join(' → ')).toEqual(next);
        const key = JSON.stringify(next);
        if (seen.has(key)) continue;
        seen.add(key);
        work.push({ state: next, trace: nextTrace });
      }
    }
    expect(seen.size).toBe(25);
  });
});
