import { SHAPE_KINDS, type InkTool } from '../../ink/inkGeometry.ts';
import type { InkPreferenceValues } from '../inkEditor';
import type { InkObject } from '../../../runtime/edits/contracts';
import type { EditScope } from '../../../runtime/edits/ports';
import type { CanonicalAnnotationMode } from '../annotations/CanonicalAnnotationEditor';
import { COLOR_HISTORY_LIMIT, inkColorsKey, inkPreferenceKey, pickInkPreferences, readColorUses, validateInkPreferences, type InkPreferenceStorage } from './inkPreferencePersistence.ts';

type State = InkPreferenceValues & {
  quickColors: string[]; returnAfterErase: boolean; tool: InkTool; mode: CanonicalAnnotationMode; lastPen: InkTool; lastShape: InkTool; lastRange: InkTool; version: number; listOpen: boolean;
  clipboard: { annotations: InkObject[]; sourceWidthPt: number };
  persistenceError: string | null;
};

/** One scope's tools and canonical clipboard outlive individual document views. */
export class DocumentInkSettings {
  readonly scope: EditScope;
  private storage: InkPreferenceStorage | null = null;
  constructor(scope: EditScope, storage: InkPreferenceStorage | null = null) {
    this.scope = Object.freeze({ ...scope });
    try {
      this.storage = storage;
      const raw = this.storage?.getItem(inkPreferenceKey(this.scope));
      if (raw != null) {
        const parsed = JSON.parse(raw) as { version?: unknown; preferences?: unknown };
        const preferences = parsed?.version === 1 && Object.keys(parsed).length === 2 ? validateInkPreferences(parsed.preferences) : null;
        if (!preferences) throw new Error('invalid-ink-preferences');
        this.state = { ...this.state, ...preferences };
      }
      this.uses = readColorUses(storage?.getItem(inkColorsKey(this.scope)));
      this.state.quickColors = this.rankedColors().slice(0, 3);
    } catch { this.state = { ...this.state, persistenceError: '書き込み設定を読み込めませんでした。初期設定で表示しています。' }; }
  }
  // Reading first: a drag selects text rather than drawing. A notebook switches to the pen by itself.
  private state: State = { quickColors: [], returnAfterErase: false, tool: 'select', mode: 'ink', lastPen: 'pen', lastShape: 'rectangle', lastRange: 'region', version: 0, listOpen: false,
    color: '#dc2626', width: .003, highColor: '#facc15', highWidth: .025, straight: true, partial: false,
    eraserRadius: 10, highlightOnly: false, fingerDraw: false, presets: [], clipboard: { annotations: [], sourceWidthPt: 1 }, persistenceError: null };
  private listeners = new Set<() => void>();
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private update(fields: Partial<State>) { this.state = { ...this.state, ...fields }; this.listeners.forEach(listener => listener()); }
  setTool = (tool: InkTool) => this.update({ tool, mode: 'ink', version: this.state.version + 1,
    lastPen: ['pen', 'highlighter', ...SHAPE_KINDS].includes(tool) ? tool : this.state.lastPen,
    lastShape: SHAPE_KINDS.includes(tool) ? tool : this.state.lastShape,
    lastRange: ['region', 'lasso'].includes(tool) ? tool : this.state.lastRange });
  private uses = new Map<string, number>();
  private rankedColors() {
    return [...this.uses.keys()].sort((a, b) => this.uses.get(b)! - this.uses.get(a)!);
  }
  toggleEraseReturn = () => this.update({ returnAfterErase: !this.state.returnAfterErase });
  erased = () => {
    if (this.state.returnAfterErase && this.state.tool === 'eraser') this.setTool(this.state.lastPen);
  };
  private usedColor(value: string) {
    const hex = value.toLowerCase();
    const count = this.uses.get(hex) ?? 0;
    this.uses.delete(hex);
    if (this.uses.size >= COLOR_HISTORY_LIMIT) {
      // Map iteration is oldest first. Evict the oldest of the least used colors.
      const least = Math.min(...this.uses.values());
      for (const [color, uses] of this.uses) {
        if (uses === least) { this.uses.delete(color); break; }
      }
    }
    this.uses.set(hex, count + 1);
    return this.rankedColors().slice(0, 3);
  }
  getVersion = () => this.state.version;
  private lastOpenedId: string | null = null;
  private freshDocument = false;
  /**
   * True once after another document was opened. A notebook then replaces a leftover range tool (the one a placed
   * text or a paste leaves on) with the pen; a remount of the same notebook keeps the tool chosen in it.
   */
  takeFreshDocument = () => { const fresh = this.freshDocument; this.freshDocument = false; return fresh; };
  /**
   * Opening another paper starts in reading, so a tool left over from a notebook cannot block selecting its text.
   * Opening the same document again (a layout change remounts its view) keeps the tool in use.
   */
  openDocument = (documentId: string, startsReading: boolean) => {
    const changed = this.lastOpenedId !== documentId;
    this.lastOpenedId = documentId;
    if (changed) this.freshDocument = true;
    if (changed && startsReading && this.state.mode === 'ink' && this.state.tool !== 'select') this.setTool('select');
  };
  setAnnotationMode = (mode: CanonicalAnnotationMode) => this.update({ mode, tool: 'select', version: this.state.version + 1 });
  setListOpen = (listOpen: boolean) => this.update({ listOpen });
  retryPersistence = () => {
    try {
      if (this.uses.size) this.storage?.setItem(inkColorsKey(this.scope), JSON.stringify([...this.uses]));
      this.storage?.setItem(inkPreferenceKey(this.scope), JSON.stringify({ version: 1, preferences: pickInkPreferences(this.state) }));
      this.update({ persistenceError: null });
    } catch { this.update({ persistenceError: '書き込み設定をこの端末に保存できませんでした。現在の設定はこの画面に保持しています。' }); }
  };
  change = (values: Partial<InkPreferenceValues>, phase?: 'preview') => {
    const preferences = validateInkPreferences({ ...pickInkPreferences(this.state), ...values });
    if (!preferences) { this.update({ persistenceError: '書き込み設定が不正なため変更できませんでした。' }); return; }
    if (phase === 'preview') { this.update(preferences); return; }
    const color = values.color ?? values.highColor;
    this.update(color ? { ...preferences, quickColors: this.usedColor(color) } : preferences); this.retryPersistence();
  };
  put = (annotations: InkObject[], sourceWidthPt: number) => this.update({ clipboard: { annotations: structuredClone(annotations), sourceWidthPt } });
}
