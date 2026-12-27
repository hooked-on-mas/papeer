import { useEffect, useRef } from "react";
import { basicSetup } from "codemirror";
import { EditorView, placeholder } from "@codemirror/view";
import { EditorState, StateEffect } from "@codemirror/state";
import type { Extension } from '@codemirror/state';
import { markdown } from "@codemirror/lang-markdown";
import { openSearchPanel } from "@codemirror/search";
import { citationChips } from "./citationChips";

// CodeMirror's own panels (search, go to line, folding) speak English unless given these.
const japanesePhrases = EditorState.phrases.of({
  "Find": "検索", "Replace": "置換後", "next": "次へ", "previous": "前へ", "all": "すべて選択", "match case": "大文字小文字を区別",
  "regexp": "正規表現", "by word": "単語単位", "replace": "置換", "replace all": "すべて置換", "close": "閉じる",
  "Go to line": "行へ移動", "go": "移動", "current match": "現在の一致", "replaced $ matches": "$ 件を置換しました",
  "replaced match on line $": "$ 行目を置換しました", "on line": "行", "Fold line": "折りたたむ", "Unfold line": "展開する",
  "Folded lines": "折りたたんだ行", "Unfolded lines": "展開した行", "to": "から", "folded code": "折りたたまれた部分", "unfold": "展開する",
});

type EditorStatePort = { getEditorState: () => EditorState | undefined; setEditorState: (state: EditorState) => void };
export function MarkdownEditor({ value, visible = true, onChange, onBlur, revealEnd, searchRequest = 0, statePort, externalVersion = 0 }: { value: string; visible?: boolean; revealEnd?: number; searchRequest?: number; externalVersion?: number; onChange: (text: string) => void; onBlur: () => void; statePort?: EditorStatePort }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const handlers = useRef({ onChange, onBlur });
  const configuration = useRef<Extension[]>([]);
  const acceptedExternalVersion = useRef(externalVersion);
  handlers.current = { onChange, onBlur };
  useEffect(() => {
    if (!host.current) return;
    const remembered = statePort?.getEditorState();
    const extensions = [
      basicSetup, markdown(), EditorView.lineWrapping, citationChips, japanesePhrases,
      EditorView.contentAttributes.of({ "aria-label": "Markdownノート", role: "textbox", "aria-multiline": "true" }),
      placeholder("ノートを自由に記述できます…"),
      EditorView.updateListener.of(update => { statePort?.setEditorState(update.state); if (update.docChanged) handlers.current.onChange(update.state.doc.toString()); }),
      EditorView.domEventHandlers({ blur: () => handlers.current.onBlur() }),
      EditorView.theme({ "&": { height: "100%", background: "transparent", color: "inherit" },
        ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-sans, sans-serif)", fontSize: "1rem", lineHeight: "1.85" },
        // The text keeps a readable measure; the space beside it still belongs to the editor, so a click there places the cursor.
        ".cm-content": { minHeight: "100%", padding: "12px max(1.75rem, calc(50% - 23rem)) 40vh" },
        ".cm-line": { padding: "0" }, ".cm-lineNumbers": { display: "none !important" }, ".cm-foldGutter span": { opacity: 0.45 },
        ".cm-line span:not([class*='cm-'])": { color: "inherit", textDecoration: "none" },
        ".cm-activeLine, .cm-activeLineGutter": { background: "transparent" },
        ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": { background: "color-mix(in oklch, var(--primary) 26%, transparent) !important" },
        ".cm-citation": { borderRadius: "5px", padding: "1px 6px", fontSize: "0.875em", background: "var(--accent)", color: "var(--primary)" }, ".cm-gutters": { background: "transparent", color: "var(--muted-foreground)", border: "none", position: "absolute !important", left: "max(0.25rem, calc(50% - 24.75rem))" },
        ".cm-panels": { background: "var(--muted)", color: "var(--foreground)", border: "none" }, ".cm-panel.cm-search": { padding: "0.5rem 2rem 0.5rem 0.75rem" },
        ".cm-textfield": { background: "var(--card)", color: "var(--foreground)", border: "1px solid var(--input)", borderRadius: "6px", padding: "0.25rem 0.5rem", fontSize: "0.8125rem" },
        ".cm-button": { color: "var(--foreground)", background: "var(--card)", border: "1px solid var(--input)", borderRadius: "6px", padding: "0.25rem 0.625rem", fontSize: "0.8125rem" }, ".cm-cursor": { borderLeftColor: "currentColor" } }),
    ];
    configuration.current = extensions;
    // Rebind listeners to this owner while retaining CodeMirror's document, selection and history fields.
    const state = remembered?.doc.toString() === value ? remembered.update({ effects: StateEffect.reconfigure.of(extensions) }).state
      : EditorState.create({ doc: value, extensions });
    const editor = new EditorView({ parent: host.current, state });
    view.current = editor;
    return () => { statePort?.setEditorState(editor.state); view.current = null; editor.destroy(); };
    // A mounted editor belongs to one memo (keyed by its attachment ID). Changes are applied below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    if (acceptedExternalVersion.current !== externalVersion) {
      // Remote adoption establishes a new editing base. Never put it in a local Undo group.
      editor.setState(EditorState.create({ doc: value, extensions: configuration.current }));
      statePort?.setEditorState(editor.state); acceptedExternalVersion.current = externalVersion;
    } else {
      const current = editor.state.doc.toString();
      // Templates/append are local commands and remain undoable. An append keeps the cursor and is
      // scrolled to, so a quote taken from the paper beside a long note is seen arriving.
      if (current !== value) editor.dispatch(value.startsWith(current)
        ? { changes: { from: current.length, insert: value.slice(current.length) }, effects: EditorView.scrollIntoView(current.length, { y: 'center' }) }
        : { changes: { from: 0, to: current.length, insert: value } });
    }
  }, [value, externalVersion, statePort]);
  useEffect(() => {
    if (visible && view.current) { view.current.requestMeasure(); view.current.focus(); }
  }, [visible]);
  useEffect(() => {
    if (revealEnd && view.current) view.current.dispatch({ selection: { anchor: view.current.state.doc.length }, scrollIntoView: true });
  }, [revealEnd]);
  // The button lives in the caller's header row; a remount must not reopen an earlier request.
  const handledSearch = useRef(searchRequest);
  useEffect(() => {
    if (searchRequest === handledSearch.current || !view.current) return;
    handledSearch.current = searchRequest; openSearchPanel(view.current);
  }, [searchRequest]);
  return <div className={`${visible ? "flex" : "hidden"} min-h-0 flex-1 flex-col`}>
    <div ref={host} className="min-h-0 flex-1 overflow-hidden" />
  </div>;
}
