import { Check, ChevronDown, ChevronRight, Folder, Search } from 'lucide-react';
import { useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { organizationIndex } from './organization';
import './folderPicker.css';

export type FolderPickerIndex = Pick<ReturnType<typeof organizationIndex>, 'folders' | 'children' | 'paths'>;
const names = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const emptySet: ReadonlySet<string> = new Set();
const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase();
const rowHeight = 42;

function expandParents(index: FolderPickerIndex, expanded: ReadonlySet<string>, target: string | null | undefined) {
  const next = new Set(expanded);
  for (let parent = index.folders.get(target ?? '')?.parentId; parent; parent = index.folders.get(parent)?.parentId) next.add(parent);
  return next;
}

export function rememberFolder(recent: readonly string[] | undefined, id: string) {
  return [id, ...(recent ?? []).filter(other => other !== id)].slice(0, 4);
}

export function FolderScope({ anchor, index, value, recent, onPick }: {
  anchor: RefObject<HTMLButtonElement | null>;
  index: FolderPickerIndex;
  value: string | null;
  recent?: readonly string[];
  onPick: (id: string | null) => void;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const expansion = useRef(new Set<string>());
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const open = position !== null;
  const path = value ? index.paths.get(value) : undefined;
  const close = (restore: boolean) => {
    setPosition(null);
    if (restore) anchor.current?.focus();
  };
  const align = () => {
    const bounds = anchor.current?.getBoundingClientRect();
    if (bounds) setPosition({
      top: Math.round(bounds.bottom + 4),
      left: Math.max(8, Math.min(Math.round(bounds.left), window.innerWidth - 428)),
    });
  };
  useLayoutEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !panel.current?.contains(target) && !anchor.current?.contains(target)) close(false);
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside);
    window.addEventListener('resize', align);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside);
      window.removeEventListener('resize', align);
    };
  }, [open, anchor]);

  return <div className="media-list-view">
    <button ref={anchor} type="button" className="folder-scope-trigger" value={value ?? ''} aria-label="平铺显示范围"
      title={path ? `${path}（含子目录）` : '全部音频'} aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? id : undefined} onClick={() => open ? close(true) : align()}>
      <Folder size={14}/><span>{path ?? '全部音频'}</span><ChevronDown size={14}/>
    </button>
    {position && createPortal(<div id={id} ref={panel} role="dialog" aria-label="选择平铺范围" className="folder-scope-popover"
      data-pane-control style={{ ...position, '--folder-scope-top': `${position.top}px` } as CSSProperties}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); close(true); }
      }}>
      <FolderPicker index={index} value={value} recent={recent} expansion={expansion} autoFocus
        label="搜索平铺范围" rootLabel="全部音频" onPick={target => { onPick(target); close(true); }}/>
    </div>, document.body)}
  </div>;
}

