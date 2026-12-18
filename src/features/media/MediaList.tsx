import { useMediaBatch, TriCheckbox, BatchActions, BatchConfirmation, batchFolders } from './MediaBatch';
import type { RecycleController } from './recycle';
import type { AuthorSnapshot } from '../../bridge/collaboration';
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowDownAZ, ArrowUpAZ, FileAudio2, ListMusic, Plus, Search, MoreHorizontal, ListChecks, SlidersHorizontal } from 'lucide-react';
import type { Annotation, Category, MediaDescriptor } from '../../bridge/types';
import type { MediaStatus } from '../../bridge/media';
import type { OrganizationOperation } from '../../bridge/organization';
import { Menu } from '../../components/menu/Menu';
import { isNativeModal } from '../../components/modal';
import type { MenuItem } from '../../components/menu/menuModel';
import { folderRemoval, organizationIndex, type OrganizationController, type OrganizationDraft } from './organization';
import { FolderEdit } from './FolderEdit';
import { FolderScope, rememberFolder } from './FolderPicker';
import { WavExportDialog, type WavExportDraft } from './WavExportDialog';
import { useMediaNavigation } from './useMediaNavigation';
import { useListDisplay } from './listDisplay';
import { PurgeDialog } from './PurgeDialog';
import type { PurgeSelection } from '../../bridge/purge';
import {MediaRow,statusLabel,type MediaRowActions} from './MediaRow';
import { useTreeMove } from './useTreeMove';
import type { FolderHit } from './dropTarget';
import type { ProjectLifecycle } from '../project/lifecycle';
export {statusLabel} from './MediaRow';
const noop = () => () => { }, zero = () => 0;
interface MoveDestination {
    owner: OrganizationController; recycle: RecycleController; lifecycle: ProjectLifecycle | null | undefined;
    target: string | null; count: number; scopeVersion: number;
}
function canFocusDestination(element: HTMLElement) {
    if (!element.isConnected || [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].some(isNativeModal) || document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], .dialog-backdrop')) return false;
    for (let node: HTMLElement | null = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (node.hidden || node.inert || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true' || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    }
    return true;
}
const listNames = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const sortKeys = { path: '路径', filename: '文件名' } as const;
const sortDirections = { asc: '升序', desc: '降序' } as const;
export function MoveReviewItems({ ids, media }: { ids: string[]; media: Map<string, MediaDescriptor> }) {
    const [open, setOpen] = useState(false), [page, setPage] = useState(0);
    useEffect(() => setPage(0), [ids]);
    const pages = Math.ceil(ids.length / 50), offset = page * 50;
    return <details onToggle={event => setOpen(event.currentTarget.open)}><summary>查看要移动的音频</summary>{open && <><ul>{ids.slice(offset, offset + 50).map(id => <li key={id}>{media.get(id)?.displayName ?? id}</li>)}</ul>{pages > 1 && <div><button aria-label="上一页音频" disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</button><span>{page + 1} / {pages}</span><button aria-label="下一页音频" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</button></div>}</>}</details>;
}
function comparePaths(a: string[], b: string[]) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        const order = listNames.compare(a[i], b[i]);
        if (order) return order;
    }
    return a.length - b.length;
}
function MediaListBody({ projectId, runtimeNonce, projectOwner, readOnlyProject = false, actorId = null, recycle, lifecycle, authors = [], onHideBatch, organization: c, externalDropTarget, hiddenMediaIds = [], onHide, onRestore, categories = [], catalogLocked = false, navigationExcludedId = null, navigationScope = null, media, annotations, statuses, selectedId, disabled, navigationDisabled = disabled, onSelect, onImport, onRelink, onExport }: {
    renderAuthority?: object;
    projectId?: string;
    runtimeNonce?: string;
    projectOwner?: object | null;
    readOnlyProject?: boolean;
    actorId?: string | null;
    recycle?: RecycleController | null;
    lifecycle?: ProjectLifecycle | null;
    authors?: AuthorSnapshot[];
    onHideBatch?: (ids:string[],hidden:boolean)=>Promise<void>;
    organization?: OrganizationController | null;
    externalDropTarget?: FolderHit | null;
    hiddenMediaIds?: readonly string[];
    onHide?: (id: string) => void;
    onRestore?: (id: string) => void;
    catalogLocked?: boolean;
    navigationExcludedId?: string | null;
    navigationScope?: object | null;
    categories?: Category[];
    media: MediaDescriptor[];
    annotations: Annotation[];
    statuses: MediaStatus[];
    selectedId: string | null;
    disabled: boolean;
    navigationDisabled?: boolean;
    onSelect: (id: string, intent?: 'random') => boolean | void;
    onExport?: (ids:string[],trigger:HTMLElement)=>void;
    onImport: () => void;
    onRelink: (media: MediaDescriptor) => void;
}) {
    useSyncExternalStore(c?.subscribe ?? noop, c?.getVersion ?? zero);
    useSyncExternalStore(recycle?.subscribe ?? noop, recycle?.getVersion ?? zero);
    useSyncExternalStore(recycle?.purge.subscribe ?? noop, recycle?.purge.getVersion ?? zero);
    const currentRecycle = useRef(recycle);
    currentRecycle.current = recycle;
    const [purgeDialog, setPurgeDialog] = useState<{ owner: RecycleController; trigger: HTMLElement | null; all: boolean } | null>(null);
    const activePurge = purgeDialog?.owner === recycle ? purgeDialog : null;
    const rootMenu = useRef<HTMLButtonElement>(null);
    const listRoot = useRef<HTMLDivElement>(null);
    const searchInput = useRef<HTMLInputElement>(null);
    const flatScopeInput = useRef<HTMLButtonElement>(null);
    const flatMenuFocus = useRef<{ owner: OrganizationController; folderId: string | null } | null>(null);
    const currentOrganization = useRef(c);
    currentOrganization.current = c;
    const currentLifecycle = useRef(lifecycle);
    currentLifecycle.current = lifecycle;
    const latestMedia = useRef({ media, hiddenMediaIds });
    latestMedia.current = { media, hiddenMediaIds };
    const [listView,setListView]=useState('normal'),[filters,setFilters]=useState(false),[classification,setClassification]=useState('all'),[tag,setTag]=useState(''),[wholeProject,setWholeProject]=useState(false);
    const [search, setSearch] = useState('');
    const [display, setDisplay] = useListDisplay(projectId ?? c?.projectId, actorId, c?.selectedFolderId ?? null);
    const folderSort = display.folderSort ?? 'asc';
    const sortBy = display.sortBy ?? 'path';
    const sortLabel = `按${sortKeys[sortBy]}${sortDirections[folderSort]}`;
    const flat = display.mode === 'flat', expanded = new Set(display.expanded);
    const flattenedFolders = new Set(display.flattenedFolders ?? []);
    const setExpanded = (action: (old: Set<string>) => Set<string>) => setDisplay(old => ({ ...old, expanded: [...action(new Set(old.expanded))] }));
    const [copyMessage, setCopyMessage] = useState<{ text: string; failed: boolean } | null>(null);
    useEffect(() => { if (!copyMessage) return; const timer = setTimeout(() => setCopyMessage(null), 4000); return () => clearTimeout(timer); }, [copyMessage]);
    useEffect(() => setCopyMessage(null), [c]);
    const [menuState, setMenu] = useState<{
        owner: OrganizationController | null;
        x: number;
        y: number;
        trigger: HTMLElement;
        sort?: boolean;
        folderId?: string | null;
        media?: MediaDescriptor;
    } | null>(null);
    const menu = menuState?.owner === (c ?? null) ? menuState : null;
    const [edit, setEdit] = useState<{
        owner: OrganizationController;
        draft: OrganizationDraft;
        trigger: HTMLElement | null;
        mixed?: boolean;
    } | null>(null);
    useEffect(() => { setMenu(null); setEdit(null); }, [c]);
    const index = useMemo(() => {
        const tree = organizationIndex(c?.snapshot ?? null, new Set(media.map(m => m.id)));
        const direction = folderSort === 'desc' ? -1 : 1;
        for (const siblings of tree.children.values()) {
            siblings.sort((a, b) => direction * listNames.compare(tree.folders.get(a)!.name, tree.folders.get(b)!.name));
        }
        return tree;
    }, [c?.snapshot, media, folderSort]);
    const originalNames = useMemo(() => new Map(c?.snapshot?.media.map(item => [item.mediaId, item.originalFilename]) ?? []), [c?.snapshot]);
    const { orderedMedia, compareFlattened } = useMemo(() => {
        const direction = folderSort === 'desc' ? -1 : 1;
        const entries = media.map(item => ({
            item,
            name: item.displayName.split(/[\\/]/).at(-1) || item.displayName,
            path: index.paths.get(index.mediaFolder.get(item.id) ?? '')?.split('/') ?? [],
        }));
        const compare = (a: typeof entries[number], b: typeof entries[number], local: boolean) => {
            // Local flattening displays the original filename below its logical project path.
            const aName = local ? originalNames.get(a.item.id) ?? a.name : a.name;
            const bName = local ? originalNames.get(b.item.id) ?? b.name : b.name;
            const order = sortBy === 'filename'
                ? listNames.compare(aName, bName) || comparePaths(a.path, b.path)
                : comparePaths(a.path, b.path) || listNames.compare(aName, bName);
            return direction * order
                || listNames.compare(a.item.displayName, b.item.displayName)
                || a.item.id.localeCompare(b.item.id);
        };
        const byId = new Map(entries.map(entry => [entry.item.id, entry]));
        return {
            orderedMedia: entries.sort((a, b) => compare(a, b, false)).map(({ item }) => item),
            compareFlattened: (a: MediaDescriptor, b: MediaDescriptor) => compare(byId.get(a.id)!, byId.get(b.id)!, true),
        };
    }, [media, index, originalNames, folderSort, sortBy]);
    const displayScope = display.scope && c?.snapshot && !index.folders.has(display.scope) ? null : display.scope;
    useEffect(() => {
        if (displayScope !== display.scope) setDisplay(old => ({ ...old, scope: displayScope }));
    }, [displayScope, display.scope]);
    useEffect(() => {
        if (!c?.snapshot || !display.flattenedFolders?.some(id => !index.folders.has(id))) return;
        setDisplay(old => ({ ...old, flattenedFolders: old.flattenedFolders?.filter(id => index.folders.has(id)) }));
    }, [c?.snapshot, index, display.flattenedFolders]);
    useEffect(() => {
        const pending = flatMenuFocus.current;
        if (!pending) return;
        flatMenuFocus.current = null;
        if (c === pending.owner && display.mode === 'flat' && displayScope === pending.folderId && flatScopeInput.current && canFocusDestination(flatScopeInput.current)) flatScopeInput.current.focus();
    }, [c, display.mode, displayScope]);
    const hidden = useMemo(() => new Set(hiddenMediaIds), [hiddenMediaIds]), query = search.trim().toLocaleLowerCase();
    const trash=new Set(recycle?.snapshot?.trashed.map(m=>m.mediaId)??[]);
    const menuMedia = menu?.media ? media.find(m => m.id === menu.media!.id) : undefined;
    const menuFolder = menu?.folderId ? index.folders.get(menu.folderId) : undefined;
    const menuTargetExists = !!menu && (menu.sort || (menu.media ? !!menuMedia : menu.folderId === null || !!menuFolder));
    useEffect(() => {
        if (menu && (!menuTargetExists || !menu.trigger.isConnected)) {
            setMenu(null);
            (rootMenu.current ?? searchInput.current)?.focus();
        }
    }, [menu, menuTargetExists, c?.snapshot, media, hiddenMediaIds]);

    const statusMap = useMemo(() => new Map(statuses.map(s => [s.mediaId, s.status])), [statuses]);
    const categoryMap = useMemo(() => new Map(categories.map(v => [v.id, v.name])), [categories]);
    const annotationCounts = useMemo(() => { const result = new Map<string, number>(); for (const a of annotations)
        result.set(a.region.mediaId, (result.get(a.region.mediaId) ?? 0) + 1); return result; }, [annotations]);
    const tagged=new Set(annotations.filter(a=>a.categoryIds.includes(tag)).map(a=>a.region.mediaId));
    const selectedFolder = c?.selectedFolderId ?? null;
    const scopeFolder = flat ? displayScope : selectedFolder;
    const inScope = (id: string | null) => { if (!scopeFolder || !flat && wholeProject)
        return true; while (id !== null) {
        if (id === scopeFolder)
            return true;
        id = index.folders.get(id)?.parentId ?? null;
    } return false; };
    const viewCounts = new Map<string | null, number>();
    const matched = new Set<string>(), mediaByFolder = new Map<string | null, MediaDescriptor[]>(), navigationByFolder = new Map<string | null, MediaDescriptor[]>();
    const filteredIds: string[] = [];
    for (const m of orderedMedia) {
        if (listView==='trash' ? !trash.has(m.id) : trash.has(m.id) || (listView==='hidden' ? !hidden.has(m.id) : hidden.has(m.id))) continue;
        let countFolder = c?.snapshot ? index.mediaFolder.get(m.id) ?? null : null;
        viewCounts.set(null, (viewCounts.get(null) ?? 0) + 1);
        while (countFolder) {
            viewCounts.set(countFolder, (viewCounts.get(countFolder) ?? 0) + 1);
            countFolder = index.folders.get(countFolder)?.parentId ?? null;
        }
        if(classification==='annotated' && !(annotationCounts.get(m.id)||m.categoryIds.length||m.channelCategoryIds.some(c=>c.length)))continue;
        if(classification==='unannotated' && (annotationCounts.get(m.id)||m.categoryIds.length||m.channelCategoryIds.some(c=>c.length)))continue;
        if(tag && !m.categoryIds.includes(tag) && !m.channelCategoryIds.some(c=>c.includes(tag)) && !tagged.has(m.id))continue;
        const folder = c?.snapshot ? index.mediaFolder.get(m.id) ?? null : null;
        if (query && !`${m.displayName}/${folder ? index.paths.get(folder) ?? '' : ''}/${originalNames.get(m.id) ?? ''}`.toLocaleLowerCase().includes(query))
            continue;
        // Browsing spans the tree; search and batch actions retain the selected-folder scope.
        const candidates = navigationByFolder.get(folder) ?? [];
        candidates.push(m);
        navigationByFolder.set(folder, candidates);
        if (!inScope(folder))
            continue;
        if (flat) filteredIds.push(m.id);
        const list = mediaByFolder.get(folder) ?? [];
        list.push(m);
        mediaByFolder.set(folder, list);
        let id = folder;
        while (id) {
            matched.add(id);
            id = index.folders.get(id)?.parentId ?? null;
        }
    }
    if (query)
        for (const [id, path] of index.paths)
            if (path.toLocaleLowerCase().includes(query)) {
                let ancestor: string | null = id;
                while (ancestor) {
                    matched.add(ancestor);
                    ancestor = index.folders.get(ancestor)?.parentId ?? null;
                }
            }
    // Gather a flattened branch before sorting so path and filename can each be
    // the primary key across all its descendants.
    const flattenGroups = (grouped: Map<string | null, MediaDescriptor[]>) => {
        const result = new Map<string, MediaDescriptor[]>();
        if (flat || !flattenedFolders.size) return result;
        for (const [folder, items] of grouped) {
            for (let ancestor = folder; ancestor; ancestor = index.folders.get(ancestor)?.parentId ?? null) {
                if (!flattenedFolders.has(ancestor)) continue;
                const collected = result.get(ancestor) ?? [];
                collected.push(...items);
                result.set(ancestor, collected);
            }
        }
        for (const items of result.values()) items.sort(compareFlattened);
        return result;
    };
    const scopedFlatGroups = flattenGroups(mediaByFolder), navigationFlatGroups = flattenGroups(navigationByFolder);
    const treeOrder = (groupedMedia: Map<string | null, MediaDescriptor[]>, flatGroups: Map<string, MediaDescriptor[]>, result: string[]) => {
        const visit = (folder: string | null) => {
            if (folder && flattenedFolders.has(folder)) {
                for (const item of flatGroups.get(folder) ?? []) result.push(item.id);
                return;
            }
            for (const child of index.children.get(folder) ?? []) visit(child);
            for (const item of groupedMedia.get(folder) ?? []) result.push(item.id);
        };
        visit(null);
        return result;
    };
    if (!flat) treeOrder(mediaByFolder, scopedFlatGroups, filteredIds);
    const canExportWav = !!projectId && !navigationDisabled && listView !== 'trash';
    const descendants = new Map<string, string[]>();
    for (const mediaId of filteredIds) {
        let parent = index.mediaFolder.get(mediaId);
        while (parent) {
            const list = descendants.get(parent) ?? [];
            list.push(mediaId);
            descendants.set(parent, list);
            parent = index.folders.get(parent)?.parentId;
        }
    }
    const folderBatch = !flat && listView === 'normal' && classification === 'all' && !tag &&
        !catalogLocked && !readOnlyProject && c?.writable && c.snapshot && recycle?.writable && recycle.snapshot &&
        c.projectId === recycle.projectId && c.runtimeNonce === recycle.runtimeNonce
        ? batchFolders(c, index, descendants, trash,
            id => inScope(id) && (!query || index.paths.get(id)!.toLocaleLowerCase().includes(query)),
            wholeProject ? null : selectedFolder) : undefined;
    const batch = useMediaBatch(JSON.stringify([projectId, runtimeNonce ?? c?.runtimeNonce, actorId, query, scopeFolder, listView,
        classification, tag, flat, !flat && wholeProject]), filteredIds, disabled, onHideBatch, recycle, canExportWav && readOnlyProject, folderBatch);
    const [wavDraft, setWavDraft] = useState<WavExportDraft | null>(null);
    useEffect(() => setWavDraft(null), [projectId, runtimeNonce, projectOwner, canExportWav]);
    const activeWavDraft = canExportWav && wavDraft?.binding.projectId === projectId
        && wavDraft?.binding.runtimeNonce === runtimeNonce && wavDraft?.owner === projectOwner ? wavDraft : null;
    const beginWavExport = (ids: string[], trigger: HTMLElement | null) => {
        if (projectId && canExportWav && ids.length) {
            setWavDraft({ binding: { projectId, runtimeNonce }, mediaIds: [...new Set(ids)], owner: projectOwner, trigger });
        }
    };
    const scopeVersion = useRef(0), dispatchScopeVersion = useRef(0), interactionVersion = useRef(0), dispatchInteractionVersion = useRef(0);
    const pendingDestination = useRef<MoveDestination | null>(null), destinationFrame = useRef<number | null>(null);
    const [moveDestination, setMoveDestination] = useState<MoveDestination | null>(null), [destinationPrompt, setDestinationPrompt] = useState<MoveDestination | null>(null);
    const sameDestinationOwner = (intent: MoveDestination) => currentOrganization.current === intent.owner && currentRecycle.current === intent.recycle && currentLifecycle.current === intent.lifecycle;
    const cancelDestinationFocus = () => { if (destinationFrame.current !== null) cancelAnimationFrame(destinationFrame.current); destinationFrame.current = null; pendingDestination.current = null; };
    const expandDestination = (old: Set<string>, intent: MoveDestination) => { const next = new Set(old); let folder = intent.target; while (folder) { next.add(folder); folder = intent.owner.snapshot?.folders.find(item => item.id === folder)?.parentId ?? null; } return next; };
    const scheduleDestinationFocus = (intent: MoveDestination) => {
        if (destinationFrame.current !== null) cancelAnimationFrame(destinationFrame.current);
        pendingDestination.current = intent;
        destinationFrame.current = requestAnimationFrame(() => {
            if (pendingDestination.current !== intent) return;
            destinationFrame.current = null;
            if (!sameDestinationOwner(intent)) { pendingDestination.current = null; return; }
            if (intent.lifecycle?.admissionClosed) return;
            const valid = intent.target === null || !!intent.owner.snapshot?.folders.some(folder => folder.id === intent.target);
            const selector = flatScopeInput.current, targetValue = intent.target ?? '';
            if (!valid || selector && scopeVersion.current !== intent.scopeVersion && selector.value !== targetValue) {
                pendingDestination.current = null; setDestinationPrompt(intent); return;
            }
            if (selector) {
                if (!canFocusDestination(selector)) { pendingDestination.current = null; setDestinationPrompt(intent); return; }
                selector.focus();
                if (document.activeElement !== selector) { pendingDestination.current = null; setDestinationPrompt(intent); return; }
                if (selector.value !== targetValue) {
                    setDisplay(old => old.mode === 'flat' && scopeVersion.current === intent.scopeVersion ? { ...old, scope: intent.target } : old);
                }
            } else {
                const rows = listRoot.current?.querySelectorAll<HTMLElement>('[data-drop-folder]');
                const row = rows && [...rows].find(element => (element.dataset.dropFolder || null) === intent.target);
                const button = row?.querySelector<HTMLButtonElement>('.media-folder-select');
                if (!button || !canFocusDestination(button)) { pendingDestination.current = null; setDestinationPrompt(intent); return; }
                button.focus();
                if (document.activeElement !== button) { pendingDestination.current = null; setDestinationPrompt(intent); return; }
            }
            pendingDestination.current = null;
        });
    };
    useEffect(() => {
        cancelDestinationFocus(); setMoveDestination(null); setDestinationPrompt(null);
        return () => cancelDestinationFocus();
    }, [c, recycle, lifecycle]);
    useEffect(() => {
        const userIntent = () => { interactionVersion.current++; const intent = pendingDestination.current; if (!intent) return; cancelDestinationFocus(); if (sameDestinationOwner(intent)) setDestinationPrompt(intent); };
        window.addEventListener('pointerdown', userIntent, true); window.addEventListener('keydown', userIntent, true); window.addEventListener('input', userIntent, true); window.addEventListener('change', userIntent, true);
        return () => { window.removeEventListener('pointerdown', userIntent, true); window.removeEventListener('keydown', userIntent, true); window.removeEventListener('input', userIntent, true); window.removeEventListener('change', userIntent, true); };
    }, []);
    const retryAllowed = !!c?.writable && !!recycle?.writable && !batch.busy && !recycle?.purge.pending && !catalogLocked && listView !== 'trash';
    const rememberMove = (target: string | null) => {
        if (target !== null) setDisplay(old => ({ ...old, recentMoveFolders: rememberFolder(old.recentMoveFolders, target) }));
    };
    const treeMove = useTreeMove({ organization: c, recycle, lifecycle, authorized: !!c?.writable && !!recycle?.writable && !navigationDisabled && !catalogLocked, enabled: retryAllowed && !flat && listView === 'normal', retryAllowed, retryUnavailableReason: listView === 'trash' ? '请返回正常音频视图后重试。' : undefined, selected: batch.selected,
        onGestureStart: () => { cancelDestinationFocus(); setMoveDestination(null); setDestinationPrompt(null); },
        onStart: () => { dispatchScopeVersion.current = scopeVersion.current; cancelDestinationFocus(); setMoveDestination(null); setDestinationPrompt(null); },
        onDispatch: () => { dispatchInteractionVersion.current = interactionVersion.current; },
        onReviewAction: () => { dispatchInteractionVersion.current = interactionVersion.current; },
        onComplete: (target, count) => {
            if (!c || !recycle) return;
            rememberMove(target);
            const intent: MoveDestination = { owner: c, recycle, lifecycle, target, count, scopeVersion: dispatchScopeVersion.current };
            const interacted = interactionVersion.current !== dispatchInteractionVersion.current;
            setMoveDestination(intent); setDestinationPrompt(interacted ? intent : null);
            setDisplay(old => ({ ...old, expanded: [...expandDestination(new Set(old.expanded), intent)] }));
            if (!interacted) scheduleDestinationFocus(intent);
        } });
    useEffect(() => { const intent = pendingDestination.current; if (intent && !treeMove.admissionClosed && destinationFrame.current === null) scheduleDestinationFocus(intent); }, [treeMove.admissionClosed]);
    const revealDestination = () => {
        const intent = destinationPrompt;
        if (!intent || !sameDestinationOwner(intent) || intent.lifecycle?.admissionClosed || intent.target !== null && !intent.owner.snapshot?.folders.some(folder => folder.id === intent.target)) return;
        scopeVersion.current++;
        const next = { ...intent, scopeVersion: scopeVersion.current };
        setSearch('');
        setDisplay(old => ({ ...old, expanded: [...expandDestination(new Set(old.expanded), next)], ...(old.mode === 'flat' ? { scope: next.target } : {}) }));
        setDestinationPrompt(null); scheduleDestinationFocus(next);
    };
    const destinationName = (intent: MoveDestination) => intent.target === null ? '全部音频' : index.paths.get(intent.target) ?? '目标文件夹已不存在';
    const batchEntry = useRef<{ owner: OrganizationController; folder: string | null; mediaId: string } | null>(null);
    useEffect(() => {
        const entry = batchEntry.current;
        if (!entry) return;
        batchEntry.current = null;
        if (entry.owner === c && entry.folder === selectedFolder) batch.selectOne(entry.mediaId);
    }, [c, selectedFolder]);
    const selectForBatch = (mediaId: string, event?: React.MouseEvent<HTMLElement>) => {
        if (batch.selectionBusy) return;
        const folder = index.mediaFolder.get(mediaId) ?? null;
        if (c && !inScope(folder)) {
            // Apply the explicit row selection after the new folder's batch scope resets.
            batchEntry.current = { owner: c, folder, mediaId };
            batch.setMode(true);
            c.select(folder);
        } else if (event) batch.pick(mediaId, event);
        else batch.selectOne(mediaId);
    };
    const scopedRendering = flat || batch.mode || !!query || classification !== 'all' || !!tag;
    const displayedMediaByFolder = scopedRendering ? mediaByFolder : navigationByFolder;
    const displayedFlatGroups = scopedRendering ? scopedFlatGroups : navigationFlatGroups;
    const inRenderedScope = (folder: string | null) => !scopedRendering || inScope(folder);

    const purge = recycle?.purge;
    const purgeBusy = batch.busy || !!purge?.pending;
    const unresolvedCommit = !!purge?.committed && !purge.result;
    const requestPurge = (selection: PurgeSelection, trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null) => {
        if (!recycle?.writable || !recycle.snapshot || purgeBusy || unresolvedCommit) return;
        setPurgeDialog({ owner: recycle, trigger, all: selection.kind === 'all' });
        void recycle.purge.begin(selection);
    };
    const closePurge = () => {
        if (!activePurge || activePurge.owner.purge.pending) return;
        activePurge.owner.purge.cancel();
        setPurgeDialog(null);
    };
    const refreshAfterPurge = () => {
        if (currentRecycle.current !== recycle || currentOrganization.current !== c) return;
        void recycle?.refresh(true);
        void c?.refresh(true);
    };
    const cleanupOperations = purge?.maintenance.items.filter(i => i.committed) ?? [];
    const currentPending = purge?.committed && purge.operationId && (!purge.result || purge.result.cleanupPendingCount > 0) ? purge.operationId : null;
    const cleanupOperationIds = [...new Set([...cleanupOperations.map(i => i.operationId), ...(currentPending ? [currentPending] : [])])];
    const navigation = (flat ? filteredIds : treeOrder(navigationByFolder, navigationFlatGroups, [])).filter(id => id !== navigationExcludedId);
    const reveal = (id: string) => {
        if (flat) return;
        if (!inRenderedScope(index.mediaFolder.get(id) ?? null)) c?.select(null);
        setExpanded(old => {
            const result = new Set(old), ancestors:string[]=[];
            let folder = index.mediaFolder.get(id);
            while (folder) { ancestors.push(folder); folder = index.folders.get(folder)?.parentId; }
            for (const ancestor of ancestors.reverse()) { result.add(ancestor); if (flattenedFolders.has(ancestor)) break; }
            return result;
        });
    };
    const navigationMessage = useMediaNavigation({ scope: navigationScope, navigationIds: navigation, randomIds: filteredIds.filter(id => id !== navigationExcludedId), selectedId,
        navigationDisabled: navigationDisabled || listView !== 'normal', media, annotations, statuses, onSelect, root: listRoot, reveal });
    const openMenu = (event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>, context: {
        sort?: boolean;
        folderId?: string | null;
        media?: MediaDescriptor;
    }, trigger: HTMLElement = event.currentTarget) => { event.preventDefault(); const rect = trigger.getBoundingClientRect(); setMenu({ owner: c ?? null, ...context, trigger, x: 'clientX' in event && event.type === 'contextmenu' ? event.clientX : rect.right, y: 'clientY' in event && event.type === 'contextmenu' ? event.clientY : rect.bottom }); };
    const openFolderMenu = (event: React.MouseEvent<HTMLDivElement>, folderId: string | null) => {
        const trigger = event.currentTarget.querySelector<HTMLButtonElement>('.media-folder-select');
        if (trigger) openMenu(event, { folderId }, trigger);
    };
    const retireMenu = () => { setMenu(null); (rootMenu.current ?? searchInput.current)?.focus(); };
    const currentMedia = () => {
        const target = latestMedia.current.media.find(m => m.id === menu?.media?.id);
        if (!target) retireMenu();
        return target;
    };
    const currentFolder = () => {
        const target = c?.snapshot?.folders.find(f => f.id === menu?.folderId);
        if (!target) retireMenu();
        return target;
    };
    const canEdit = !!c?.writable && !disabled;
    const removalRecycle = c && recycle?.projectId === c.projectId && recycle.runtimeNonce === c.runtimeNonce && recycle.snapshot?.projectId === c.projectId && !recycle.error && !recycle.pending ? trash : null;
    const removal = menuFolder ? folderRemoval(c?.snapshot ?? null, menuFolder.id, removalRecycle) : null;
    const removeReason = removal?.reason ?? '';
    const removeTitle = removal && removeReason ? `${removal.associated} 个关联音频，${removal.trashed} 个在共享回收站。${removalRecycle === null ? '回收站状态不可用，请刷新后核对。' : `${removal.blocked} 个未进入共享回收站的音频（包括隐藏或未加载的音频）会阻止删除。`}目录旁的数字仅统计当前列表视图中可见的音频。` : undefined;
    const begin = (operation: OrganizationOperation, trigger?: HTMLElement | null, mixed = false) => {
        const head = c?.snapshot;
        if (!c || !head || !canEdit) return;
        const hasFolder = (id: string | null) => id === null || head.folders.some(f => f.id === id);
        const valid = operation.type === 'moveMediaBatch' ? treeMove.canRetry && !treeMove.review
            && operation.mediaIds.length > 1 && operation.mediaIds.every(id => index.mediaFolder.has(id) && !trash.has(id))
            && hasFolder(operation.folderId)
            : operation.type === 'createFolder' ? hasFolder(operation.parentId)
            : operation.type === 'moveMedia' ? !!currentMedia() && head.media.some(m => m.mediaId === operation.mediaId) && hasFolder(operation.folderId)
            : hasFolder(operation.id) && (operation.type !== 'moveFolder' || hasFolder(operation.parentId));
        if (!valid) { retireMenu(); return; }
        setEdit({ owner: c, draft: c.beginEdit(operation), trigger: trigger?.isConnected ? trigger : rootMenu.current, mixed });
    };
    const moveSelected = (trigger?: HTMLElement | null) => {
        const media = currentMedia();
        if (!media) return;
        const folderId = index.mediaFolder.get(media.id) ?? null;
        const ids = batch.selected.has(media.id) ? [...batch.selected] : [];
        if (ids.length > 1 && listView !== 'trash') {
            const mixed = ids.some(id => index.mediaFolder.get(id) !== folderId);
            begin({ type: 'moveMediaBatch', mediaIds: ids, folderId }, trigger, mixed);
        } else {
            begin({ type: 'moveMedia', mediaId: media.id, folderId }, trigger);
        }
    };
    const menuMovesBatch = !!menuMedia && batch.selected.has(menuMedia.id) && batch.selected.size > 1 && listView !== 'trash';
    const menuDeletesBatch = menuFolder ? batch.selectedFolders.has(menuFolder.id)
        : !!menuMedia && batch.selected.has(menuMedia.id) && batch.selectedFolders.size > 0;
    const items: MenuItem[] = menu?.sort ? (['path', 'filename'] as const).flatMap(key =>
        (['asc', 'desc'] as const).map(order => ({
            id: `${key}-${order}`,
            label: `按${sortKeys[key]}${sortDirections[order]}`,
            checked: sortBy === key && folderSort === order,
            action: () => setDisplay(old => ({ ...old, sortBy: key, folderSort: order })),
        }))
    ) : menu?.media ? [
        { id: 'copy-name', label: '复制文件名', disabled: !menuTargetExists, action: () => { const target = currentMedia(); if (!target) return; const filename = c?.snapshot?.media.find(m => m.mediaId === target.id)?.originalFilename ?? target.displayName.split(/[\\/]/).at(-1) ?? target.displayName; void Promise.resolve().then(() => navigator.clipboard.writeText(filename)).then(() => { if (latestMedia.current.media.some(m => m.id === target.id)) setCopyMessage({ text: `已复制：${filename}`, failed: false }); }).catch(() => { if (latestMedia.current.media.some(m => m.id === target.id)) setCopyMessage({ text: `复制失败，请手动复制：${filename}`, failed: true }); }); } },
        ...(canExportWav ? [{
            id: 'export-wav', label: '导出 WAV…', disabled: !menuTargetExists,
            action: (trigger?: HTMLElement | null) => {
                const target = currentMedia();
                if (target) beginWavExport(batch.selected.has(target.id) ? [...batch.selected] : [target.id], trigger ?? null);
            },
        }] : []),
        { id: 'move-media', label: '移动到文件夹…', disabled: !canEdit || !menuTargetExists
            || menuMovesBatch && (!treeMove.canRetry || !!treeMove.review), action: moveSelected },
        ...(onHide && listView === 'normal' ? [{ id: 'hide', label: '从我的列表隐藏', disabled: disabled || !menuTargetExists, action: () => { const target = currentMedia(); if (target) onHide(target.id); } }] : []),
        ...(onRestore && listView==='hidden' ? [{id:'unhide',label:'取消隐藏',disabled,action:()=>{const target=currentMedia();if(target)onRestore(target.id);}}] : []),
        {id:'batch',label:'选择多个音频',disabled:batch.selectionBusy,action:()=>{const target=currentMedia();if(target)selectForBatch(target.id);}},
        { id: 'trash', label: menuDeletesBatch ? '删除选中项…' : listView === 'trash' ? '从回收站恢复' : '移入共享回收站…',
            disabled: purgeBusy || !recycle?.writable || !recycle.snapshot, action: () => {
                const target = currentMedia();
                if (target) batch.requestTrash(listView !== 'trash', menuDeletesBatch ? undefined : [target.id]);
            } },
        ...(listView === 'trash' ? [{ id: 'purge', label: '永久删除…', disabled: purgeBusy || unresolvedCommit || !recycle?.writable || !menuTargetExists, action: (trigger?: HTMLElement | null) => { const target = currentMedia(); if (target) requestPurge({ kind: 'selected', mediaIds: [target.id] }, trigger); } }] : []),
        { id: 'relink', label: '重新关联…', disabled: disabled || !menuTargetExists, action: () => { const target = currentMedia(); if (target) onRelink(target); } }
    ] : [
        { id: 'flatten-folder', label: menu?.folderId === null ? '平铺全部音频' : menuFolder && flattenedFolders.has(menuFolder.id) ? '恢复子文件夹显示' : '平铺此文件夹（含子文件夹）', disabled: !menuTargetExists, action: () => {
            const folderId = menu?.folderId;
            if (!c || currentOrganization.current !== c || folderId === undefined || folderId !== null && !currentFolder()) return;
            if (folderId === null) {
                scopeVersion.current++;
                flatMenuFocus.current = { owner: c, folderId };
                setDisplay(old => ({ ...old, mode: 'flat', scope: null }));
            } else {
                setDisplay(old => {
                    const next = new Set(old.flattenedFolders ?? []);
                    if (next.has(folderId)) next.delete(folderId); else next.add(folderId);
                    return { ...old, flattenedFolders: [...next], expanded: [...new Set([...old.expanded, folderId])] };
                });
            }
        } },
        { id: 'create', label: '新建子文件夹…', disabled: !canEdit || !menuTargetExists, action: trigger => begin({ type: 'createFolder', id: crypto.randomUUID(), parentId: menu?.folderId ?? null, name: '' }, trigger) },
        { id: 'rename', label: '重命名文件夹…', disabled: !canEdit || !menuFolder, action: trigger => { const target = currentFolder(); if (target) begin({ type: 'renameFolder', id: target.id, name: target.name }, trigger); } },
        { id: 'move', label: '移动文件夹…', disabled: !canEdit || !menuFolder, action: trigger => { const target = currentFolder(); if (target) begin({ type: 'moveFolder', id: target.id, parentId: target.parentId }, trigger); } },
        menuDeletesBatch
            ? { id: 'remove', label: '删除选中项…', disabled: !canEdit || batch.busy, action: () => { if (currentFolder()) batch.requestTrash(true); } }
            : { id: 'remove', label: `删除文件夹…${removeReason ? `（${removeReason}）` : ''}`, title: removeTitle, disabled: !canEdit || !removal?.allowed, action: trigger => { const target = currentFolder(); if (target) begin({ type: 'removeFolder', id: target.id }, trigger); } }
    ];
    const mediaMap = new Map(media.map(m => [m.id, m]));
    const row=useRef({mediaMap,openMenu,onSelect,selectForBatch,batch,listView,treeMove});row.current={mediaMap,openMenu,onSelect,selectForBatch,batch,listView,treeMove};
    const rowActions=useMemo<MediaRowActions>(()=>({
      menu:(event,id)=>{const m=row.current.mediaMap.get(id);if(m)row.current.openMenu(event,{media:m});},
      select:(event,id)=>{const r=row.current;if(r.treeMove.consumeClick())return;if(event.ctrlKey||event.metaKey||event.shiftKey||r.listView!=='normal')r.selectForBatch(id,event);else r.onSelect(id);},
      pick:(event,id)=>row.current.batch.pick(id,event),
      pointerDown:(event,id)=>row.current.treeMove.down(event,id),
      pointerMove:event=>row.current.treeMove.move(event), pointerUp:event=>row.current.treeMove.up(event), pointerCancel:event=>row.current.treeMove.cancel(event),
    }),[]);
    const card=(m:MediaDescriptor,flatFolder?:string)=>{
        let flatName:string|undefined;
        if(flatFolder){
            const parts:string[]=[];let folder=index.mediaFolder.get(m.id)??null;
            while(folder && folder!==flatFolder){const entry=index.folders.get(folder);if(!entry)break;parts.push(entry.name);folder=entry.parentId;}
            if(folder===flatFolder){parts.reverse();parts.push(originalNames.get(m.id)??m.displayName.split(/[\\/]/).at(-1)??m.displayName);flatName=parts.join('/');}
        }
        const status=statusMap.get(m.id)??'unverified';const title = `${flatName!==undefined ? `目录内路径：${flatName}\n` : ''}${m.displayName}\n${m.channelCount} 通道 · ${(m.frameCount / m.sampleRate).toFixed(3)} 秒 · ${m.sampleRate / 1000} kHz\n${m.categoryIds.map(id => categoryMap.get(id)).filter(Boolean).join(' · ') || '未分类'} · ${annotationCounts.get(m.id) ?? 0} 个标注\n${statusLabel[status]}\n${JSON.stringify(m.sourceRef)}`;return <MediaRow key={m.id} id={m.id} name={m.displayName} flatName={flatName} title={title} status={status} selected={selectedId===m.id} batchSelected={batch.selected.has(m.id)} batchMode={batch.mode} batchBusy={batch.selectionBusy} actions={rowActions}/>;
    };
    const renderFolder = (id: string): React.ReactNode => { if (query && !matched.has(id))
        return null; const folder = index.folders.get(id)!, open = query ? matched.has(id) : expanded.has(id); return <div className="media-folder" key={id}><div data-drop-folder={id} onContextMenu={e => openFolderMenu(e, id)} className={`media-folder-row ${selectedFolder === id ? 'is-selected' : ''} ${(treeMove.feedback?.target?.folderId === id || externalDropTarget?.folderId === id) ? 'is-drop-target' : ''}`}>{batch.mode&&<TriCheckbox ids={descendants.get(id) ?? []} folderIds={folderBatch?.subtrees.get(id)} batch={batch} label={`选择文件夹 · ${folder.name}`}/>}<button className="icon-button media-folder-disclosure" aria-label={`${open ? '折叠' : '展开'}文件夹 · ${folder.name}`} aria-expanded={open} onClick={() => setExpanded(old => { const next = new Set(old); if (next.has(id))
        next.delete(id);
    else
        next.add(id); return next; })}>{open ? '▾' : '▸'}</button><button className="media-folder-select" aria-pressed={selectedFolder === id} onClick={() => { scopeVersion.current++; c?.select(id); setDisplay(old => ({ ...old, scope: id })); setExpanded(old => { const next = new Set(old); let parent: string | null = id; while (parent) {
        next.add(parent);
        parent = index.folders.get(parent)?.parentId ?? null;
    } return next; }); }} title={index.paths.get(id)}>{folder.name}<span className="count">{viewCounts.get(id) ?? 0}</span>{flattenedFolders.has(id) && <span className="media-folder-flat">平铺</span>}</button><button className="icon-button" aria-label={`文件夹操作 · ${folder.name}`} onClick={e => openMenu(e, { folderId: id })}><MoreHorizontal size={14}/></button></div>{open && <div className="media-folder-content">{flattenedFolders.has(id) ? (displayedFlatGroups.get(id) ?? []).map(m => card(m,id)) : <>{(index.children.get(id) ?? []).map(child => renderFolder(child))}{(displayedMediaByFolder.get(id) ?? []).map(m => card(m))}</>}</div>}</div>; };
    return <div ref={listRoot} className="media-list-content" data-media-list="true" onKeyDown={e => {
        const target = e.target as HTMLElement;
        if (target.closest('input:not([type="checkbox"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="menu"],[role="dialog"]')) return;
        if (e.key === 'Delete' && listView === 'trash') {
            const row = target.closest<HTMLElement>('.media-card'), batchControl = target.closest('.media-batch-actions');
            if (!row && !(batchControl && batch.selected.size)) return;
            e.preventDefault(); e.stopPropagation();
            const id = row?.querySelector<HTMLElement>('[data-media-id]')?.dataset.mediaId;
            const ids = id && !batch.selected.has(id) ? [id] : [...batch.selected];
            if (ids.length) requestPurge({ kind: 'selected', mediaIds: ids });
        } else batch.keys(e);
    }}><div className="panel-heading"><h2><ListMusic size={16}/>音频文件<span className="count">{media.filter(m => !hidden.has(m.id)&&!trash.has(m.id)).length}</span></h2><button className="icon-button" aria-label="筛选音频" title="筛选音频" aria-expanded={filters} onClick={()=>setFilters(!filters)}><SlidersHorizontal size={15}/></button><button className="icon-button" aria-label="多选音频" title="多选音频" aria-pressed={batch.mode} onClick={()=>{batch.setMode(!batch.mode);batch.replace([]);}}><ListChecks size={16}/></button><button className="icon-button" aria-label="添加音频" onClick={onImport} disabled={disabled || catalogLocked}><Plus size={17}/></button></div><div className="media-filters"><label className="search-field"><Search size={15} aria-hidden="true"/><input ref={searchInput} aria-label="搜索音频" placeholder="搜索音频或目录…" value={search} onChange={e => setSearch(e.target.value)}/></label></div><div className="media-list-view"><select className="media-display-mode" aria-label="音频显示方式" value={display.mode} onChange={e => setDisplay(old => ({ ...old, mode: e.target.value as 'tree' | 'flat' }))}><option value="tree">目录树</option><option value="flat">平铺</option></select><select aria-label="音频列表视图" value={listView} onChange={e=>setListView(e.target.value)}><option value="normal">正常音频</option><option value="hidden">我的隐藏（{media.filter(m=>hidden.has(m.id)&&!trash.has(m.id)).length}）</option><option value="trash">共享回收站（{trash.size}）</option></select><button type="button" className="icon-button media-folder-sort" aria-label="列表排序" title={`列表排序 · ${sortLabel}`} aria-haspopup="menu" aria-expanded={!!menu?.sort} onClick={e => openMenu(e, { sort: true })}>
    {folderSort === 'asc' ? <ArrowDownAZ size={15} /> : <ArrowUpAZ size={15} />}
 </button>{batch.mode&&<TriCheckbox ids={filteredIds} folderIds={batch.allFolders} batch={batch} label="全选筛选结果"/>}<span className="count">{filteredIds.length}</span></div>
 {flat && <FolderScope key={`${projectId ?? c?.projectId}:${actorId}:${c?.runtimeNonce}`} anchor={flatScopeInput}
   index={index} value={displayScope} recent={display.recentScopeFolders} onPick={id => {
     scopeVersion.current++;
     setDisplay(old => ({
       ...old, scope: id,
       ...(id !== null ? { recentScopeFolders: rememberFolder(old.recentScopeFolders, id) } : {}),
     }));
   }}/>}
 {filters&&<div className="media-advanced-filters"><label>我的标注<select aria-label="标注状态筛选" value={classification} onChange={e=>setClassification(e.target.value)}><option value="all">全部</option><option value="annotated">已标注</option><option value="unannotated">未标注</option></select></label><label>我的标签<select aria-label="标签筛选" value={tag} onChange={e=>setTag(e.target.value)}><option value="">全部标签</option>{categories.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label><label><input type="checkbox" disabled={flat} checked={wholeProject} onChange={e=>setWholeProject(e.target.checked)}/>搜索整个项目</label></div>}
 {recycle?.error&&!batch.confirm&&<div className="media-copy-message" role="alert">{recycle.error.message}<button onClick={()=>void recycle.refresh()}>重试</button></div>}

 {c?.error && !edit && !treeMove.review && <div className="media-filters" role="alert">{c.error.message}<button className="button button-quiet" onClick={() => void c.refresh()}>刷新目录</button></div>}
 {treeMove.feedback && <div className="media-copy-message media-drag-feedback" role="status">{treeMove.feedback.target ? `移动 ${treeMove.feedback.count} 个音频到「${treeMove.feedback.target.folderId ? index.paths.get(treeMove.feedback.target.folderId) ?? '文件夹' : '全部音频'}」` : '请拖到文件夹或全部音频'}</div>}
 {treeMove.notice && !destinationPrompt && <div className="media-copy-message media-drag-feedback" role="status"><span>{treeMove.notice}</span>{moveDestination && <span> · 目标「{destinationName(moveDestination)}」</span>}</div>}
 {destinationPrompt && <div className="media-copy-message media-move-review"><span role="status">已移动 {destinationPrompt.count} 个音频到「{destinationName(destinationPrompt)}」</span>{(destinationPrompt.target === null || index.folders.has(destinationPrompt.target)) && <button disabled={treeMove.admissionClosed} onClick={revealDestination}>查看目标</button>}<button aria-label="关闭移动提示" onClick={() => setDestinationPrompt(null)}>关闭</button></div>}
 {treeMove.review && <div className="media-copy-message media-move-review" role={treeMove.review.status === 'blocked' ? 'alert' : 'status'}><span>{treeMove.review.cause} · {treeMove.review.message} · {treeMove.review.ids.length} 个音频 → {treeMove.review.target ? index.paths.get(treeMove.review.target) ?? '已删除的文件夹' : '全部音频'}</span><MoveReviewItems ids={treeMove.review.ids} media={mediaMap}/>{treeMove.review.status === 'ready' && <button disabled={!treeMove.canRetry} onClick={treeMove.retry}>核对并重试</button>}{treeMove.review.status === 'blocked' && <button disabled={!treeMove.canRetry} onClick={treeMove.refreshReview}>重新刷新</button>}{treeMove.review.status !== 'refreshing' && treeMove.retryReason && !(treeMove.retryReason.startsWith('项目暂不可编辑') && treeMove.review.message.includes('项目暂不可编辑')) && <small>{treeMove.retryReason}</small>}<button onClick={treeMove.dismissReview}>取消</button></div>}
 <div className="media-items">{!flat && c && <div data-drop-folder="" onContextMenu={e => openFolderMenu(e, null)} className={`media-folder-row ${treeMove.feedback?.target?.folderId === null || externalDropTarget?.folderId === null ? 'is-drop-target' : ''}`}><button className="media-folder-select" aria-pressed={!selectedFolder} onClick={() => { scopeVersion.current++; c.select(null); setDisplay(old => ({ ...old, scope: null })); }}>全部音频<span className="count">{viewCounts.get(null) ?? 0}</span></button><button ref={rootMenu} className="icon-button" aria-label="根目录操作" onClick={e => openMenu(e, { folderId: null })}><MoreHorizontal size={14}/></button></div>}{flat ? filteredIds.map(id => card(mediaMap.get(id)!)) : <>{(index.children.get(null) ?? []).map(id => renderFolder(id))}{(displayedMediaByFolder.get(null) ?? []).map(m => card(m))}</>}{!media.length && !index.folders.size && <div className="sidebar-empty"><FileAudio2 size={30}/><p>还没有音频文件</p></div>}{query && !mediaByFolder.size && !matched.size && <div className="sidebar-empty">没有匹配的音频</div>}</div>
 {listView === 'trash' && <div className="media-batch-actions"><button disabled={purgeBusy || unresolvedCommit || !recycle?.writable || !recycle.snapshot || !trash.size} onClick={() => requestPurge({ kind: 'all' })}>清空回收站…</button>{cleanupOperationIds.map((operationId, i) => <button key={operationId} disabled={purgeBusy} aria-label={`查看待清理操作 ${i + 1}`} onClick={e => { if (!recycle) return; if (purge?.operationId === operationId && purge.committed || purge?.viewOperation(operationId)) setPurgeDialog({ owner: recycle, trigger: e.currentTarget, all: false }); }}>查看待清理操作 {i + 1}</button>)}</div>}
 <BatchActions onExport={onExport} onExportWav={canExportWav ? beginWavExport : undefined} batch={batch} view={listView} canHide={!!onHideBatch} canTrash={!!recycle?.writable&&!!recycle.snapshot} onPurge={ids => requestPurge({ kind: 'selected', mediaIds: ids })} canPurge={!!recycle?.writable && !purgeBusy && !unresolvedCommit}/>{recycle&&<BatchConfirmation batch={batch} recycle={recycle} annotations={annotations} authors={authors}/>}
 {activeWavDraft && <WavExportDialog draft={activeWavDraft} layoutRevision={c?.snapshot?.layoutRevision}
     resolveReturnFocus={previous => previous?.isConnected && previous.tabIndex >= 0 ? previous : searchInput.current}
     onClose={() => setWavDraft(null)}/>}
 {activePurge && <PurgeDialog controller={activePurge.owner.purge} all={activePurge.all} trigger={activePurge.trigger} resolveReturnFocus={previous => {
     if (currentRecycle.current !== activePurge.owner || currentOrganization.current !== c) return null;
     return previous?.isConnected ? previous : rootMenu.current ?? searchInput.current;
 }} onClose={closePurge} onCommitted={refreshAfterPurge}/>}
 {navigationMessage && <span className="media-copy-message" role="status" aria-live="polite">{navigationMessage}</span>}
 {copyMessage && <span className="media-copy-message" role={copyMessage.failed ? "alert" : "status"}>{copyMessage.text}</span>}
 {menu && <Menu anchor={menu} returnFocus={menuTargetExists ? menu.trigger : rootMenu.current ?? searchInput.current} onClose={() => setMenu(null)} items={items}/>}
 {edit && c && edit.owner === c && <FolderEdit controller={c} recycled={removalRecycle} draft={edit.draft} trigger={edit.trigger}
   mixed={edit.mixed} recent={display.recentMoveFolders} moveBatch={treeMove.moveBatch} onMoved={rememberMove}
   resolveReturnFocus={previous => currentOrganization.current === c && previous?.isConnected ? previous : currentOrganization.current && rootMenu.current?.isConnected ? rootMenu.current : searchInput.current}
   onClose={() => setEdit(current => current === edit ? null : current)}/>}</div>;
}

// Transport state and no-op native acknowledgements must not reconcile thousands
// of unchanged rows. Actions always read the latest owner, including when memoized.
const StableMediaList=memo(MediaListBody);
type MediaListProps=Omit<Parameters<typeof MediaListBody>[0],'renderAuthority'>;
function useStableDto<T>(source:T):T{
 const previous=useRef<{source:T;value:T;key:string|undefined}|null>(null);
 if(!previous.current||previous.current.source!==source){
  const key=JSON.stringify(source),value=previous.current&&previous.current.key===key?previous.current.value:source;
  previous.current={source,value,key};
 }
 return previous.current.value;
}
export function MediaList(props:MediaListProps){
 const latest=useRef(props);latest.current=props;
 // Controllers also publish through subscriptions. Preserve parent-driven authority
 // updates when a snapshot/permission changes without replacing the controller.
 const renderAuthority=useMemo(()=>({}),[props.organization?.snapshot,props.organization?.pending,props.organization?.writable,props.recycle?.snapshot,props.recycle?.pending,props.recycle?.writable,props.recycle?.purge.maintenance]);
 const actions=useMemo(()=>({
  onSelect:(...args:Parameters<MediaListProps['onSelect']>)=>latest.current.onSelect(...args),
  onImport:()=>latest.current.onImport(),onRelink:(media:MediaDescriptor)=>latest.current.onRelink(media),
  onExport:props.onExport?(ids:string[],trigger:HTMLElement)=>latest.current.onExport?.(ids,trigger):undefined,
  onHide:props.onHide?(id:string)=>latest.current.onHide?.(id):undefined,
  onRestore:props.onRestore?(id:string)=>latest.current.onRestore?.(id):undefined,
  onHideBatch:props.onHideBatch?async(ids:string[],hidden:boolean)=>{await latest.current.onHideBatch?.(ids,hidden);}:undefined,
 }),[!!props.onHide,!!props.onRestore,!!props.onHideBatch,!!props.onExport]);
 const media=useStableDto(props.media),categories=useStableDto(props.categories),annotations=useStableDto(props.annotations),statuses=useStableDto(props.statuses),hiddenMediaIds=useStableDto(props.hiddenMediaIds),authors=useStableDto(props.authors);
 return <StableMediaList {...props} {...actions} renderAuthority={renderAuthority} media={media} categories={categories} annotations={annotations} statuses={statuses} hiddenMediaIds={hiddenMediaIds} authors={authors}/>;
}
