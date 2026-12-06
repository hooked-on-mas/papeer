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
        ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-mono, monospace)", fontSize: "0.875rem" },
        ".cm-content": { minHeight: "100%", padding: "12px 0" },
        ".cm-citation": { border: "1px solid var(--border)", borderRadius: "4px", padding: "0 4px", background: "var(--muted)", color: "var(--primary)" }, ".cm-gutters": { background: "transparent", color: "var(--muted-foreground)", border: "none" },
        ".cm-panels": { background: "var(--muted)", color: "var(--foreground)" }, ".cm-textfield": { background: "var(--background)", color: "var(--foreground)" },
        ".cm-button": { color: "var(--foreground)", background: "var(--background)" }, ".cm-cursor": { borderLeftColor: "currentColor" } }),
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
    <div ref={host} className="min-h-0 flex-1 overflow-hidden rounded-lg border" />
  </div>;
}