export function FolderPicker({ index, value, onPick, label, rootLabel, recent = [], excluded = emptySet, disabled, expansion, inputRef, autoFocus }: {
  index: FolderPickerIndex;
  value: string | null | undefined;
  onPick: (id: string | null) => void;
  label: string;
  rootLabel: string;
  recent?: readonly string[];
  excluded?: ReadonlySet<string>;
  disabled?: boolean;
  expansion?: RefObject<Set<string>>;
  inputRef?: RefObject<HTMLInputElement | null>;
  autoFocus?: boolean;
}) {
  const listId = useId();
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(() => expandParents(index, expansion?.current ?? emptySet, value));
  const [cursor, setCursor] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(260);
  const treeScroll = useRef<number | null>(null);
  const terms = useMemo(() => normalize(query).trim().split(/\s+/).filter(Boolean), [query]);
  const searching = terms.length > 0;
  const children = useMemo(() => new Map([...index.children].map(([parent, ids]) => [
    parent, ids.filter(id => !excluded.has(id)).sort((a, b) => names.compare(index.folders.get(a)!.name, index.folders.get(b)!.name)),
  ])), [index, excluded]);
  const directories = useMemo(() => [...index.folders.values()].filter(folder => !excluded.has(folder.id)).map(folder => {
    const path = index.paths.get(folder.id) ?? folder.name;
    return { id: folder.id, path, name: normalize(folder.name), searchPath: normalize(path) };
  }), [index, excluded]);
  const rows = useMemo(() => {
    if (searching) {
      const exact = terms.join(' ');
      const matches = directories.filter(folder => terms.every(term => folder.searchPath.includes(term)));
      const score = (folder: typeof directories[number]) => folder.name === exact ? 0 : terms.every(term => folder.name.includes(term)) ? 1 : 2;
      return matches.sort((a, b) => score(a) - score(b) || names.compare(a.path, b.path)).map(folder => ({ id: folder.id, depth: 0 }));
    }
    const visible: { id: string; depth: number }[] = [];
    function visit(parent: string | null, depth: number) {
      for (const id of children.get(parent) ?? []) {
        visible.push({ id, depth });
        if (expanded.has(id)) visit(id, depth + 1);
      }
    }
    visit(null, 0);
    return visible;
  }, [children, directories, expanded, terms, searching]);
  const first = Math.max(0, Math.min(rows.length - 1, Math.floor(scrollTop / rowHeight) - 3));
  const last = Math.min(rows.length, first + Math.ceil(height / rowHeight) + 7);
  const activeIndex = rows.findIndex(row => row.id === cursor);
  const aim = (index: number, center = false) => {
    const element = list.current;
    if (!element || index < 0 || index >= rows.length) return;
    const top = index * rowHeight;
    const bottom = top + rowHeight;
    const visibleHeight = element.clientHeight || height;
    if (center) element.scrollTop = top - (visibleHeight - rowHeight) / 2;
    else if (top < element.scrollTop) element.scrollTop = top;
    else if (bottom > element.scrollTop + visibleHeight) element.scrollTop = bottom - visibleHeight;
    setScrollTop(Math.max(0, element.scrollTop));
  };
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const resize = () => { if (element.clientHeight) setHeight(element.clientHeight); };
    resize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    aim(rows.findIndex(row => row.id === value), true);
  }, []);
  useLayoutEffect(() => {
    if (!list.current) return;
    list.current.scrollTop = searching ? 0 : treeScroll.current ?? list.current.scrollTop;
    if (!searching) treeScroll.current = null;
    setScrollTop(list.current.scrollTop);
  }, [query, searching]);

  const toggle = (id: string) => {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    if (expansion) expansion.current = next;
    setExpanded(next);
  };
  const chooseCursor = (position: number) => {
    if (!rows.length) return;
    const index = Math.max(0, Math.min(rows.length - 1, position));
    setCursor(rows[index].id);
    aim(index);
  };
  const recentIds = searching ? [] : recent.filter(id => index.folders.has(id) && !excluded.has(id));
  const labelFor = (id: string) => index.paths.get(id) ?? index.folders.get(id)!.name;
  return <div className="folder-picker">
    <label className="search-field folder-picker-search">
      <Search size={15} aria-hidden="true"/>
      <input ref={inputRef} autoFocus={autoFocus} type="search" role="combobox" aria-label={label}
        aria-expanded="true" aria-autocomplete="list" aria-haspopup={searching ? 'listbox' : 'tree'} aria-controls={listId}
        aria-activedescendant={activeIndex >= first && activeIndex < last ? `${listId}-${rows[activeIndex].id}` : undefined}
        placeholder="搜索文件夹名或路径…" value={query} disabled={disabled}
        onChange={event => {
          if (!searching && event.target.value.trim()) treeScroll.current = list.current?.scrollTop ?? 0;
          setQuery(event.target.value);
          setCursor(null);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            event.stopPropagation();
            chooseCursor(event.key === 'ArrowDown' ? activeIndex + 1 : activeIndex < 0 ? rows.length - 1 : activeIndex - 1);
          } else if (event.key === 'Enter' && rows.length) {
            event.preventDefault();
            event.stopPropagation();
            onPick(rows[Math.max(0, activeIndex)].id);
          } else if (!searching && cursor && (children.get(cursor)?.length ?? 0) > 0
              && (event.key === 'ArrowRight' && !expanded.has(cursor) || event.key === 'ArrowLeft' && expanded.has(cursor))) {
            event.preventDefault();
            event.stopPropagation();
            toggle(cursor);
          }
        }}/>
    </label>
    <button type="button" className="folder-picker-shortcut" aria-pressed={value === null} disabled={disabled}
      data-folder-choice="" onClick={() => onPick(null)}><Folder size={15}/>{rootLabel}{value === null && <Check size={14}/>}</button>
    {!!recentIds.length && <div className="folder-picker-recent">
      <span>最近使用</span>
      {recentIds.map(id => <button key={id} type="button" className="folder-picker-shortcut" disabled={disabled}
        title={labelFor(id)} aria-pressed={value === id} onClick={() => onPick(id)}><span>{labelFor(id)}</span></button>)}
    </div>}
    <div id={listId} ref={list} className="folder-picker-list" role={searching ? 'listbox' : 'tree'}
      aria-label={searching ? '目录搜索结果' : '项目目录'} onScroll={event => setScrollTop(event.currentTarget.scrollTop)}>
      {rows.length === 0 ? <p className="folder-picker-empty">{searching ? '没有匹配的文件夹' : '没有其他文件夹'}</p> :
        <div role="presentation" style={{ height: rows.length * rowHeight }}>
          {rows.slice(first, last).map(({ id, depth }, offset) => {
            const folder = index.folders.get(id)!;
            const path = labelFor(id);
            const parentPath = folder.parentId ? index.paths.get(folder.parentId) : undefined;
            const expandable = !searching && !!children.get(id)?.length;
            const open = expanded.has(id);
            return <div key={id} id={`${listId}-${id}`} role={searching ? 'option' : 'treeitem'} aria-label={path}
              aria-selected={value === id} aria-level={searching ? undefined : depth + 1} aria-expanded={expandable ? open : undefined}
              aria-disabled={disabled} onMouseDown={event => event.preventDefault()}
              className={`folder-picker-row${cursor === id ? ' is-current' : ''}`}
              style={{ height: rowHeight, top: (first + offset) * rowHeight, paddingInlineStart: 4 + Math.min(8, depth) * 14 }}>
              {expandable ? <button type="button" tabIndex={-1} className="folder-picker-disclosure" disabled={disabled}
                aria-label={`${open ? '折叠' : '展开'}目录 · ${path}`} onClick={() => toggle(id)}>
                {open ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
              </button> : <span className="folder-picker-disclosure"/>}
              <button type="button" tabIndex={-1} className="folder-picker-choice" data-folder-choice={id} title={path}
                aria-label={path} disabled={disabled} onClick={() => onPick(id)}>
                <Folder size={15}/><span><strong>{folder.name}</strong>{parentPath && <small>{parentPath}</small>}</span>
                {value === id && <Check size={14}/>}
              </button>
            </div>;
          })}
        </div>}
    </div>
  </div>;
}
