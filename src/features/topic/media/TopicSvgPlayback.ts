type HorizontalBounds = { left: number; right: number };

export function topicSvgDistance(
  rect: HorizontalBounds & { top: number; bottom: number; height: number },
  screen: { width: number; height: number },
  clip?: HorizontalBounds
) {
  const left = Math.max(0, clip?.left ?? 0);
  const right = Math.min(screen.width, clip?.right ?? screen.width);
  if (Math.min(rect.right, right) <= Math.max(rect.left, left)) return Infinity;
  if (rect.bottom <= 0 || rect.top >= screen.height || rect.height <= 0) return Infinity;
  return Math.abs((rect.top + rect.bottom - screen.height) / 2);
}

type Candidate = {
  distance: () => number;
  select: (selected: boolean) => void;
};

// One owner per topic. Only visible animated images register. Read geometry
// once after movement has settled, never on a scroll frame.
export class TopicSvgPlayback {
  private readonly candidates = new Set<Candidate>();
  private selected?: Candidate;
  private wake?: ReturnType<typeof setTimeout>;
  // The list, tables and galleries may overlap. A recycled row can only release
  // its own drag. A null set means this playback session has been disposed.
  private drags: Set<object> | null = new Set();

  constructor(private readonly untilSettled: () => number) {}

  register(candidate: Candidate) {
    if (!this.drags) return () => {};
    this.candidates.add(candidate);
    this.schedule();
    return () => {
      this.candidates.delete(candidate);
      if (this.selected === candidate) this.selected = undefined;
      if (!this.candidates.size) this.cancelWake();
      else this.schedule();
    };
  }

  motion(event: 'begin' | 'scroll' | 'end', owner: object = this) {
    if (!this.drags) return;
    if (event === 'begin') {
      this.drags.add(owner);
      this.cancelWake();
    } else if (event === 'end' && !this.drags.delete(owner)) return;
    this.select(undefined);
    this.schedule();
  }

  interrupt() {
    this.drags?.clear();
    this.cancelWake();
    this.select(undefined);
  }

  schedule = () => {
    if (this.wake || this.drags?.size !== 0 || !this.candidates.size) return;
    this.wake = setTimeout(this.choose, Math.max(0, this.untilSettled()));
  };

  private choose = () => {
    this.wake = undefined;
    if (this.drags?.size !== 0) return;
    if (this.untilSettled() > 0) return this.schedule();
    let nearest: Candidate | undefined;
    let distance = Infinity;
    for (const candidate of this.candidates) {
      const next = candidate.distance();
      if (next < distance) {
        distance = next;
        nearest = candidate;
      }
    }
    this.select(nearest);
  };

  private select(next?: Candidate) {
    if (next === this.selected) return;
    this.selected?.select(false);
    this.selected = next;
    next?.select(true);
  }

  private cancelWake() {
    if (this.wake) clearTimeout(this.wake);
    this.wake = undefined;
  }

  dispose() {
    this.drags = null;
    this.interrupt();
    this.candidates.clear();
  }
}
