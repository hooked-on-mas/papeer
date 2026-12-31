/** A page of the shown PDF and the size to draw it at: `width` CSS pixels, `pixelRatio` canvas pixels to each. */
export type PictureSpec = Readonly<{ pdfPage: number; widthPt: number; heightPt: number; width: number; pixelRatio: number }>;
export type PictureDrawing<C> = { result: Promise<C | null>; cancel(): void };

const same = (a: PictureSpec, b: PictureSpec) => a.pdfPage === b.pdfPage && a.width === b.width && a.pixelRatio === b.pixelRatio;

/** Whether `touched` holds, or did when last asked less than `restMs` ago: between two strokes of a pen is no time to start something. */
export function untilAtRest(touched: () => boolean, restMs: number, now = () => performance.now()): () => boolean {
  let last = -Infinity;
  return () => { if (touched()) last = now(); return now() - last < restMs; };
}

/**
 * Pictures of the page being read and of those beside it, so that turning to one shows it at once instead of a white
 * page while it is drawn. Only what `prepare` names is held: the page being read and the ones it lists.
 */
export class PagePictures<C> {
  private readonly held = new Map<number, { spec: PictureSpec; canvas: C }>();
  private wanted: readonly PictureSpec[] = [];
  private drawing: { spec: PictureSpec; job: PictureDrawing<C> } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly port: { release(canvas: C): void };

  constructor(port: { release(canvas: C): void }) { this.port = port; }

  /** The page's picture, perhaps from another zoom. It stays this store's, which may take it back. */
  at(pdfPage: number): C | null { return this.held.get(pdfPage)?.canvas ?? null; }

  /** Holds a picture of the page being read, made from what is on the screen already. */
  keep(spec: PictureSpec, copy: () => C | null): void {
    const old = this.held.get(spec.pdfPage); if (old && same(old.spec, spec)) return;
    const canvas = copy(); if (canvas) this.put(spec, canvas);
  }

  /** Draws `specs` one after another, a little later and not while `busy`, and lets go of every page but those and `current`. */
  prepare(current: number, specs: readonly PictureSpec[], draw: (spec: PictureSpec) => PictureDrawing<C>, delay: number, busy = () => false): void {
    this.pause();
    this.wanted = specs;
    for (const [page, { canvas }] of this.held) if (page !== current && !specs.some(spec => spec.pdfPage === page)) {
      this.held.delete(page); this.port.release(canvas);
    }
    const next = () => {
      this.timer = undefined;
      const spec = this.wanted.find(value => { const old = this.held.get(value.pdfPage); return !old || !same(old.spec, value); });
      if (!spec) return;
      if (busy()) { this.timer = setTimeout(next, delay); return; }
      const mine = this.drawing = { spec, job: draw(spec) };
      void mine.job.result.then(canvas => {
        if (this.drawing !== mine) { if (canvas) this.port.release(canvas); return; }
        this.drawing = null;
        if (canvas) this.put(spec, canvas);
        // One that cannot be drawn is not tried again until the pages are asked for anew.
        else this.wanted = this.wanted.filter(value => value !== spec);
        next();
      });
    };
    this.timer = setTimeout(next, delay);
  }

  /** Stops drawing and keeps what there is: the page turned to comes first. */
  pause(): void {
    clearTimeout(this.timer); this.timer = undefined; this.wanted = [];
    const { drawing } = this; this.drawing = null; drawing?.job.cancel();
  }

  clear(): void {
    this.pause();
    for (const { canvas } of this.held.values()) this.port.release(canvas);
    this.held.clear();
  }

  private put(spec: PictureSpec, canvas: C) {
    const old = this.held.get(spec.pdfPage); this.held.set(spec.pdfPage, { spec, canvas });
    if (old) this.port.release(old.canvas);
  }
}
