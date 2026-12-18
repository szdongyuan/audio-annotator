import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import type { AuthorSnapshot } from '../../bridge/collaboration';
import type { Annotation } from '../../bridge/types';
import type { RecycleController, RecycleDraft } from './recycle';
import type { OrganizationController, organizationIndex } from './organization';
import { MediaDialog } from './MediaDialog';

type FolderIndex = ReturnType<typeof organizationIndex>;
type FolderBatch = {
  controller: OrganizationController;
  revision: number;
  paths: Map<string, string>;
  subtrees: Map<string, string[]>;
  media: Map<string, string[]>;
  scopeFolder: string | null;
};

export function batchFolders(controller: OrganizationController, index: FolderIndex, media: Map<string, string[]>,
  trash: Set<string>, inScope: (id: string) => boolean, scopeFolder: string | null): FolderBatch {
  const head = controller.snapshot!;
  const liveCounts = new Map(index.counts);
  for (const member of head.media) {
    if (!trash.has(member.mediaId)) continue;
    let id = member.folderId;
    while (id) {
      liveCounts.set(id, liveCounts.get(id)! - 1);
      id = index.folders.get(id)!.parentId;
    }
  }
  // A folder with hidden or unloaded audio can still select its visible files.
  // Only a completely covered branch is eligible for removing its structure.
  const subtrees = new Map<string, string[]>();
  for (const { id } of head.folders) {
    if (inScope(id) && (media.get(id)?.length ?? 0) === (liveCounts.get(id) ?? 0)) subtrees.set(id, []);
  }
  for (const id of subtrees.keys()) {
    let ancestor: string | null = id;
    while (ancestor && subtrees.has(ancestor)) {
      subtrees.get(ancestor)!.push(id);
      ancestor = index.folders.get(ancestor)!.parentId;
    }
  }
  return { controller, revision: head.revision, paths: index.paths, subtrees, media, scopeFolder };
}

