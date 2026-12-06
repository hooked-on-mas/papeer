import { Decoration, EditorView, MatchDecorator, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { parseMarkdownCitationUri } from '../../../runtime/markdown/markdownCitations';

class CitationChip extends WidgetType {
  constructor(readonly label: string) { super(); }
  eq(other: CitationChip) { return other.label === this.label; }
  toDOM() {
    const chip = document.createElement('span');
    chip.className = 'cm-citation';
    chip.textContent = this.label;
    return chip;
  }
  ignoreEvent() { return false; }
}

// A link on one line; the label may hold one level of [12]-style brackets.
const links = new MatchDecorator({
  regexp: /\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\((papeer:\/\/citation\/[^()\s]+)\)/g,
  decoration: ([, label, uri]) => parseMarkdownCitationUri(uri) ? Decoration.replace({
    widget: new CitationChip(label.replace(/&#(\d+);/g, (_entity, code: string) => String.fromCodePoint(Number(code))) || '出典'),
  }) : null,
});

/**
 * Shows a citation as its label alone, since the address takes many lines in a narrow editor.
 * The note's text is unchanged; the cursor steps over the link and deleting removes all of it.
 */
export const citationChips = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = links.createDeco(view); }
  update(update: ViewUpdate) { this.decorations = links.updateDeco(update, this.decorations); }
}, {
  decorations: plugin => plugin.decorations,
  provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.decorations ?? Decoration.none),
});
