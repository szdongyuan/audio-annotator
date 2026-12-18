import { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { FolderPicker } from './FolderPicker';
import { MediaDialog } from './MediaDialog';
import { folderRemoval, organizationIndex, type OrganizationController, type OrganizationDraft } from './organization';

export function FolderEdit({ controller, recycled, draft, trigger, resolveReturnFocus, recent, mixed, moveBatch, onMoved, onClose }: {
  controller: OrganizationController;
  recycled: ReadonlySet<string> | null;
  draft: OrganizationDraft;
  trigger: HTMLElement | null;
  resolveReturnFocus: (previous: HTMLElement | null) => HTMLElement | null;
  recent?: readonly string[];
  mixed?: boolean;
  moveBatch: (ids: string[], target: string | null, revision: number) => boolean;
  onMoved: (target: string | null) => void;
  onClose: () => void;
}) {
  useSyncExternalStore(controller.subscribe, controller.getVersion);
  const [operation, setOperation] = useState(draft.operation);
  const [hasTarget, setHasTarget] = useState(!mixed);
  const search = useRef<HTMLInputElement>(null);
  const index = useMemo(() => organizationIndex(controller.snapshot, new Set()), [controller.snapshot]);
  const movingFolderId = operation.type === 'moveFolder' ? operation.id : null;
  const excluded = useMemo(() => {
    const result = new Set<string>();
    const pending = movingFolderId ? [movingFolderId] : [];
    while (pending.length) {
      const id = pending.pop()!;
      result.add(id);
      pending.push(...index.children.get(id) ?? []);
    }
    return result;
  }, [index, movingFolderId]);
  const naming = operation.type === 'createFolder' || operation.type === 'renameFolder';
  const removing = operation.type === 'removeFolder';
  const moving = !naming && !removing;
  const title = operation.type === 'createFolder' ? '新建文件夹'
    : operation.type === 'renameFolder' ? '重命名文件夹'
    : removing ? '删除文件夹' : movingFolderId ? '移动文件夹' : '移动到文件夹';
  const removal = removing ? folderRemoval(controller.snapshot, operation.id, recycled) : null;
  const target = operation.type === 'moveFolder' ? operation.parentId
    : operation.type === 'moveMedia' || operation.type === 'moveMediaBatch' ? operation.folderId : null;
  const targetPath = target === null ? '项目根目录' : index.paths.get(target);
  const validTarget = hasTarget && !!targetPath && (target === null || !excluded.has(target));
  const mediaCount = operation.type === 'moveMediaBatch' ? operation.mediaIds.length : 1;
  const disabled = controller.pending || !controller.writable;
  const choose = (folderId: string | null) => {
    setHasTarget(true);
    if (operation.type === 'moveFolder') setOperation({ ...operation, parentId: folderId });
    else if (operation.type === 'moveMedia' || operation.type === 'moveMediaBatch') setOperation({ ...operation, folderId });
  };
  const submit = async () => {
    if (disabled || moving && !validTarget) return;
    if (operation.type === 'moveMediaBatch') {
      if (moveBatch(operation.mediaIds, operation.folderId, draft.expectedRevision)) onClose();
      return;
    }
    draft.operation = operation;
    if (await controller.submit(draft)) {
      if (moving) onMoved(target);
      onClose();
    }
  };
  return <MediaDialog title={title} className={moving ? 'folder-move-dialog' : ''} initialFocus={moving ? search : undefined}
    returnFocus={trigger} resolveReturnFocus={resolveReturnFocus} busy={controller.pending} onClose={onClose}>
    <header><h2>{title}</h2></header>
    <div className="source-import-body">
      {naming && <label>文件夹名称<input aria-label="文件夹名称" maxLength={128} value={operation.name}
        onChange={event => setOperation({ ...operation, name: event.target.value })}/></label>}
      {moving && <FolderPicker index={index} value={hasTarget ? target : undefined} onPick={choose}
        recent={recent} excluded={excluded} label="搜索目标文件夹" rootLabel="项目根目录" inputRef={search} disabled={disabled}/>}
      {removal && <>
        <p>将删除此目录及其子目录，共 {removal.folderCount} 个文件夹。只移除目录记录，不会删除音频文件、原始文件名或标注数据。</p>
        {removal.trashed > 0 && <p>{removal.trashed} 个已在共享回收站的音频将保留在回收站，目录归属移至「{removal.parentPath}」，恢复后将在该目录显示。</p>}
        {removal.reason && <p role="alert">{removal.reason}{removal.blocked > 0 && recycled !== null
          ? `：${removal.blocked} 个未进入共享回收站的音频（包括隐藏或未加载的音频）。` : '，请刷新后核对。'}</p>}
      </>}
      {controller.error && <p role="alert">{controller.error.message}
        {controller.error.code === 'RevisionConflict' ? ' · 已刷新目录，保留输入，请核对后重试。' : ''}</p>}
    </div>
    {moving && <p className="folder-move-summary">{validTarget
      ? <>将{movingFolderId ? '文件夹' : ` ${mediaCount} 个音频`}移动到「{targetPath}」</>
      : hasTarget ? '目标文件夹已不可用，请重新选择。' : '请选择目标文件夹'}</p>}
    <footer className="dialog-actions">
      <button className="button" disabled={controller.pending} onClick={onClose}>取消</button>
      <button className="button button-accent" disabled={disabled || naming && !operation.name.trim()
        || !!removal && !removal.allowed || moving && !validTarget} onClick={() => void submit()}>
        {controller.error?.code === 'RevisionConflict' ? '核对并重试' : moving ? '移动' : '确认'}
      </button>
    </footer>
  </MediaDialog>;
}