export function TriCheckbox({ids, folderIds = [], batch, label}:{
  ids:string[]; folderIds?:string[]; batch:MediaBatch; label:string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const count = ids.filter(id => batch.selected.has(id)).length + folderIds.filter(id => batch.selectedFolders.has(id)).length;
  const total = ids.length + folderIds.length;
  useEffect(() => { if (ref.current) ref.current.indeterminate = count > 0 && count < total; }, [count, total]);
  return <input ref={ref} type="checkbox" aria-label={label} checked={total > 0 && count === total}
    disabled={!total || batch.selectionBusy} onChange={() => batch.toggle(ids, folderIds)} />;
}
export function useMediaBatch(scope:string, ids:string[], disabled:boolean, onHide:((ids:string[],hidden:boolean)=>Promise<void>)|undefined,recycle:RecycleController|null|undefined,allowReadOnlySelection = false, folders?: FolderBatch) {
  const [mode,setMode]=useState(false),anchor=useRef<string|null>(null);
  const [state, setState] = useState<{scope: string; ids: string[]; folders: string[]; revision?: number; recycleRevision?: number}>({ scope, ids: [], folders: [] });
  const allowed = new Set(ids);
  const valid = state.scope === scope && (!state.folders.length ||
    (state.revision === folders?.revision && state.recycleRevision === recycle?.snapshot?.revision));
  const selected = new Set(valid ? state.ids.filter(id => allowed.has(id)) : []);
  const selectedFolders = new Set(valid ? state.folders.filter(id => folders?.subtrees.has(id)) : []);
  const allFolders = folders ? [...folders.subtrees.keys()].filter(id => id !== folders.scopeFolder) : [];
  const [pending,setPending]=useState(false),[error,setError]=useState<string|null>(null),[notice,setNotice]=useState<{text:string;undo?:()=>Promise<void>}|null>(null);
  const [confirm,setConfirm]=useState<{scope:string;draft:RecycleDraft;trigger:HTMLElement|null;paths:string[];owner?:OrganizationController}|null>(null);
  const current=useRef(scope);current.current=scope;
  useEffect(()=>{setState({scope,ids:[],folders:[]});anchor.current=null;setConfirm(null);setNotice(null);setError(null);},[scope]);
  useEffect(()=>{if(!notice)return;const timer=setTimeout(()=>setNotice(null),6000);return()=>clearTimeout(timer);},[notice]);
  const pendingOperation=pending||!!recycle?.pending||!!recycle?.purge.pending||!!folders?.controller.pending;
  const busy=disabled||pendingOperation;
  const selectionBusy=(!allowReadOnlySelection&&disabled)||pendingOperation;
  const replace = (next: string[], folderIds: string[] = []) => {
    setState({ scope, ids: next, folders: folderIds, revision: folders?.revision, recycleRevision: recycle?.snapshot?.revision });
  };
  const selectOne=(id:string)=>{if(selectionBusy||!allowed.has(id))return;setMode(true);replace([id]);anchor.current=id;};
  const toggle = (targets: string[], folderIds: string[] = []) => {
    if (selectionBusy) return;
    setMode(true);
    const next = new Set(selected), nextFolders = new Set(selectedFolders);
    const remove = targets.every(id => next.has(id)) && folderIds.every(id => nextFolders.has(id));
    for (const id of targets) remove ? next.delete(id) : next.add(id);
    for (const id of folderIds) remove ? nextFolders.delete(id) : nextFolders.add(id);
    if (remove && folders) {
      for (const id of nextFolders) {
        if (folders.media.get(id)?.some(file => !next.has(file)) ||
            folders.subtrees.get(id)?.some(child => !nextFolders.has(child))) nextFolders.delete(id);
      }
    }
    replace([...next], [...nextFolders]);
  };
  const pick=(id:string,e:MouseEvent)=>{if(selectionBusy)return;if(e.shiftKey&&anchor.current&&ids.includes(anchor.current)){const a=ids.indexOf(anchor.current),b=ids.indexOf(id);setMode(true);replace([...new Set([...selected,...ids.slice(Math.min(a,b),Math.max(a,b)+1)])],[...selectedFolders]);}else toggle([id]);anchor.current=id;};
  const hide=async(hidden:boolean,targets=[...selected])=>{
    if(busy||!onHide||!targets.length)return;setPending(true);setError(null);
    try{await onHide(targets,hidden);if(current.current!==scope)return;replace([]);setNotice({text:`已${hidden?'隐藏':'取消隐藏'} ${targets.length} 个音频`,undo:()=>onHide(targets,!hidden)});}
    catch(e){if(current.current===scope)setError(e instanceof Error?e.message:(e as {message?:string}).message??'操作失败，请重试');}
    finally{setPending(false);}
  };
  const requestTrash = (trash: boolean, targets?: string[]) => {
    if (busy || !recycle?.writable || !recycle.snapshot) return;
    const mediaIds = targets ?? [...selected];
    const removing = trash && !targets && folders && selectedFolders.size
      ? { expectedRevision: folders.revision, folderIds: [...selectedFolders] } : undefined;
    if (!mediaIds.length && !removing) return;
    const draft = recycle.beginEdit({ operationId: crypto.randomUUID(), mediaIds, trash, ...(removing ? {folders: removing} : {}) });
    const paths = removing?.folderIds.map(id => folders!.paths.get(id)!) ?? [];
    setConfirm({ scope, draft, paths, owner: removing ? folders?.controller : undefined, trigger: document.activeElement as HTMLElement });
  };
  const submit = async () => {
    if (!confirm || confirm.scope !== scope || busy || !recycle) return;
    if (confirm.owner && confirm.owner !== folders?.controller) return;
    const ok = await recycle.submit(confirm.draft, confirm.owner);
    if (!ok || current.current !== scope) return;
    setConfirm(null);
    replace([]);
    const operation = confirm.draft.operation;
    const text = operation.folders ? `已删除 ${operation.folders.folderIds.length} 个文件夹`
      : operation.trash ? '已移入共享回收站' : '已从回收站恢复；个人隐藏设置保持不变';
    setNotice({ text });
  };
  const keys=(e:KeyboardEvent)=>{
    if((e.target as HTMLElement).closest('input:not([type="checkbox"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="dialog"],[role="menu"]'))return;
    if(e.key==='Delete'){e.preventDefault();e.stopPropagation();requestTrash(true);}
    else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();if(!selectionBusy){setMode(false);replace([]);}}
    else if(e.key.toLowerCase()==='a'&&(e.ctrlKey||e.metaKey)){e.preventDefault();e.stopPropagation();if(!selectionBusy){setMode(true);replace(ids,allFolders);}}
  };
  return {mode,setMode,selected,selectedFolders,allFolders,toggle,pick,replace,selectOne,busy,selectionBusy,hide,requestTrash,keys,notice,error,confirm:confirm?.scope===scope?confirm:null,submit,cancel:()=>{if(!busy)setConfirm(null);},undo:async()=>{if(!notice?.undo||busy)return;setPending(true);try{await notice.undo();setNotice(null);}catch(e){setError((e as Error).message??'撤销失败');}finally{setPending(false);}}};
}
export type MediaBatch=ReturnType<typeof useMediaBatch>;
export function BatchActions({batch:b,view,canHide,canTrash,onPurge,canPurge=false,onExport,onExportWav}:{batch:MediaBatch;view:string;canHide:boolean;canTrash:boolean;onPurge?:(ids:string[])=>void;canPurge?:boolean;onExport?:(ids:string[],trigger:HTMLElement)=>void;onExportWav?:(ids:string[],trigger:HTMLElement)=>void}) {
  const folderCount = b.selectedFolders.size;
  const hasSelection = !!(b.selected.size || folderCount);
  return <>{b.mode && <div className="media-batch-actions">
    <span>{folderCount && !b.selected.size ? `已选 ${folderCount} 个文件夹` : `已选 ${b.selected.size}`}{folderCount > 0 && b.selected.size > 0 && ` 个音频 · ${folderCount} 个文件夹`}</span>
    {view === 'trash' ? <>
      <button disabled={b.busy || !canTrash || !b.selected.size} onClick={() => b.requestTrash(false)}>恢复</button>
      {onPurge && <button disabled={b.busy || !canPurge || !b.selected.size} onClick={() => onPurge([...b.selected])}>永久删除…</button>}
    </> : <>
      <button disabled={b.busy || !b.selected.size || !onExport} onClick={e => onExport?.([...b.selected], e.currentTarget)}>导出…</button>
      <button disabled={b.busy || !canHide || !b.selected.size} onClick={() => void b.hide(view !== 'hidden')}>{view === 'hidden' ? '取消隐藏' : '隐藏'}</button>
      <button disabled={b.busy || !canTrash || !hasSelection} onClick={() => b.requestTrash(true)}>{folderCount && !b.selected.size ? '删除文件夹' : '移入回收站'}</button>
      {onExportWav && <button disabled={b.selectionBusy || !b.selected.size} onClick={event => onExportWav([...b.selected], event.currentTarget)}>导出 WAV…</button>}
    </>}
    <button disabled={b.selectionBusy} onClick={() => { b.setMode(false); b.replace([]); }}>完成</button>
  </div>}
  {(b.error||b.notice)&&<div className="media-batch-notice" role={b.error?'alert':'status'}>{b.error??b.notice?.text}{b.notice?.undo&&<button disabled={b.busy} onClick={()=>void b.undo()}>撤销</button>}</div>}</>;
}
export function BatchConfirmation({batch:b,recycle,annotations,authors}:{batch:MediaBatch;recycle:RecycleController;annotations:Annotation[];authors:AuthorSnapshot[]}) {
  const c=b.confirm;if(!c)return null;
  const ids=new Set(c.draft.operation.mediaIds),trash=c.draft.operation.trash;
  const own=annotations.filter(a=>ids.has(a.region.mediaId)).length;
  const involved=authors.filter(a=>a.layer?.payload.annotations.some(a=>ids.has(a.region.mediaId))||a.layer?.payload.mediaLabels.some(m=>ids.has(m.mediaId)&&(m.note||m.categoryIds.length||m.channelNotes.some(Boolean)||m.channelCategoryIds.some(c=>c.length))));
  const foldersOnly = c.paths.length > 0 && !ids.size;
  const title = foldersOnly ? '删除文件夹' : trash ? '移入共享回收站' : '恢复音频';
  const label = foldersOnly ? '确认删除' : trash ? '移入回收站' : '恢复音频';
  const stale = !!c.owner && recycle.error?.code === 'RevisionConflict';
  return <MediaDialog title={title} returnFocus={c.trigger} busy={b.busy} onClose={b.cancel}>
    <header><h2>{title}</h2></header>
    <div className="source-import-body">
      {c.paths.length > 0 && <>
        <p>将删除 {c.paths.length} 个文件夹（含子文件夹）。文件夹结构无法恢复。</p>
        <ul>{c.paths.slice(0, 5).map(path => <li key={path}>{path}</li>)}</ul>
        {c.paths.length > 5 && <p>另有 {c.paths.length - 5} 个文件夹</p>}
        <p>回收站中原属这些文件夹的音频及标注可恢复到保留的上级目录。</p>
      </>}
      {ids.size > 0 && <p>{ids.size} 个音频{trash ? '将从所有协作者的正常列表移除。' : '将恢复到原目录。'}</p>}
      {trash && ids.size > 0 && <p>我的区域标注：{own}，已加载的作者中，{involved.length} 人有标注或备注。</p>}
      {trash && !c.paths.length && <p>音频、目录位置和所有作者的标注均保留，可在回收站恢复。未加载的作者也会保留。</p>}
      {recycle.error && <p role="alert">{recycle.error.message}{stale ? '，请取消并重新核对选择。' : '，请核对后重试。'}</p>}
    </div>
    <footer className="dialog-actions">
      <button className="button" disabled={b.busy} onClick={b.cancel}>取消</button>
      <button className="button button-accent" disabled={b.busy || stale} onClick={() => void b.submit()}>{recycle.error ? '核对并重试' : label}</button>
    </footer>
  </MediaDialog>;
}
