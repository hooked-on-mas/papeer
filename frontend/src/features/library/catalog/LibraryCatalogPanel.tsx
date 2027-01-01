import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  FilePlus2, FolderPlus, Loader2, MoreHorizontal, NotebookPen, Plus, Redo2, RefreshCw, Search, SlidersHorizontal, Undo2, X,
} from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../../../components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../../../components/ui/dropdown-menu';
import { Input } from '../../../components/ui/input';
import { NativeSelect } from '../../../components/ui/native-select';
import { TagChip } from '../../../components/ui/TagChip';
import type { WorkspaceSelectionSession } from '../../workspace/WorkspaceSelectionSession';
import { useWorkspaceCommands, useWorkspaceFocusGuard } from '../../workspace/WorkspaceCommandContext';
import type { AttachedNoteCreated, CatalogActions } from '../../workspace/WorkspaceCommandSession';
import { FileChooserHold } from '../../workspace/FileChooserHold';
import { useLocalOnlyLibrary } from '../../workspace/LocalOnlyLibrary';
import { readRecent } from '../../workspace/home/recentItems';
import type { LibraryScopeBinding } from '../../reader/DocumentLibraryBinding';
import type { ContentNavigationSession } from '../../reader/navigation/ContentNavigationSession';
import type { LibraryCreateInput } from '../LibrarySession';
import { RECEIVE_INTERRUPTED } from '../firstReceive';
import { ArrivingPaperRow } from '../files/ArrivingPaperRow';
import { LibraryChildRowView, LibraryFolderRowView } from '../LibraryRows';
import { defaultNoteTitle } from './defaultNoteTitle';
import { titleHighlightParts } from './titleHighlight';
import { LibraryTagEditor, type LibraryTagDraft } from './LibraryTagEditor';
import { LibraryConflictPanel } from './LibraryConflictPanel';
import { LibraryDeleteNotice, LibraryDropOverlay } from './LibraryDeleteNotice';
import { LibraryFolderEditor, type LibraryFolderDraft } from '../tree/LibraryFolderEditor';
import { LibraryRelationEditor, type LibraryRelationDraft } from './LibraryRelationEditor';
import { LibraryBibliographyEditor, createBibliographyDraft, type LibraryBibliographyDraft } from './LibraryBibliographyEditor';
import { LibraryHierarchy } from '../tree/LibraryHierarchy';
import { canonicalLibraryRows, canonicalFolderKey, canonicalItemKey } from '../tree/canonicalLibraryTree';
import { reorderLibraryEntry } from '../tree/canonicalLibraryReorder';
import { canDropLibraryLinks, canLinkLibraryItems } from '../canonicalLibraryOperations';
import { FileArrivalsStatus } from '../files/FileArrivalsStatus';
import { itemFiles } from '../files/itemFiles';
import { useArrivals } from '../files/useFileArrivals';
import { startIdlePdfPreparation } from '../query/idlePdfPreparation';
import { createCanonicalLibraryCorpus, type LibraryPdfTextExtractor } from '../query/canonicalLibraryCorpus';
import type { LibraryCorpusPlace, LibraryQuery, LibrarySnippet } from '../query/LibraryQuerySession';
import { isLibraryPaper } from '../query/LibraryQuerySession';
import { isSummary, newestSummary, summaryLabel } from '../../../runtime/markdown/summaries';
import { DeletedContentComparisonConnection, type DeletedContentComparisonRequest } from '../recovery/DeletedContentComparisonConnection';

/** 「p.3」。注釈の一致は「注釈 p.3」、翻訳側は「訳 p.3」。 */
const snippetPlaceLabel = (snippet: LibrarySnippet) => snippet.place
  ? `${snippet.kind === 'annotation' ? '注釈 ' : ''}${snippet.place.surface === 'translated' ? '訳 ' : ''}p.${snippet.place.number}` : '';

/** A pointer with hover (a mouse) usually means a keyboard is at hand; an iPad without one keeps the plain hint. */
const hasFinePointer = () => typeof window.matchMedia === 'function'
  && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

/** The name is selected so typing replaces it; a ".pdf" ending stays out of the selection. */
const selectRenameTarget = (input: HTMLInputElement) => {
  const value = input.value, end = /\.pdf$/i.test(value) ? value.length - 4 : value.length;
  input.setSelectionRange(0, end > 0 ? end : value.length);
};

/** Conditions that change what the list shows. The order by matches does so only together with words. */
const narrowed = ({ text, scope, tag, read, sort, descending }: LibraryQuery) => scope !== 'metadata' || tag !== '' || read !== 'all'
  || (sort === 'matches' ? !!text.trim() : sort !== 'position' || descending);

const readLibraryPdfText: LibraryPdfTextExtractor = async (...args) => (await import('../query/libraryPdfText')).readLibraryPdfText(...args);
const readPdfDetails = async (bytes: Uint8Array, fileName: string) => (await import('../pdfDetailsReader')).readPdfDetails(bytes, fileName);

