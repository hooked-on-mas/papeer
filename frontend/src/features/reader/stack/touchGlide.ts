/** A pane scrolled by the reader's own touch handling has no momentum of its own: this carries on after the finger lifts. */
type Sample = { x: number; y: number; time: number };
/** Only the last moments of the movement say how fast the finger left. */
const WINDOW_MS = 100;
/** A finger that rested this long before lifting has stopped the page. */
const REST_MS = 60;
/** The time in which the speed falls to 1/e. */
export const GLIDE_TIME_MS = 325;
const LEAST_SPEED = 0.05, MOST_SPEED = 6;

export function createGlideMeter() {
  let samples: Sample[] = [];
  return {
    reset() { samples = []; },
    add(sample: Sample) {
      samples = [...samples.filter(old => sample.time - old.time <= WINDOW_MS), sample];
    },
    /** Pixels per millisecond that the content should keep moving by, opposite to a scroll position. */
    release(time: number): { x: number; y: number } | null {
      const first = samples[0], last = samples[samples.length - 1];
      samples = [];
      if (!first || !last || time - last.time > REST_MS || last.time - first.time < 8) return null;
      const speed = (from: number, to: number) => {
        const value = (to - from) / (last.time - first.time);
        return Math.abs(value) < LEAST_SPEED ? 0 : Math.max(-MOST_SPEED, Math.min(MOST_SPEED, value));
      };
      const x = speed(first.x, last.x), y = speed(first.y, last.y);
      return x || y ? { x, y } : null;
    },
  };
}

/** How far a glide that began at `speed` has gone after `elapsed` ms. */
export function glideDistance(speed: number, elapsed: number): number {
  return speed * GLIDE_TIME_MS * (1 - Math.exp(-elapsed / GLIDE_TIME_MS));
}
/** Whether what is left of it can no longer be seen. */
export function glideEnded(speed: { x: number; y: number }, elapsed: number): boolean {
  return Math.max(Math.abs(speed.x), Math.abs(speed.y)) * GLIDE_TIME_MS * Math.exp(-elapsed / GLIDE_TIME_MS) < 0.5;
}