/** The same catalog and creation authority surrounds both host-specific rendering adapters. */
export function LibraryCatalogPanel({ binding, navigation, selection, receiving, onItemOpen }: {
  binding: LibraryScopeBinding; navigation: ContentNavigationSession; selection?: WorkspaceSelectionSession | null; onItemOpen?: () => void;
  /** What the first receive of a synced library is doing; '' once an empty list means an empty library. */
  receiving: string;
}) {
  const library = useMemo(() => binding.sessions.getLibrary(), [binding.sessions]);
  const commands = useWorkspaceCommands();
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const display = useSyncExternalStore(library.query.subscribe, library.query.getSnapshot, library.query.getSnapshot);
  const corpus = useMemo(() => createCanonicalLibraryCorpus(binding.repository, readLibraryPdfText, binding.pdfTextStore,
    () => readRecent(binding.recentItems)), [binding.repository, binding.pdfTextStore, binding.recentItems]);
  useEffect(() => { library.query.setCorpus(corpus); }, [library, corpus]);
  const registry = useSyncExternalStore(binding.sessions.subscribe, binding.sessions.getSnapshot, binding.sessions.getSnapshot);
  const replication = useSyncExternalStore(binding.replication.subscribe, binding.replication.getSnapshot, binding.replication.getSnapshot);
  const awaiting = useArrivals(binding.repository, files => !!files?.online && files.missing.size > 0);
  const localOnly = useLocalOnlyLibrary();
  const showSuspended = replication.suspended && !replication.starting && !localOnly;
  const selected = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot, navigation.getSnapshot);
  const [createDraft, setCreateDraft] = useState<{ title: string; kind: LibraryCreateInput['kind'] } | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(() => narrowed(display.query));
  const [opening, setOpening] = useState(false);
  // 本文も検索 widens one search only; clearing the words goes back to the quick name search.
  const widened = useRef(false);
  const [composing, setComposing] = useState<string | null>(null);
  const [importProgress, setImportProgress] = useState('');
  const [renaming, setRenaming] = useState<{ itemId: string; title: string; expectedTitle: string } | null>(null);
  const [checked, setChecked] = useState<string[]>([]), [tagDraft, setTagDraft] = useState<LibraryTagDraft | null>(null);
  const [openKeys, setOpenKeys] = useState<Set<string>>(() => new Set());
  const [focusedKey, setFocusedKey] = useState<string | null>(null), [focusRequest, setFocusRequest] = useState(0);
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null), [folderDraft, setFolderDraft] = useState<LibraryFolderDraft | null>(null);
  const [selectedOwnerId, setSelectedOwnerId] = useState<string | null>(null), [relationDraft, setRelationDraft] = useState<LibraryRelationDraft | null>(null);
  const [bibliographyDraft, setBibliographyDraft] = useState<LibraryBibliographyDraft | null>(null);
  const [comparison, setComparison] = useState<DeletedContentComparisonRequest | null>(null);
  // Right-click menu (PC only): the data stays after closing so the menu does not empty itself while it fades out.
  const [contextMenu, setContextMenu] = useState<{ kind: 'item' | 'folder'; id: string; x: number; y: number; startMove?: () => void } | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const contextAnchor = useMemo(() => contextMenu ? { getBoundingClientRect: () => DOMRect.fromRect({ x: contextMenu.x, y: contextMenu.y, width: 0, height: 0 }) } : undefined,
    [contextMenu]);
  const [finePointer] = useState(hasFinePointer);
  // The notice after a delete; deletionId is absent when the record could not be found, so there is nothing to undo.
  const [deleteNotice, setDeleteNotice] = useState<{ seq: number; message: string; deletionId?: string; undoId?: string } | null>(null);
  const deleteNoticeSeq = useRef(0);
  // A file is being dragged over the window.
  const [fileDragging, setFileDragging] = useState(false);
  const attachmentInput = useRef<HTMLInputElement>(null), attachmentOwner = useRef<string | null>(null);
  const pdfInput = useRef<HTMLInputElement>(null);
  const chooser = useRef(new FileChooserHold());
  const cancelChooser = useCallback(() => {
    const token = chooser.current.current(); if (token) chooser.current.end(token); attachmentOwner.current = null;
  }, []);
  // The page body that hosts the hidden attachment picker, taken from this panel's own element.
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);
  const attachPortalHost = useCallback((node: HTMLElement | null) => { if (node) setPortalHost(node.ownerDocument.body); }, []);
  const attachPdf = useCallback((node: HTMLInputElement | null) => {
    pdfInput.current?.removeEventListener('cancel', cancelChooser); pdfInput.current = node;
    node?.addEventListener('cancel', cancelChooser);
  }, [cancelChooser]);
  const attachAttachment = useCallback((node: HTMLInputElement | null) => {
    attachmentInput.current?.removeEventListener('cancel', cancelChooser); attachmentInput.current = node;
    node?.addEventListener('cancel', cancelChooser);
  }, [cancelChooser]);
  useEffect(() => {
    const flight = chooser.current;
    const inputs = [attachmentInput.current, pdfInput.current];
    inputs.forEach(input => { input?.removeEventListener('cancel', cancelChooser); input?.addEventListener('cancel', cancelChooser); });
    return () => { flight.clear(); inputs.forEach(input => input?.removeEventListener('cancel', cancelChooser)); };
  }, [cancelChooser]);
  const chooseFile = (input: HTMLInputElement | null) => {
    if (!input) return;
    const token = chooser.current.begin(); if (!token) return;
    try { input.click(); } catch { chooser.current.end(token); }
  };
  const finishFile = (token: object) => chooser.current.end(token);
  const itemById = useMemo(() => new Map(state.items.map(item => [item.id, item])), [state.items]);
  const deletedItemById = useMemo(() => new Map(state.deletedItems.map(item => [item.id, item])), [state.deletedItems]);
  const folderById = useMemo(() => new Map(state.folders.map(folder => [folder.id, folder])), [state.folders]);
  const folderCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of state.items) {
      if (item.ownerId || !item.folderId) continue;
      const seen = new Set<string>();
      let fid: string | null = item.folderId;
      while (fid && !seen.has(fid)) {
        seen.add(fid);
        counts.set(fid, (counts.get(fid) ?? 0) + 1);
        fid = folderById.get(fid)?.parentId ?? null;
      }
    }
    return counts;
  }, [state.items, folderById]);
  const catalogIds = useMemo(() => new Set(state.items.map(item => item.id)), [state.items]);
  const rows = useMemo(() => display.flat ? display.ids.flatMap(id => {
    const item = itemById.get(id); return item ? [{ key: canonicalItemKey(id), id, kind: 'item' as const, depth: 0,
      parentKey: null, label: item.title, expandable: false, expanded: false }] : [];
  }) : canonicalLibraryRows({ items: state.items, folders: state.folders, links: state.links, expanded: openKeys }),
  [state.items, state.folders, state.links, openKeys, display.flat, display.ids, itemById]);
  // A summary has no row in the tree, so the row of its paper stands for it.
  const openedItem = selected.documentId ? itemById.get(selected.documentId) : undefined;
  const treeItemId = openedItem && isSummary(openedItem) && openedItem.ownerId ? openedItem.ownerId : selected.documentId;
  const locationKeys = useMemo(() => {
    const item = treeItemId ? itemById.get(treeItemId) : undefined; if (!item) return '';
    const owner = item.ownerId ? itemById.get(item.ownerId) : undefined;
    const keys = owner ? [canonicalItemKey(owner.id)] : [], seen = new Set<string>(); let folderId = (owner ?? item).folderId;
    while (folderId && !seen.has(folderId)) { seen.add(folderId); keys.push(canonicalFolderKey(folderId)); folderId = folderById.get(folderId)?.parentId ?? null; }
    return keys.join('|');
  }, [treeItemId, itemById, folderById]);
  const visibleIds = useMemo(() => new Set(rows.filter(row => row.kind === 'item').map(row => row.id)), [rows]);
  const currentRowId = selected.documentId && visibleIds.has(selected.documentId) ? selected.documentId : treeItemId;
  const checkedIds = checked.filter(id => visibleIds.has(id));
  const selectedFolder = state.folders.find(folder => folder.id === selectedFolderId);
  const selectionAttempted = useRef(false), selectionMounted = useRef(false);
  useLayoutEffect(() => { selectionMounted.current = true; return () => { selectionMounted.current = false; }; }, []);
  const [selectionRetry, setSelectionRetry] = useState(0);
  useEffect(() => {
    if (!selection || selectionAttempted.current || !registry.ready || !registry.active || !navigation.isAvailable() || !state.ready || state.heads.length !== 1 || !state.selectedVersion) return;
    selectionAttempted.current = true;
    const candidate = selection.candidate(); if (!candidate) return;
    const { value, generation } = candidate;
    const availability = navigation.getAvailabilityRevision();
    if (value.folderId && state.folders.some(folder => folder.id === value.folderId)) setSelectedFolderId(value.folderId);
    if (value.documentId && state.items.some(item => item.id === value.documentId) && navigation.getSnapshot().documentId === null)
      void navigation.restoreDocument(value.documentId, () => selection.isCurrent(generation)).then(result => {
        if (!selectionMounted.current) return;
        if (result.reason === 'stale' && selection.sameTicket(generation) && navigation.getAvailabilityRevision() !== availability && navigation.getSnapshot().documentId === null) {
          selectionAttempted.current = false;
          if (selection.isCurrent(generation) && navigation.isAvailable()) setSelectionRetry(current => current + 1);
        }
      });
  }, [selection, registry.ready, registry.active, state.ready, state.heads, state.selectedVersion, state.items, state.folders, navigation, selectionRetry, selected]);
  const selectedOwner = state.items.find(item => item.id === selectedOwnerId && !item.ownerId && item.kind !== 'attachment');
  const enabled = registry.ready && registry.active;
  const canEdit = enabled && state.ready && !state.busy && !state.pendingId && !state.attachment && state.heads.length === 1;
  const transferring = useArrivals(binding.repository, files => !!files?.active.size);
  const allowPreparation = canEdit && !opening && !importProgress && !transferring
    && !display.loading && !selected.busy && !!binding.pdfTextStore;
  useEffect(() => {
    if (!allowPreparation) return;
    const busy = () => binding.sessions.hasPendingInput() || library.query.getSnapshot().loading
      || binding.replication.getSnapshot().running || library.getSnapshot().busy;
    return startIdlePdfPreparation((signal, pause) =>
      corpus.prepare(library.getSnapshot().items, signal, pause, !finePointer), busy, !finePointer);
  }, [allowPreparation, corpus, finePointer, library, binding, state.selectedVersion, selected.documentId, replication.received, registry.pdfImports]);
  const selectedCatalog = library.getSelectedSnapshot();
  const formOpen = !!renaming || !!tagDraft || !!folderDraft || !!relationDraft || !!bibliographyDraft;
  const scopeFormHeld = useRef(false); scopeFormHeld.current = formOpen || !!createDraft?.title.trim() || opening;
  useWorkspaceFocusGuard('catalog', () => !scopeFormHeld.current && !comparison && !chooser.current.current() && !state.busy && !state.pendingId && !state.attachment);
  useLayoutEffect(() => binding.sessions.registerScopeViewGuard(() => !scopeFormHeld.current), [binding.sessions]);
  const active = useRef(false);
  useLayoutEffect(() => {
    const show = () => { active.current = true; }, hide = () => { active.current = false; };
    show(); window.addEventListener('pageshow', show); window.addEventListener('pagehide', hide);
    return () => { hide(); window.removeEventListener('pageshow', show); window.removeEventListener('pagehide', hide); };
  }, []);
  const revealFolder = (id: string | null, includeSelf = true) => {
    setOpenKeys(values => {
      const next = new Set(values), seen = new Set<string>();
      let current = includeSelf ? id : (id ? folderById.get(id)?.parentId ?? null : null);
      while (current && !seen.has(current)) { seen.add(current); next.add(canonicalFolderKey(current)); current = folderById.get(current)?.parentId ?? null; }
      return next;
    });
  };
  const revealItems = (ids: readonly string[]) => {
    setOpenKeys(values => {
      const next = new Set(values);
      for (const id of ids) {
        const item = itemById.get(id); if (!item) continue;
        next.add(canonicalItemKey(item.id));
        const seen = new Set<string>();
        let current = (item.ownerId ? itemById.get(item.ownerId)?.folderId : item.folderId) ?? null;
        while (current && !seen.has(current)) { seen.add(current); next.add(canonicalFolderKey(current)); current = folderById.get(current)?.parentId ?? null; }
      }
      return next;
    });
  };
  useEffect(() => {
    const id = state.createdFolderId; if (!id) return;
    selection?.select({ folderId: id }); revealFolder(id, false); setSelectedFolderId(id); setSelectedOwnerId(null); setFocusedKey(canonicalFolderKey(id)); setFocusRequest(value => value + 1);
  }, [state.createdFolderId]); // eslint-disable-line react-hooks/exhaustive-deps -- react once to a new creation, not every catalog poll
  useEffect(() => {
    if (locationKeys) setOpenKeys(values => new Set([...values, ...locationKeys.split('|')]));
  }, [locationKeys]);
  useEffect(() => {
    setChecked(values => { const next = values.filter(id => catalogIds.has(id)); return next.length === values.length ? values : next; });
  }, [catalogIds]);
  useEffect(() => {
    if (enabled && !replication.running && !replication.error && active.current) void library.refresh();
  }, [enabled, replication.running, replication.error, library]);
  // What arrived is shown as soon as it is stored; confirming it to Drive takes the pass a while longer.
  useEffect(() => {
    if (enabled && replication.received && active.current) void library.refresh();
  }, [enabled, replication.received, library]);
  // place: the page of a text match, and the words to mark on it; if that page cannot be shown, the item still opens as usual.
  const open = async (id: string, place?: LibraryCorpusPlace, find?: string) => {
    if (!enabled || opening || formOpen) return;
    setOpening(true);
    try {
      const catalog = library.getSnapshot();
      const item = catalog.items.find(value => value.id === id);
      if (!item) return;
      if (place) {
        const result = await navigation.openCitation({ libraryId: binding.repository.scope.libraryId, documentId: id,
          pageId: place.pageId, backgroundRevision: place.backgroundRevision, surface: place.surface }, find);
        if (result.status !== 'blocked') { if (navigation.getSnapshot().documentId === id) onItemOpen?.(); return; }
      }
      const version = catalog.heads.length > 1 ? catalog.selectedVersion ?? undefined : undefined;
      if (commands) await commands.openContent({ id, kind: item.kind }, version);
      else await navigation.openDocument(id, version);
      if (navigation.getSnapshot().documentId === id) onItemOpen?.();
    } finally { setOpening(false); }
  };
  const openDeleted = async (id: string) => {
    if (!enabled || opening || formOpen) return;
    setOpening(true);
    try {
      const catalog = library.getSnapshot();
      await navigation.openDeletedDocument(id, catalog.heads.length > 1 ? catalog.selectedVersion ?? undefined : undefined);
    } finally { setOpening(false); }
  };
  // The name is offered ready-made, so a note is one press away; it avoids the names already used beside it.
  // Where the related panel wants to show the note it asked for; every other way to start or end a creation drops it.
  const createdCallback = useRef<AttachedNoteCreated | undefined>(undefined);
  const startCreate = (ownerId: string | null, folderId?: string | null) => {
    createdCallback.current = undefined;
    const owner = ownerId ? itemById.get(ownerId) : undefined;
    const parentId = folderId !== undefined ? folderId : selectedFolderId;
    const folder = parentId && folderById.has(parentId) ? parentId : null;
    const siblings = owner ? state.items.filter(item => item.ownerId === owner.id)
      : state.items.filter(item => !item.ownerId && item.folderId === folder);
    setSelectedOwnerId(owner?.id ?? null);
    if (owner) setSelectedFolderId(null); else if (folderId !== undefined) setSelectedFolderId(folderId);
    setCreateDraft({ title: defaultNoteTitle(owner?.title ?? null, siblings.map(item => item.title)), kind: 'markdown' });
  };
  // The picker is never opened from an input inside an inert subtree (a closed sidebar): it may not open, and no change/cancel would release the hold.
  const startAttach = (ownerId: string): boolean => {
    const input = attachmentInput.current;
    if (!input || input.closest('[inert]')) return false;
    attachmentOwner.current = ownerId; chooseFile(input); return true;
  };
  // The related panel asks for the same two actions as the row menu; it reads this ref so a stale closure is never used.
  const panelActions = useRef<CatalogActions>({ createAttachedNote: () => false, attachFile: () => false });
  const closeCreate = () => { createdCallback.current = undefined; setCreateDraft(null); setSelectedOwnerId(null); };
  const panelOwner = (ownerId: string) => {
    const owner = itemById.get(ownerId);
    return !!owner && !owner.ownerId && owner.kind !== 'attachment' && canEdit && !formOpen;
  };
  panelActions.current = {
    createAttachedNote: (ownerId, onCreated) => { if (!panelOwner(ownerId)) return false; startCreate(ownerId); createdCallback.current = onCreated; return true; },
    attachFile: ownerId => panelOwner(ownerId) && startAttach(ownerId),
    createNote: () => { if (!canEdit || formOpen) return false; startCreate(null, null); return true; },
    importPdf: () => { if (!canEdit || formOpen || !pdfInput.current) return false; chooseFile(pdfInput.current); return true; },
  };
  useEffect(() => commands?.registerCatalogActions({}, {
    createAttachedNote: (ownerId, onCreated) => panelActions.current.createAttachedNote(ownerId, onCreated),
    attachFile: ownerId => panelActions.current.attachFile(ownerId),
    createNote: () => panelActions.current.createNote?.() ?? false,
    importPdf: () => panelActions.current.importPdf?.() ?? false,
  }), [commands]);
  // The related panel may show the new note itself; otherwise it opens as before.
  const openCreated = async (id: string, kind: LibraryCreateInput['kind']) => {
    const onCreated = createdCallback.current; createdCallback.current = undefined;
    if (onCreated?.(id, kind)) { setOpenedCreatedId(id); return; }
    await open(id);
  };
  const create = async () => {
    const draft = createDraft;
    if (!draft) return;
    if (selectedOwner) {
      revealItems([selectedOwner.id]);
      if (!await library.create({ kind: draft.kind, title: draft.title, ownerId: selectedOwner.id })) return;
    } else {
      const folderId = selectedFolder?.id ?? null;
      revealFolder(folderId);
      if (!await library.create({ kind: draft.kind, title: draft.title, folderId })) return;
    }
    setCreateDraft(null);
    setSelectedOwnerId(null);
    scopeFormHeld.current = formOpen || opening;
    const id = library.getSnapshot().createdId;
    if (id) await openCreated(id, draft.kind);
  };
  const retry = async () => {
    const creating = library.getSnapshot().pendingKind === 'create';
    if (!await library.retry()) return;
    if (!creating) { setRenaming(null); setTagDraft(null); setFolderDraft(null); setRelationDraft(null); setBibliographyDraft(null); return; }
    setCreateDraft(null);
    setSelectedOwnerId(null);
    scopeFormHeld.current = formOpen || opening;
    const id = library.getSnapshot().createdId;
    if (id) await openCreated(id, createDraft?.kind ?? 'markdown');
  };
  const cancelCreate = async () => {
    createdCallback.current = undefined;
    await library.cancelCreate();
  };
  const importAttachment = async (file: File, ownerId: string) => {
    revealItems([ownerId]);
    const saved = await library.importAttachment({ ownerId, name: file.name, mediaType: file.type || 'application/octet-stream',
      read: async () => new Uint8Array(await file.arrayBuffer()) });
    const id = library.getSnapshot().createdId; if (saved && id) await open(id);
  };
  const importPdf = async (file: File) => {
    const folderId = selectedFolder?.id ?? null;
    revealFolder(folderId);
    const saved = await library.importPdf({ name: file.name, folderId, inspect: bytes => readPdfDetails(bytes, file.name), read: async () => new Uint8Array(await file.arrayBuffer()) });
    const id = library.getSnapshot().createdId; if (saved && id) await open(id);
  };
  // Imports in order and opens the last one; a failure stops the rest.
  const importMany = async (files: File[]) => {
    const folderId = selectedFolder?.id ?? null;
    revealFolder(folderId);
    let last: string | null = null;
    try {
      for (const [index, file] of files.entries()) {
        if (files.length > 1) setImportProgress(`PDFを取り込み中（${index + 1} / ${files.length}） ${file.name}`);
        if (!await library.importPdf({ name: file.name, folderId, inspect: bytes => readPdfDetails(bytes, file.name), read: async () => new Uint8Array(await file.arrayBuffer()) })) break;
        last = library.getSnapshot().createdId ?? last;
      }
    } finally { setImportProgress(''); }
    if (last) await open(last);
  };
  const importDropped = useRef<(files: File[]) => void>(() => {});
  importDropped.current = files => {
    if (!canEdit || formOpen) return;
    void importMany(files);
  };
  const dropReady = useRef(false); dropReady.current = canEdit && !formOpen;
  // A PDF dropped anywhere on the window is imported. Without the handlers a browser leaves the app to show a dropped file.
  useEffect(() => {
    const carriesFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes('Files');
    const over = (event: DragEvent) => { if (carriesFiles(event)) event.preventDefault(); };
    const take = (event: DragEvent) => {
      const pdfs = [...event.dataTransfer?.files ?? []].filter(file => file.type === 'application/pdf' || /\.pdf$/i.test(file.name));
      if (!pdfs.length) return;
      // Ahead of the text editor, which would insert the file's bytes.
      event.preventDefault(); event.stopPropagation();
      importDropped.current(pdfs);
    };
    // The overlay counts enter and leave events (Safari reports no relatedTarget on leave); drop, dragend and Esc end it at once.
    let depth = 0;
    const stop = () => { depth = 0; setFileDragging(false); };
    const enter = (event: DragEvent) => { if (!carriesFiles(event)) return; depth++; if (dropReady.current) setFileDragging(true); };
    const leave = (event: DragEvent) => { if (!carriesFiles(event)) return; depth = Math.max(0, depth - 1); if (!depth) setFileDragging(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') stop(); };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragend', stop);
    window.addEventListener('drop', stop, true);
    window.addEventListener('keydown', escape);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', take, true);
    window.addEventListener('drop', over);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragend', stop);
      window.removeEventListener('drop', stop, true);
      window.removeEventListener('keydown', escape);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', take, true);
      window.removeEventListener('drop', over);
    };
  }, []);
  const editTags = (mode: LibraryTagDraft['mode'], ids: string[]) => {
    const targets = state.items.filter(item => ids.includes(item.id));
    const existing = [...new Set(targets.flatMap(item => item.tags))], text = mode === 'replace' ? existing.join('\n') : '';
    setTagDraft({ ids: [...ids], mode, existing, text, initialText: text, removing: [],
      expectedTags: Object.fromEntries(targets.map(item => [item.id, [...item.tags]])) });
  };
  const openLinkDraft = (sourceIds: string[]) => {
    const sources = sourceIds.map(id => itemById.get(id)).filter(Boolean);
    const allPdf = sources.length > 0 && sources.every(item => item?.kind === 'pdf' && !item.ownerId);
    const candidates = allPdf
      ? state.items.filter(item => !item.ownerId && (item.kind === 'markdown' || item.kind === 'notebook'))
      : state.items.filter(item => !item.ownerId && item.kind === 'pdf');
    setRelationDraft({ mode: 'link', sourceIds: [...sourceIds], targetId: candidates[0]?.id ?? '' });
  };
  const saveRelation = async () => {
    if (!relationDraft) return;
    const draft = relationDraft;
    if (draft.mode === 'link') {
      const target = itemById.get(draft.targetId);
      const links = draft.sourceIds.map(id => canLinkLibraryItems(itemById.get(id), target)).filter(value => value !== null);
      if (!links.length || links.length !== draft.sourceIds.length) return;
      revealItems([...draft.sourceIds, draft.targetId]);
      if (await library.addLinks(links)) setRelationDraft(null);
      return;
    }
    if (draft.childNotes === 'detach') {
      for (const id of draft.ids) revealFolder(itemById.get(id)?.folderId ?? null);
    }
    const before = new Set(library.getSnapshot().deletions.map(record => record.id));
    const titles = draft.ids.map(id => {
      const item = itemById.get(id), paper = item && isSummary(item) && item.ownerId ? itemById.get(item.ownerId) : undefined;
      return paper ? summaryLabel(paper.title) : item?.title ?? '';
    });
    if (!await library.deleteItems(draft.ids, draft.childNotes)) return;
    setRelationDraft(null);
    // The record this delete made, if it can be found, is what "元に戻す" restores.
    const record = library.getSnapshot().deletions.find(value => !before.has(value.id) && draft.ids.some(id => value.itemIds.includes(id)));
    setDeleteNotice({ seq: ++deleteNoticeSeq.current, deletionId: record?.id, undoId: library.latestUndoId() ?? undefined,
      message: draft.ids.length === 1 ? `「${titles[0]}」を削除しました` : `${draft.ids.length}件の資料を削除しました` });
    // The deleted document would otherwise stay open read-only; go back to the one before it, or from a summary to its paper.
    const openId = navigation.getSnapshot().documentId;
    if (!record || !openId || !record.itemIds.includes(openId)) return;
    const deleted = itemById.get(openId);
    if (deleted && isSummary(deleted) && deleted.ownerId && !record.itemIds.includes(deleted.ownerId)) void navigation.openDocument(deleted.ownerId);
    else if (navigation.getSnapshot().back.length > 0) void navigation.back();
  };
  const revealDeletion = (deletionId: string) => {
    const record = state.deletions.find(value => value.id === deletionId); if (!record) return false;
    for (const id of record.itemIds) {
      const deletedItem = deletedItemById.get(id); if (!deletedItem) continue;
      revealFolder(deletedItem.folderId);
      if (deletedItem.ownerId && !isSummary(deletedItem)) revealItems([deletedItem.ownerId]);
    }
    return true;
  };
  /** An open summary that the restored one took the place of is left for that one. */
  const restoreDeleted = async (deletionId: string): Promise<boolean> => {
    if (!await library.restoreDeleted(deletionId)) return false;
    const openId = navigation.getSnapshot().documentId, open = openId ? itemById.get(openId) : undefined, items = library.getSnapshot().items;
    if (open?.ownerId && isSummary(open) && !items.some(item => item.id === open.id)) void navigation.openDocument(newestSummary(items, open.ownerId)?.id ?? open.ownerId);
    return true;
  };
  // The notice's 元に戻す: while the delete is still the newest history entry it is a real undo (links and detached notes come back too);
  // otherwise only the deletion record is restored.
  const undoDelete = async (notice: { deletionId?: string; undoId?: string }): Promise<boolean> => {
    if (notice.deletionId) revealDeletion(notice.deletionId);
    if (canEdit && !formOpen && notice.undoId && library.latestUndoId() === notice.undoId) return library.undo();
    return notice.deletionId ? restoreDeleted(notice.deletionId) : false;
  };
  const saveFolder = async () => {
    if (!folderDraft) return;
    const draft = folderDraft;
    const parentId = draft.mode === 'remove' ? (folderById.get(draft.id!)?.parentId ?? draft.parentId) : draft.parentId;
    revealFolder(parentId);
    const saved = draft.mode === 'create' ? await library.createFolder(draft.title, draft.parentId)
      : draft.mode === 'rename' ? await library.renameFolder(draft.id!, draft.title, draft.expectedTitle)
        : draft.mode === 'move-folder' ? await library.moveFolder(draft.id!, draft.parentId)
          : draft.mode === 'move-items' ? await library.moveItems(draft.ids!, draft.parentId) : await library.removeFolder(draft.id!);
    if (saved) {
      revealFolder(parentId); setFolderDraft(null);
      if (draft.mode === 'remove') {
        setSelectedFolderId(parentId); setSelectedOwnerId(null); setFocusedKey(parentId ? canonicalFolderKey(parentId) : null); setFocusRequest(value => value + 1);
      } else if (draft.mode !== 'create' && draft.mode !== 'move-items') {
        setSelectedFolderId(draft.id!); setSelectedOwnerId(null); setFocusedKey(canonicalFolderKey(draft.id!)); setFocusRequest(value => value + 1);
      }
    }
  };
  const folderTargetsAvailable = !folderDraft || folderDraft.mode === 'create' ? true
    : folderDraft.mode === 'move-items' ? !!folderDraft.ids?.length && folderDraft.ids.every(id => { const item = itemById.get(id); return !!item && !item.ownerId; })
      : !!folderDraft.id && folderById.has(folderDraft.id);
  const canBulkLink = checkedIds.length > 0 && (
    checkedIds.every(id => { const item = itemById.get(id); return item?.kind === 'pdf' && !item.ownerId; })
    || (checkedIds.length === 1 && (() => { const item = itemById.get(checkedIds[0]); return !!item && !item.ownerId && (item.kind === 'markdown' || item.kind === 'notebook'); })())
  );
  const hasActiveFilters = narrowed(display.query);
  const allTags = useMemo(
    () => [...new Set([...state.items.flatMap(item => item.tags), ...(display.query.tag ? [display.query.tag] : [])])].sort(),
    [state.items, display.query.tag],
  );

  // Only papers are marked read; notes picked along with them stay as they are.
  const checkedPapers = checkedIds.filter(id => { const item = itemById.get(id); return !!item && isLibraryPaper(item); });
  const syncNow = () => {
    const sync = replication.suspended ? Promise.resolve() : binding.replication.flush().catch(() => undefined);
    if (!replication.suspended) void sync.then(() => binding.shelf?.flush());
    void sync.then(() => library.refresh()).then(() => library.query.retry());
  };
  const setSearchText = (text: string) => {
    const restore = !text && widened.current;
    if (restore) widened.current = false;
    void library.query.setQuery(restore ? { text, scope: 'metadata' } : { text }, true);
  };
  // Opens the row's menu at the pointer. Not for the checkbox or the snippet button, and not for events that only bubbled through React from a portaled menu.
  const openContextMenu = (event: MouseEvent<HTMLElement>, kind: 'item' | 'folder', id: string, startMove?: () => void) => {
    const target = event.target as Element;
    if (!event.currentTarget.contains(target) || target.closest('input,[data-library-snippet]')) return;
    event.preventDefault(); event.stopPropagation();
    setContextMenu({ kind, id, x: event.clientX, y: event.clientY, startMove }); setContextOpen(true);
  };
  // Files that are still to arrive can be asked for before the rest; opening one does the same for that one alone.
  const receiveFirst = async (ids: readonly string[]) => { binding.repository.arrivals?.prefer(await itemFiles(binding.repository, ids, state.items)); };
  const inFolder = (folderId: string) => {
    const within = (id: string | null): boolean => id !== null && (id === folderId || within(folderById.get(id)?.parentId ?? null));
    return state.items.filter(item => within(item.folderId)).map(item => item.id);
  };
  // The same items serve the "…" button and the right-click menu.
  const renderFolderMenu = (folderId: string, startMove?: () => void) => <>
    {awaiting && <><DropdownMenuItem onClick={() => { void receiveFirst(inFolder(folderId)); }}>このフォルダーのPDFを先に受け取る</DropdownMenuItem><DropdownMenuSeparator /></>}
    <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => startCreate(null, folderId)}>このフォルダーにノートを作成</DropdownMenuItem>
    <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => setFolderDraft({ mode: 'create', title: '', parentId: folderId })}>子フォルダーを作成</DropdownMenuItem>
    <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => {
      const folder = folderById.get(folderId);
      if (folder) setFolderDraft({ mode: 'rename', id: folder.id, title: folder.title, expectedTitle: folder.title, parentId: folder.parentId });
    }}>フォルダー名を変更</DropdownMenuItem>
    <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => {
      const folder = folderById.get(folderId);
      if (folder) setFolderDraft({ mode: 'move-folder', id: folder.id, title: folder.title, parentId: folder.parentId });
    }}>フォルダーを移動</DropdownMenuItem>
    {startMove && <DropdownMenuItem disabled={!canEdit || formOpen} onClick={startMove}>並べ替え（位置を変える）</DropdownMenuItem>}
    <DropdownMenuSeparator />
    <DropdownMenuItem variant="destructive" disabled={!canEdit || formOpen} onClick={() => {
      const folder = folderById.get(folderId);
      if (folder) setFolderDraft({ mode: 'remove', id: folder.id, title: folder.title, parentId: folder.parentId });
    }}>フォルダーを削除（内容を残す）</DropdownMenuItem>
  </>;
  const renderItemMenu = (item: (typeof state.items)[number], startMove?: () => void) => {
    // A search also finds summaries: one can be opened or deleted there, and everything else is done on its paper.
    const ofPaper = isSummary(item) && item.ownerId !== null, summary = item.ownerId === null ? newestSummary(state.items, item.id) : undefined;
    return <>
    {/* The box beside a title waits for a pointer to hover, so on a touch screen a selection starts here. */}
    <DropdownMenuItem disabled={!enabled || state.busy || formOpen} onClick={() => setChecked(values => values.includes(item.id) ? values.filter(value => value !== item.id) : [...values, item.id])}>
      {checked.includes(item.id) ? '選択から外す' : '選択（まとめて操作）'}
    </DropdownMenuItem>
    {awaiting && <DropdownMenuItem onClick={() => { void receiveFirst([item.id]); }}>PDFなどを先に受け取る</DropdownMenuItem>}
    <DropdownMenuSeparator />
    {isLibraryPaper(item) && <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => { void library.setRead([item.id], !item.read); }}>
      {item.read ? '未読にする' : '既読にする'}
    </DropdownMenuItem>}
    {!ofPaper && <>
      <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => setRenaming({ itemId: item.id, title: item.title, expectedTitle: item.title })}>改名</DropdownMenuItem>
      <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => editTags('replace', [item.id])}>タグを編集</DropdownMenuItem>
    </>}
    {item.kind === 'pdf' && !item.ownerId && (
      <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => setBibliographyDraft(createBibliographyDraft(item.id, item.title, item.metadata))}>書誌情報を編集</DropdownMenuItem>
    )}
    {!item.ownerId && item.kind !== 'attachment' && <>
      <DropdownMenuSeparator />
      <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => startCreate(item.id)}>付属ノートを作成</DropdownMenuItem>
      <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => startAttach(item.id)}>ファイルを添付</DropdownMenuItem>
      <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => openLinkDraft([item.id])}>関連を追加</DropdownMenuItem>
      <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => setFolderDraft({ mode: 'move-items', ids: [item.id], title: '', parentId: item.folderId })}>フォルダーへ移動</DropdownMenuItem>
    </>}
    {item.ownerId !== null && !ofPaper && (item.kind === 'markdown' || item.kind === 'notebook') && (
      <DropdownMenuItem disabled={!canEdit || formOpen} onClick={() => { revealFolder(itemById.get(item.ownerId!)?.folderId ?? null); void library.detachNotes([item.id]); }}>独立したノートにする</DropdownMenuItem>
    )}
    {!ofPaper && startMove && <DropdownMenuItem disabled={!canEdit || formOpen} onClick={startMove}>並べ替え（位置を変える）</DropdownMenuItem>}
    {!ofPaper && <DropdownMenuSeparator />}
    {summary && <DropdownMenuItem variant="destructive" disabled={!canEdit || formOpen} onClick={() => setRelationDraft({ mode: 'delete', ids: [summary.id], childNotes: 'detach' })}>要約を削除</DropdownMenuItem>}
    <DropdownMenuItem variant="destructive" disabled={!canEdit || formOpen} onClick={() => setRelationDraft({ mode: 'delete', ids: [item.id], childNotes: 'detach' })}>削除</DropdownMenuItem>
    </>;
  };
  // Once the new item has been opened, leaving it again does not bring the announcement back.
  const [openedCreatedId, setOpenedCreatedId] = useState<string | null>(null);
  if (state.createdId && state.createdId === selected.documentId && openedCreatedId !== state.createdId) setOpenedCreatedId(state.createdId);
  const createdItem = state.createdId ? itemById.get(state.createdId) : undefined;
  // Where a new summary is read is said beside the button that made it.
  const showCreatedBanner = !!createdItem && !isSummary(createdItem) && state.createdId !== selected.documentId && state.createdId !== openedCreatedId;
  // The announcement fades by itself, so it does not stay in the list for good.
  const bannerId = showCreatedBanner ? state.createdId : null;
  useEffect(() => {
    if (!bannerId) return;
    const timer = window.setTimeout(() => setOpenedCreatedId(bannerId), 6000);
    return () => window.clearTimeout(timer);
  }, [bannerId]);
  return <section ref={attachPortalHost} aria-label="資料一覧" className="flex h-full min-h-0 flex-col" onKeyDown={event => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey
      || (event.target as Element).closest('input:not([type="checkbox"]),textarea,select,[contenteditable="true"]')) return;
    if (event.key.toLowerCase() === 'a' && enabled && !state.busy && !formOpen) {
      event.preventDefault(); event.stopPropagation(); setChecked([...visibleIds]); return;
    }
    if (event.key.toLowerCase() !== 'z' || !canEdit || formOpen || !(event.shiftKey ? state.canRedo : state.canUndo)) return;
    event.preventDefault(); event.stopPropagation();
    void (event.shiftKey ? library.redo() : library.undo());
  }}>
    {/* Outside the sidebar subtree, which is inert while the sidebar is closed. */}
    {portalHost && createPortal(
      <input ref={attachAttachment} type="file" className="hidden" aria-label="取り込む添付ファイル" disabled={!canEdit || formOpen}
        onChange={event => {
          const file = event.currentTarget.files?.[0], ownerId = attachmentOwner.current; event.currentTarget.value = '';
          const token = chooser.current.current() ?? chooser.current.begin()!;
          if (file && ownerId) void importAttachment(file, ownerId).finally(() => finishFile(token));
          else finishFile(token);
        }} />, portalHost)}
    {portalHost && createPortal(
      <input ref={attachPdf} type="file" accept="application/pdf,.pdf" multiple className="hidden" aria-label="取り込むPDF" disabled={!canEdit || formOpen}
        onChange={event => { const files = [...event.currentTarget.files ?? []]; event.currentTarget.value = '';
          const token = chooser.current.current() ?? chooser.current.begin()!;
          if (files.length > 1) void importMany(files).finally(() => finishFile(token));
          else if (files.length) void importPdf(files[0]).finally(() => finishFile(token)); else finishFile(token); }} />, portalHost)}
    {portalHost && fileDragging && canEdit && !formOpen && createPortal(<LibraryDropOverlay folderName={selectedFolder?.title ?? '未分類'} />, portalHost)}
    {portalHost && deleteNotice && createPortal(<LibraryDeleteNotice id={String(deleteNotice.seq)} message={deleteNotice.message}
      onUndo={deleteNotice.deletionId && state.deletions.some(record => record.id === deleteNotice.deletionId) ? () => { void undoDelete(deleteNotice).then(ok => { if (ok) setDeleteNotice(null); }); } : undefined}
      onClose={() => setDeleteNotice(null)} />, portalHost)}

    <div role="search" aria-label="資料検索" className="shrink-0 space-y-2 px-2.5 pt-1.5 pb-2">
      <div className="flex items-center gap-1">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" id="library-search-input" aria-label="資料の検索語" aria-keyshortcuts="/" placeholder={finePointer ? '資料を検索（/）' : '資料を検索'} maxLength={1000} value={composing ?? display.query.text}
            className="pr-8 pl-8.5 [&::-webkit-search-cancel-button]:appearance-none"
            onCompositionStart={event => setComposing(event.currentTarget.value)}
            onCompositionEnd={event => { setComposing(null); setSearchText(event.currentTarget.value); }}
            onChange={event => { if (composing !== null) setComposing(event.target.value); else setSearchText(event.target.value); }} />
          {display.query.text && (
            <button type="button" aria-label="検索語をクリア"
              className="absolute top-1/2 right-1 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground touch:size-9"
              onClick={() => { setSearchText(''); }}>
              <X className="size-3.5" />
            </button>
          )}
        </div>
        <Button type="button" variant={filtersOpen || hasActiveFilters ? 'secondary' : 'ghost'} size="icon" className="text-muted-foreground"
          aria-label="検索・並び替え条件" title="検索・並び替え条件" aria-expanded={filtersOpen}
          onKeyDown={event => { if (event.key === 'Escape' && filtersOpen) { event.stopPropagation(); setFiltersOpen(false); } }}
          onClick={() => setFiltersOpen(value => !value)}>
          <SlidersHorizontal />
        </Button>
      </div>
      {filtersOpen && <div className="grid grid-cols-2 gap-2.5 rounded-lg border bg-background p-3 text-xs"
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setFiltersOpen(false); } }}>
        <label className="col-span-2 space-y-1">
          <span className="text-muted-foreground">検索範囲</span>
          <NativeSelect aria-label="資料の検索範囲" className="h-8 text-xs" value={display.query.scope}
            onChange={event => { widened.current = false; void library.query.setQuery({ scope: event.target.value as LibraryQuery['scope'] }); }}>
            <option value="metadata">名前・タグ・書誌情報</option><option value="content">保存済み本文</option><option value="all">すべて（名前・タグ・本文）</option>
          </NativeSelect>
        </label>
        <label className="space-y-1">
          <span className="text-muted-foreground">タグ</span>
          <NativeSelect aria-label="資料のタグ条件" className="h-8 text-xs" value={display.query.tag}
            onChange={event => { void library.query.setQuery({ tag: event.target.value }); }}>
            <option value="">すべてのタグ</option>
            {allTags.map(tag => <option key={tag} value={tag}>{tag}</option>)}
          </NativeSelect>
        </label>
        <label className="space-y-1">
          <span className="text-muted-foreground">読書状態</span>
          <NativeSelect aria-label="資料の読書状態" className="h-8 text-xs" value={display.query.read}
            onChange={event => { void library.query.setQuery({ read: event.target.value as LibraryQuery['read'] }); }}>
            <option value="all">すべて</option><option value="read">既読</option><option value="unread">未読</option>
          </NativeSelect>
        </label>
        <label className="space-y-1">
          <span className="text-muted-foreground">並び順</span>
          <NativeSelect aria-label="資料の並び順" className="h-8 text-xs" value={display.query.sort}
            onChange={event => { void library.query.setQuery({ sort: event.target.value as LibraryQuery['sort'] }); }}>
            <option value="position">手動の並び順</option><option value="title">名前</option><option value="year">出版年</option><option value="author">筆頭著者</option><option value="matches">検索語の一致が多い順</option>
          </NativeSelect>
        </label>
        <div className="flex flex-wrap items-end justify-between gap-x-2 gap-y-1 pb-1">
          <label className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <input type="checkbox" aria-label="資料を降順に表示" checked={display.query.descending && display.query.sort !== 'matches'} disabled={display.query.sort === 'matches'}
              onChange={event => { void library.query.setQuery({ descending: event.target.checked }); }} />降順
          </label>
          <Button type="button" variant="ghost" size="xs" className="whitespace-nowrap" onClick={() => { void library.query.clear(); }}>表示条件を解除</Button>
        </div>
      </div>}
      <div className="flex items-center gap-1.5">
        <Button type="button" size="sm" className="flex-1" aria-label="PDF取込" title="PDFを取り込む（この画面へのドロップでも取り込めます）"
          disabled={!canEdit || formOpen} onClick={() => chooseFile(pdfInput.current)}>
          <FilePlus2 />PDF取込
        </Button>
        <Button type="button" variant="outline" size="sm" className="flex-1" aria-label="ノート作成" title="ノートを作成" disabled={!canEdit || formOpen}
          onClick={() => startCreate(null)}>
          <NotebookPen />ノート
        </Button>
        <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="フォルダーを作成" title="フォルダーを作成"
          disabled={!canEdit || formOpen} onClick={() => setFolderDraft({ mode: 'create', title: '', parentId: selectedFolder?.id ?? null })}>
          <FolderPlus />
        </Button>
      </div>
    </div>

    <div className="flex shrink-0 flex-wrap items-center gap-1 border-b px-2.5 pb-1.5 text-xs">
      <div className="mr-auto flex min-w-0 items-center gap-1">
        {display.query.read !== 'all' && <button type="button" aria-label={`${display.query.read === 'read' ? '既読' : '未読'}の絞り込みを解除`} title="読書状態の絞り込みを解除"
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-accent pr-1.5 pl-2.5 font-medium touch:h-9" onClick={() => { void library.query.setQuery({ read: 'all' }); }}>
          {display.query.read === 'read' ? '既読' : '未読'}<X className="size-3 shrink-0" />
        </button>}
        {display.query.tag && <button type="button" aria-label={`タグ「${display.query.tag}」の絞り込みを解除`} title="タグの絞り込みを解除"
          className="inline-flex h-7 min-w-0 items-center gap-1 rounded-full bg-accent pr-1.5 pl-2.5 font-medium touch:h-9" onClick={() => { void library.query.setQuery({ tag: '' }); }}>
          <span className="truncate">{display.query.tag}</span><X className="size-3 shrink-0" />
        </button>}
      </div>
      <div className="-mr-1 flex shrink-0 items-center text-muted-foreground">
        {(state.canUndo || state.canRedo) && <>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="資料の変更を元に戻す" title="資料の変更を元に戻す（Ctrl+Z）"
            disabled={!canEdit || formOpen || !state.canUndo} onClick={() => { void library.undo(); }}>
            <Undo2 />
          </Button>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="資料の変更をやり直す" title="資料の変更をやり直す（Ctrl+Shift+Z）"
            disabled={!canEdit || formOpen || !state.canRedo} onClick={() => { void library.redo(); }}>
            <Redo2 />
          </Button>
        </>}
        <Button type="button" variant="ghost" size="icon-xs" aria-label={localOnly ? '一覧を更新' : '同期'} title={localOnly ? '一覧を更新' : '同期して一覧を更新'}
          disabled={!enabled || state.busy} onClick={syncNow}>
          <RefreshCw className={state.busy || replication.running ? 'animate-spin' : undefined} />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger aria-label="一覧の操作" title="一覧の操作"
            className="inline-flex size-7 items-center justify-center rounded-md hover:bg-foreground/7 hover:text-foreground touch:size-9">
            <MoreHorizontal className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-max min-w-44">
            <DropdownMenuItem disabled={!treeItemId || !itemById.has(treeItemId)} onClick={() => {
              if (!treeItemId) return;
              void library.query.reveal(treeItemId); revealItems([treeItemId]);
              setFocusedKey(canonicalItemKey(treeItemId)); setFocusRequest(value => value + 1);
            }}>開いている資料を一覧で探す</DropdownMenuItem>
            <DropdownMenuItem disabled={!enabled || state.busy || formOpen || !visibleIds.size} onClick={() => setChecked([...visibleIds])}>すべて選択</DropdownMenuItem>
            <DropdownMenuItem disabled={formOpen} onClick={() => { setSelectedFolderId(null); setSelectedOwnerId(null); }}>フォルダーの選択を解除</DropdownMenuItem>
            {checkedIds.length > 0 && <DropdownMenuItem disabled={formOpen} onClick={() => setChecked([])}>選択を解除</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>

    {selectedFolder && (
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-0.5 text-xs text-muted-foreground">
        <span className="truncate" title={`新しい資料は「${selectedFolder.title}」に入ります`}>追加先: <span className="text-foreground">{selectedFolder.title}</span></span>
        <Button type="button" variant="ghost" size="xs" className="-mr-1.5 text-muted-foreground" onClick={() => { setSelectedFolderId(null); setSelectedOwnerId(null); }}>選択を解除</Button>
      </div>
    )}

    {checkedIds.length > 0 && (
      <div className="shrink-0 space-y-2 border-b bg-accent/60 px-3 py-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium">{checkedIds.length}件を選択</span>
          <div className="flex items-center gap-1">
            <Button type="button" variant="ghost" size="xs" disabled={!enabled || state.busy || formOpen || !visibleIds.size} onClick={() => setChecked([...visibleIds])}>すべて選択</Button>
            <Button type="button" variant="ghost" size="xs" disabled={formOpen} onClick={() => setChecked([])}>選択を解除</Button>
          </div>
        </div>
        <div className="flex flex-wrap gap-1">
          {awaiting && <Button type="button" variant="outline" size="xs" onClick={() => { void receiveFirst(checkedIds); }}>先に受け取る</Button>}
          <Button type="button" variant="outline" size="xs" disabled={!canEdit || formOpen || !checkedPapers.length} onClick={() => { void library.setRead(checkedPapers, true); }}>既読にする</Button>
          <Button type="button" variant="outline" size="xs" disabled={!canEdit || formOpen || !checkedPapers.length} onClick={() => { void library.setRead(checkedPapers, false); }}>未読にする</Button>
          <Button type="button" variant="outline" size="xs" disabled={!canEdit || formOpen} onClick={() => editTags('add', checkedIds)}>タグを追加</Button>
          <Button type="button" variant="outline" size="xs" disabled={!canEdit || formOpen} onClick={() => editTags('remove', checkedIds)}>タグを削除</Button>
          <Button type="button" variant="outline" size="xs" disabled={!canEdit || formOpen || checkedIds.some(id => !!itemById.get(id)?.ownerId)}
            onClick={() => setFolderDraft({ mode: 'move-items', ids: [...checkedIds], title: '', parentId: selectedFolder?.id ?? null })}>選択した資料を移動</Button>
          <Button type="button" variant="outline" size="xs" disabled={!canEdit || formOpen || !canBulkLink} onClick={() => openLinkDraft(checkedIds)}>関連を追加</Button>
          <Button type="button" variant="destructive" size="xs" disabled={!canEdit || formOpen}
            onClick={() => setRelationDraft({ mode: 'delete', ids: [...checkedIds], childNotes: 'detach' })}>選択した資料を削除</Button>
        </div>
      </div>
    )}

    {/* A running sync is shown by the spinning refresh button only: it repeats every few seconds, and a line here would move the list each time. */}
    {((!state.ready && !state.error) || state.busy || !!importProgress || showSuspended || (!!replication.error && !replication.suspended)
      || state.error || display.preferenceError || display.loading || display.flat || display.query.scope !== 'metadata' && display.query.text
      || display.missingIds.length > 0 || display.partialIds.length > 0 || display.unsupportedIds.length > 0 || display.error || state.pendingId
      || (state.attachment && !state.pendingId) || showCreatedBanner || state.heads.length > 1 || library.canDiscardRejectedResolution()) && (
      <div className="shrink-0 space-y-1.5 border-b px-3 py-1.5 text-xs">
        {(!state.ready && !state.error || state.busy || importProgress) && <p role="status" className="truncate text-muted-foreground" title={importProgress || undefined}>{importProgress || '資料を確認しています…'}</p>}
        {showSuspended && <p role="status" className="text-muted-foreground">同期停止中（未送信の変更は保持されます）</p>}
        {replication.error && !replication.suspended && <p role="alert" className="text-destructive">同期を確認できませんでした。一覧を更新して再試行できます。</p>}
        {state.error && <p role="alert" className="text-destructive">{state.pendingId
          ? state.pendingKind === 'create' ? '作成の完了を確認できません。同じ操作を再試行できます。' : '変更の完了を確認できません。同じ操作を再試行できます。'
          : state.error === 'library-head-selection-required' ? '一覧に複数の版があります。表示する版を選んでください。'
            : state.error.includes('library-title-changed') || state.error.includes('library-folder-title-changed') ? '名前が別の操作で変更されています。入力は保持しています。現在の名前を確認してください。'
              : state.error.includes('library-tags-changed') ? 'タグが別の操作で変更されています。入力は保持しています。現在のタグを確認してください。'
                : state.error.includes('library-metadata-changed') ? '書誌情報が別の操作で変更されています。入力は保持しています。現在の内容を確認してください。'
                  : state.error.includes('library-delete-target-busy') ? '未保存または送信待ちの編集があるため削除できません。編集を完了してから再試行してください。'
            : '資料一覧を確認できません。入力や保存済みの内容は保持しています。'}</p>}
        {(state.heads.length > 1 || library.canDiscardRejectedResolution()) && <LibraryConflictPanel port={{
          heads: state.heads, busy: !enabled || state.busy || formOpen,
          canDiscardRejected: library.canDiscardRejectedResolution(),
          compare: () => enabled && !formOpen && library.canLeave() ? library.conflictVersions() : [],
          checkout: version => enabled && !formOpen && library.canLeave() ? library.refresh(version) : Promise.resolve(false),
          adopt: (version, heads) => enabled && !formOpen && library.canLeave() ? library.resolveConflict(version, heads) : Promise.resolve(false),
          discardRejected: () => enabled && !formOpen ? library.discardRejectedResolution() : Promise.resolve(false),
        }} />}
        {state.heads.length > 1 && <label className="block space-y-1">
          <span className="text-muted-foreground">一覧の版</span>
          <NativeSelect aria-label="一覧の版" className="h-7 text-xs" value={state.selectedVersion ?? ''} disabled={state.busy || !enabled}
            onChange={event => { if (event.target.value) { setChecked([]); setSelectedFolderId(null); setSelectedOwnerId(null); setFocusedKey(null); setOpenKeys(new Set()); setRenaming(null); setTagDraft(null); setFolderDraft(null); setRelationDraft(null); setBibliographyDraft(null); void library.refresh(event.target.value); } }}>
            <option value="" disabled>表示する版を選択</option>
            {state.heads.map((head, index) => <option key={head} value={head}>版 {index + 1}</option>)}
          </NativeSelect>
        </label>}
        {display.preferenceError && <p role="alert" className="text-destructive">検索条件を保存または復元できません。条件を確認してください。 <Button type="button" variant="link" size="xs" onClick={() => { void library.query.retryPreference(); }}>検索条件を再試行</Button></p>}
        {display.loading && <p role="status" className="flex flex-wrap items-center gap-x-2 text-muted-foreground tabular-nums">
          <span className="font-medium text-foreground">{display.ids.length}件一致</span>
          <span>本文を検索中…{display.progress && ' ' + display.progress.done + ' / ' + display.progress.total + '件'}</span>
        </p>}
        {display.flat && !display.loading && <p role="status" className="text-muted-foreground">{display.ids.length}件の資料が一致
          {/* Most useful for the text of the papers, where nearly every one has the word somewhere. */}
          {display.query.text.trim() && display.query.scope !== 'metadata' && display.ids.length > 1 && <> <Button type="button" variant="link" size="xs" className="h-auto px-0"
            onClick={() => { void library.query.setQuery(display.query.sort === 'matches' ? { sort: 'position', descending: false } : { sort: 'matches' }); }}>
            {display.query.sort === 'matches' ? '手動の並び順に戻す' : '一致の多い順に並べる'}</Button></>}
        </p>}
        {display.query.scope === 'metadata' && display.query.text && !display.loading && <p className="text-muted-foreground">
          名前・タグ・書誌情報を検索しています。<Button type="button" variant="link" size="xs" className="h-auto px-0"
            onClick={() => { widened.current = true; void library.query.setQuery({ scope: 'all' }); }}>本文も検索</Button>
        </p>}
        {display.query.scope !== 'metadata' && display.query.text && <p className="text-muted-foreground">保存済みの本文と注釈を検索します（画像内の文字は対象外）。</p>}
        {(display.missingIds.length > 0 || display.partialIds.length > 0 || display.unsupportedIds.length > 0) && <p role="status" className="text-muted-foreground">
          本文を読み込めていない資料 {display.missingIds.length}件、一部だけ読み込めた資料 {display.partialIds.length}件、検索できない添付 {display.unsupportedIds.length}件があります。読み込めた範囲の結果です。
        </p>}
        {display.error && <p role="alert" className="text-destructive">本文を取得できませんでした。一覧を更新して再試行できます。</p>}
        {showCreatedBanner && <p role="status" className="flex items-center justify-between gap-2 text-muted-foreground">
          <span>資料を作成しました。</span>
          <Button type="button" variant="link" size="xs" disabled={!enabled || opening || formOpen}
            onClick={() => { if (state.createdId) void open(state.createdId); }}>作成した資料を開く</Button>
        </p>}
        {state.pendingId && <div className="flex flex-wrap gap-1.5">
          <Button type="button" variant="outline" size="xs" disabled={!enabled || state.busy} onClick={() => { void retry(); }}>{state.pendingKind === 'create' ? '作成を再試行' : '変更を再試行'}</Button>
          {state.pendingKind === 'create' && <Button type="button" variant="ghost" size="xs" disabled={!enabled || state.busy} onClick={() => { void cancelCreate(); }}>作成を取り消す</Button>}
        </div>}
        {state.attachment && !state.pendingId && <div role="status" className="space-y-1">
          <p>{state.attachment.pdf ? 'PDF' : '添付'}「{state.attachment.filename}」{state.attachment.phase === 'reading' ? 'を読み込んでいます…'
            : state.attachment.phase === 'failed' ? 'を保存できませんでした。元の入力は保持しています。' : 'を保存しています…'}</p>
          <div className="flex gap-1.5">
            {state.attachment.phase === 'failed' && <Button type="button" variant="outline" size="xs" disabled={!enabled || state.busy} onClick={() => {
              void library.retryAttachment().then(saved => { const id = library.getSnapshot().createdId; if (saved && id) void open(id); });
            }}>{state.attachment.pdf ? 'PDFの取込みを再試行' : '添付を再試行'}</Button>}
            <Button type="button" variant="ghost" size="xs" disabled={!enabled} onClick={() => { void library.cancelAttachment(); }}>{state.attachment.pdf ? 'PDFの取込みを取り消す' : '添付を取り消す'}</Button>
          </div>
        </div>}
      </div>
    )}

    {state.ready && state.selectedVersion && !state.items.length && receiving && (
      <p role="status" className="flex shrink-0 items-center justify-center gap-2 px-3 py-5 text-center text-xs text-muted-foreground">
        {receiving !== RECEIVE_INTERRUPTED && <Loader2 className="size-3.5 shrink-0 animate-spin" />}{receiving}
      </p>
    )}
    {state.ready && state.selectedVersion && !state.items.length && !receiving && (
      <div className="shrink-0 space-y-3 px-4 py-6 text-center text-xs">
        <p className="text-muted-foreground">資料はまだありません。</p>
        <div className="flex flex-col gap-1.5">
          <Button type="button" size="sm" disabled={!canEdit || formOpen} onClick={() => chooseFile(pdfInput.current)}>
            <FilePlus2 />最初のPDFを取り込む
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={!canEdit || formOpen}
            onClick={() => startCreate(null)}>
            <Plus />最初のノートを作成
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">PDF をこの画面にドロップしても取り込めます。</p>
      </div>
    )}
    <LibraryHierarchy rows={rows} focusedKey={focusedKey} focusRequest={focusRequest} selectedFolderId={selectedFolder?.id ?? null}
      focus={setFocusedKey}
      toggle={(key, open) => setOpenKeys(values => { const next = new Set(values); if (open) next.add(key); else next.delete(key); return next; })}
      selectFolder={id => { selection?.select({ folderId: id }); setSelectedFolderId(id); setSelectedOwnerId(null); setFocusedKey(canonicalFolderKey(id)); }}
      openItem={id => { void open(id); }}
      selectItem={id => { if (enabled && !state.busy && !formOpen) setChecked(values => values.includes(id) ? values.filter(value => value !== id) : [...values, id]); }}
      canMoveEntry={(source, target, placement) => {
        if (!canEdit || formOpen || !selectedCatalog) return false;
        try { return reorderLibraryEntry(selectedCatalog, source, target, placement).length > 0; } catch { return false; }
      }}
      moveEntry={(source, target, placement) => {
        if (!canEdit || formOpen) return;
        void library.reorderEntry(source, target, placement).then(ok => {
          if (!ok) return;
          const snapshot = library.getSelectedSnapshot();
          const parent = source.kind === 'folder' ? snapshot?.folders.find(folder => folder.id === source.id)?.parentId
            : snapshot?.items.find(item => item.id === source.id)?.folderId;
          if (parent) setOpenKeys(values => new Set([...values, canonicalFolderKey(parent)]));
          setFocusedKey(source.kind === 'folder' ? canonicalFolderKey(source.id) : canonicalItemKey(source.id));
          setFocusRequest(value => value + 1);
        });
      }}
      canDragItem={id => { const item = itemById.get(id); return canEdit && !formOpen && !!item && !item.ownerId && item.kind !== 'attachment'; }}
      dragIdsForItem={id => checkedIds.includes(id) ? [...checkedIds] : [id]}
      canDropOnItem={(draggedIds, targetId) => canEdit && !formOpen && !!canDropLibraryLinks(draggedIds, targetId, { items: state.items, deletions: state.deletions })}
      dropOnItem={(draggedIds, targetId) => {
        const links = canDropLibraryLinks(draggedIds, targetId, { items: state.items, deletions: state.deletions });
        if (links) { revealItems([...draggedIds, targetId]); void library.addLinks(links); }
      }}
      renderFolder={(row, actions) => (
        <LibraryFolderRowView level={row.depth + 1} selected={row.id === selectedFolder?.id} expanded={row.expanded}
          count={folderCounts.get(row.id) ?? 0}
          onToggle={actions.toggle}
          onContextMenu={event => openContextMenu(event, 'folder', row.id, actions.startMove)}
          onClick={() => { selection?.select({ folderId: row.id }); setSelectedFolderId(row.id); setSelectedOwnerId(null); setFocusedKey(canonicalFolderKey(row.id)); }}
          name={<button type="button" className="w-full truncate py-1 text-left font-medium" aria-label={`「${row.label}」を選択`} title={row.label}
            onClick={event => { event.stopPropagation(); selection?.select({ folderId: row.id }); setSelectedFolderId(row.id); setSelectedOwnerId(null); setFocusedKey(canonicalFolderKey(row.id)); }}>
            {row.label}
          </button>}
          trailing={
            <DropdownMenu>
              <DropdownMenuTrigger aria-label={`フォルダー「${row.label}」の操作`}
                onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
                className="ml-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-70 hover:bg-foreground/8 hover:text-foreground hover:opacity-100 touch:size-9 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/row:opacity-100 [@media(hover:hover)]:group-focus-within/row:opacity-100 data-popup-open:opacity-100">
                <MoreHorizontal className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-max min-w-44" onClick={event => event.stopPropagation()}>
                {renderFolderMenu(row.id, actions.startMove)}
              </DropdownMenuContent>
            </DropdownMenu>
          } />
      )}
      renderLink={row => {
        if (!row.link) return null;
        const ownerId = row.link.pdfId === row.id ? row.link.noteId : row.link.pdfId;
        const owner = itemById.get(ownerId), target = itemById.get(row.id);
        return <LibraryChildRowView level={row.depth + 1} kind="link"
          onClick={() => { if (enabled && !opening && (!selected.busy || navigation.isRestoring()) && !formOpen) void open(row.id); }}
          label={<button type="button" className="w-full truncate text-left"
            disabled={!enabled || opening || selected.busy && !navigation.isRestoring() || formOpen}
            onClick={event => { event.stopPropagation(); void open(row.id); }}>{row.label}</button>}
          trailing={owner && target ? (
            <button type="button" disabled={!canEdit || formOpen}
              aria-label={`「${owner.title}」と「${target.title}」の関連を解除`}
              title="関連を解除"
              className="ml-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-70 hover:bg-foreground/8 hover:text-foreground hover:opacity-100 touch:size-9 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/row:opacity-100 [@media(hover:hover)]:group-focus-within/row:opacity-100 data-popup-open:opacity-100"
              onPointerDown={event => event.stopPropagation()}
              onClick={event => { event.stopPropagation(); void library.removeLinks([row.link!]); }}>
              <X className="size-3" />
            </button>
          ) : undefined} />;
      }}
      renderItem={(id, row, actions) => {
        const item = itemById.get(id); if (!item) return null;
        const isChecked = checkedIds.includes(item.id);
        const isCurrent = item.id === currentRowId;
        const pdfSummary = item.kind === 'pdf' ? [
          typeof item.metadata.author === 'string' ? item.metadata.author : '',
          typeof item.metadata.year === 'string' ? item.metadata.year : '',
          typeof item.metadata.venue === 'string' ? item.metadata.venue : '',
        ].filter(Boolean).join(' · ') : '';
        const flatLocation = display.flat ? (item.ownerId ? `元の資料: ${itemById.get(item.ownerId)?.title ?? ''}`
          : item.folderId ? `フォルダー: ${folderById.get(item.folderId)?.title ?? ''}` : '未分類') : '';
        const snippet = display.flat ? display.snippets[item.id] : undefined;
        // While a search lists the matches, the title shows which words matched.
        const titleQuery = display.flat ? display.query.text.trim() : '';
        return <ArrivingPaperRow repository={binding.repository} resourceId={item.resourceId} level={(row?.depth ?? 0) + 1} active={isCurrent} selected={isChecked}
          kind={item.kind} selecting={checkedIds.length > 0} expandable={!!row?.expandable} expanded={!!row?.expanded}
          onToggle={actions?.toggle}
          onContextMenu={event => openContextMenu(event, 'item', item.id, actions?.startMove)}
          onClick={() => { if (enabled && !opening && (!selected.busy || navigation.isRestoring()) && !formOpen) void open(item.id); }}
          checkbox={
            <input type="checkbox" aria-label={`「${item.title}」を選択`} checked={isChecked} disabled={!enabled || state.busy || formOpen}
              className="size-4 shrink-0 accent-primary"
              onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
              onChange={event => { const nextSelected = event.currentTarget.checked;
                setChecked(values => nextSelected ? values.includes(item.id) ? values : [...values, item.id] : values.filter(value => value !== item.id)); }} />
          }
          label={
            <button type="button" className="w-full text-left font-medium text-foreground/85"
              title={item.title}
              disabled={!enabled || opening || selected.busy && !navigation.isRestoring() || formOpen}
              aria-current={isCurrent ? 'page' : undefined}
              onClick={event => { event.stopPropagation(); void open(item.id); }}>
              {/* A note is often named after its paper, so what tells it apart comes at the end of its title. */}
              <span className={`[overflow-wrap:anywhere] ${item.ownerId ? 'line-clamp-3' : 'line-clamp-2'}`}>
                {titleQuery ? titleHighlightParts(item.title, titleQuery).map((part, index) => part.hit
                  ? <mark key={index} className="rounded-sm bg-warning/25 text-foreground">{part.text}</mark> : part.text) : item.title}
              </span>
            </button>
          }
          detail={[pdfSummary, flatLocation].filter(Boolean).join(' · ') || undefined}
          snippet={snippet && <button type="button" data-library-snippet="" disabled={!enabled || opening || selected.busy && !navigation.isRestoring() || formOpen}
            aria-label={snippet.place ? `「${item.title}」の${snippetPlaceLabel(snippet)}の一致箇所を開く` : `「${item.title}」の一致箇所を開く`}
            className="mt-1 block w-full rounded border-l-2 border-input py-0.5 pl-2 text-left text-xs leading-[1.4] text-muted-foreground hover:border-primary hover:text-foreground disabled:opacity-60"
            onPointerDown={event => event.stopPropagation()}
            onClick={event => { event.stopPropagation(); void open(item.id, snippet.place, snippet.kind === 'body' ? snippet.hit : undefined); }}>
            <span className="line-clamp-3 break-words">
              {snippet.place && <span className="mr-1 font-medium tabular-nums text-foreground/70">{snippetPlaceLabel(snippet)}</span>}
              {/* Before the text, which may be cut off. */}
              {snippet.more > 0 && <span className="mr-1 whitespace-nowrap tabular-nums">ほか{snippet.more}件{snippet.apart && '（語は別々）'}</span>}
              {snippet.before}<mark className="rounded-sm bg-warning/25 px-0.5 text-foreground">{snippet.hit}</mark>{snippet.after}
            </span>
          </button>}
          tags={item.tags.length > 0 && item.tags.map(tag => <TagChip key={tag} name={tag} compact tabIndex={-1} onClick={() => { void library.query.setQuery({ tag }); }} />)}
          trailing={
            <DropdownMenu>
              <DropdownMenuTrigger aria-label={`「${item.title}」の操作`}
                onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
                className="ml-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-70 hover:bg-foreground/8 hover:text-foreground hover:opacity-100 touch:size-9 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/row:opacity-100 [@media(hover:hover)]:group-focus-within/row:opacity-100 data-popup-open:opacity-100">
                <MoreHorizontal className="size-3.5" />
              </DropdownMenuTrigger>
              {/* The menu is portaled, but its clicks still bubble through the row in React and would open the item. */}
              <DropdownMenuContent align="end" className="w-max min-w-44" onClick={event => event.stopPropagation()}>
                {renderItemMenu(item, actions?.startMove)}
              </DropdownMenuContent>
            </DropdownMenu>
          } />;
      }} />


    <FileArrivalsStatus repository={binding.repository} />
    {state.deletedItems.length > 0 && <details className="shrink-0 border-t px-3 py-2 text-xs">
      <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">削除した資料（{state.deletedItems.length}件）</summary>
      <ul className="mt-2 max-h-40 space-y-1.5 overflow-y-auto">
        {state.deletedItems.map(deletedItem => {
          const deletion = state.deletions.find(record => record.itemIds.includes(deletedItem.id));
          const ownerTitle = deletedItem.ownerId ? (itemById.get(deletedItem.ownerId)?.title ?? deletedItemById.get(deletedItem.ownerId)?.title) : undefined;
          const ownerStillDeletedElsewhere = !!deletedItem.ownerId && !itemById.has(deletedItem.ownerId)
            && !(deletion?.itemIds.includes(deletedItem.ownerId));
          return <li key={deletedItem.id} className="space-y-1.5 rounded-md border bg-card p-2">
            <div className="truncate font-medium">{deletedItem.title}</div>
            {ownerTitle && <div className="text-muted-foreground">元の資料: {ownerTitle}</div>}
            <div className="flex flex-wrap gap-1">
              <Button type="button" variant="outline" size="xs" disabled={!enabled || opening || selected.busy || formOpen}
                aria-label={`削除された「${deletedItem.title}」の内容を確認`}
                onClick={() => { void openDeleted(deletedItem.id); }}>内容を確認</Button>
              {deletion && deletedItem.kind !== 'attachment' && <Button type="button" variant="outline" size="xs"
                disabled={!enabled || opening || selected.busy || formOpen}
                aria-label={`削除された「${deletedItem.title}」を削除時点と比較`}
                onClick={() => setComparison({ deletionId: deletion.id, itemId: deletedItem.id })}>削除時点と比較</Button>}
              {deletion && <Button type="button" variant="secondary" size="xs" disabled={!canEdit || formOpen || ownerStillDeletedElsewhere}
                aria-label={`「${deletedItem.title}」を復元`}
                onClick={() => {
                  revealFolder(deletedItem.folderId);
                  if (deletedItem.ownerId && !isSummary(deletedItem)) revealItems([deletedItem.ownerId]);
                  void restoreDeleted(deletion.id);
                }}>復元</Button>}
            </div>
          </li>;
        })}
      </ul>
    </details>}

    {/* The right-click menu: one controlled menu anchored at the pointer. The "…" buttons keep their own triggers. */}
    <DropdownMenu open={contextOpen} onOpenChange={setContextOpen}>
      <DropdownMenuContent anchor={contextAnchor} side="bottom" align="start" sideOffset={2} className="w-max min-w-44"
        onClick={event => event.stopPropagation()}>
        {contextMenu?.kind === 'folder' && folderById.has(contextMenu.id) ? renderFolderMenu(contextMenu.id, contextMenu.startMove)
          : contextMenu?.kind === 'item' && itemById.has(contextMenu.id) ? renderItemMenu(itemById.get(contextMenu.id)!, contextMenu.startMove) : null}
      </DropdownMenuContent>
    </DropdownMenu>

    <Dialog open={!!createDraft} onOpenChange={open => { if (!open && !state.busy) closeCreate(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>新しいノートを作成</DialogTitle></DialogHeader>
        {createDraft && <form className="space-y-4 text-sm" onSubmit={event => { event.preventDefault(); void create(); }}>
          <p className="text-xs text-muted-foreground">作成先: <span className="font-medium text-foreground">{selectedOwner ? `${selectedOwner.title}（付属）` : selectedFolder?.title ?? '未分類'}</span></p>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">ノートの名前</span>
            <Input aria-label="ノートの名前" autoFocus onFocus={event => event.currentTarget.select()} value={createDraft.title} disabled={state.busy || !!state.pendingId || !!state.attachment}
              onChange={event => {
                const nextTitle = event.target.value;
                scopeFormHeld.current = formOpen || opening || !!nextTitle.trim();
                setCreateDraft(current => current ? { ...current, title: nextTitle } : null);
              }} />
          </label>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">ノートの種類</span>
            <NativeSelect aria-label="ノートの種類" value={createDraft.kind} disabled={state.busy || !!state.pendingId}
              onChange={event => { const nextKind = event.target.value as LibraryCreateInput['kind']; setCreateDraft(current => current ? { ...current, kind: nextKind } : null); }}>
              <option value="markdown">Markdownノート</option><option value="notebook">手書きノート</option>
            </NativeSelect>
          </label>
          {/* The sidebar's copy of this is behind the dialog and cannot be reached while it is open. */}
          {state.pendingKind === 'create' && state.error && <div className="space-y-2">
            <p role="alert" className="text-xs text-destructive">作成の完了を確認できません。同じ操作を再試行できます。</p>
            <div className="flex flex-wrap gap-1.5">
              <Button type="button" variant="outline" size="xs" disabled={!enabled || state.busy} onClick={() => { void retry(); }}>作成を再試行</Button>
              <Button type="button" variant="ghost" size="xs" disabled={!enabled || state.busy} onClick={() => { void cancelCreate(); }}>作成を取り消す</Button>
            </div>
          </div>}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" disabled={state.busy} onClick={closeCreate}>キャンセル</Button>
            <Button type="submit" disabled={!canEdit || formOpen || !createDraft.title.trim()}>ノートを作成</Button>
          </div>
        </form>}
      </DialogContent>
    </Dialog>

    <Dialog open={!!renaming} onOpenChange={open => { if (!open && !state.busy && !state.pendingId) setRenaming(null); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>資料の名前を変更</DialogTitle></DialogHeader>
        {renaming && <form className="space-y-4 text-sm" onSubmit={event => {
          event.preventDefault();
          void library.rename(renaming.itemId, renaming.title, renaming.expectedTitle).then(saved => { if (saved) setRenaming(null); });
        }}>
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-muted-foreground">資料の新しい名前</span>
            <Input aria-label="資料の新しい名前" autoFocus onFocus={event => selectRenameTarget(event.currentTarget)} value={renaming.title}
              disabled={state.busy || !!state.pendingId} onChange={event => setRenaming({ ...renaming, title: event.target.value })} />
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" disabled={state.busy || !!state.pendingId} onClick={() => setRenaming(null)}>キャンセル</Button>
            <Button type="submit" disabled={!canEdit || !renaming.title.trim()}>名前を保存</Button>
          </div>
        </form>}
      </DialogContent>
    </Dialog>

    <Dialog open={!!tagDraft} onOpenChange={open => { if (!open && !state.busy && !state.pendingId) setTagDraft(null); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>タグを編集</DialogTitle></DialogHeader>
        {tagDraft && <LibraryTagEditor draft={tagDraft} busy={state.busy || !!state.pendingId} canApply={canEdit}
          targetsAvailable={tagDraft.ids.every(id => catalogIds.has(id))} cancel={() => setTagDraft(null)}
          change={update => setTagDraft(current => current ? update(current) : null)}
          apply={async input => { const saved = await library.updateTags(tagDraft.ids, input); if (saved) setTagDraft(null); return saved; }} />}
      </DialogContent>
    </Dialog>

    <Dialog open={!!folderDraft} onOpenChange={open => { if (!open && !state.busy && !state.pendingId) setFolderDraft(null); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>{{ create: 'フォルダーを作成', rename: 'フォルダー名を変更', 'move-items': '資料を移動', 'move-folder': 'フォルダーを移動', remove: 'フォルダーを削除' }[folderDraft?.mode ?? 'create']}</DialogTitle></DialogHeader>
        {folderDraft && <LibraryFolderEditor draft={folderDraft} folders={state.folders} targetsAvailable={folderTargetsAvailable} busy={state.busy || !!state.pendingId} canApply={canEdit}
          change={update => setFolderDraft(current => current ? update(current) : null)} save={() => { void saveFolder(); }} cancel={() => setFolderDraft(null)} />}
      </DialogContent>
    </Dialog>

    <Dialog open={!!relationDraft} onOpenChange={open => { if (!open && !state.busy && !state.pendingId) setRelationDraft(null); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>{relationDraft?.mode === 'link' ? '関連を追加' : '資料を削除'}</DialogTitle></DialogHeader>
        {relationDraft && <LibraryRelationEditor draft={relationDraft} items={state.items} busy={state.busy || !!state.pendingId} canApply={canEdit}
          change={update => setRelationDraft(current => current ? update(current) : null)} save={() => { void saveRelation(); }} cancel={() => setRelationDraft(null)} />}
      </DialogContent>
    </Dialog>

    <Dialog open={!!bibliographyDraft} onOpenChange={open => { if (!open && !state.busy && !state.pendingId) setBibliographyDraft(null); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>書誌情報の編集</DialogTitle></DialogHeader>
        {bibliographyDraft && <LibraryBibliographyEditor draft={bibliographyDraft}
          targetAvailable={itemById.get(bibliographyDraft.itemId)?.kind === 'pdf'}
          busy={state.busy || !!state.pendingId} canApply={canEdit}
          change={update => setBibliographyDraft(current => current ? update(current) : null)}
          save={() => {
            void library.updateBibliography(bibliographyDraft.itemId, bibliographyDraft.values, bibliographyDraft.expectedMetadata)
              .then(saved => { if (saved) setBibliographyDraft(null); });
          }}
          cancel={() => setBibliographyDraft(null)} />}
      </DialogContent>
    </Dialog>

    <DeletedContentComparisonConnection binding={binding} request={comparison} canRestore={canEdit && !formOpen} restoreDeleted={restoreDeleted}
      close={() => setComparison(null)} />
  </section>;
}

