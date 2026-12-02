import { useEffect, useId, useMemo, useState } from 'react';
import { normalizeError } from '../../bridge/client';
import type { AppError } from '../../bridge/types';
import { wavExport, type WavExportBinding, type WavExportPreview, type WavExportRow } from '../../bridge/wavExport';
import { MediaDialog } from './MediaDialog';

interface Draft {
  binding: WavExportBinding;
  mediaIds: readonly string[];
  trigger: HTMLElement | null;
}

export interface WavExportDraft extends Draft {
  owner?: object | null;
}

function FileRows({ rows }: { rows: WavExportRow[] }) {
  return <ul className="source-folder-preview">{rows.map(row => <li key={row.mediaId}>
    <span>{row.originalName}</span>
    {row.outputName && row.outputName !== row.originalName && <> → <span>{row.outputName}</span></>}
    {row.error && <> · <span>{row.error.message}</span></>}
  </li>)}</ul>;
}

export function WavExportDialog({ draft, layoutRevision, onClose, resolveReturnFocus }: {
  draft: Draft;
  layoutRevision?: number;
  onClose: () => void;
  resolveReturnFocus: (previous: HTMLElement | null) => HTMLElement | null;
}) {
  const [baseName, setBaseName] = useState('');
  const nameHelpId = useId();
  const hasName = !!baseName.trim();
  const [directory, setDirectory] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [operationError, setOperationError] = useState<AppError | null>(null);
  const [result, setResult] = useState<WavExportRow[] | null>(null);
  const request = useMemo(() => ({ ...draft.binding, mediaIds: draft.mediaIds, baseName }), [draft, baseName]);
  const [checked, setChecked] = useState<{
    request: typeof request;
    layoutRevision?: number;
    attempt: number;
    preview?: WavExportPreview;
    error?: AppError;
  } | null>(null);
  const current = checked?.request === request && checked.layoutRevision === layoutRevision && checked.attempt === attempt
    ? checked : null;
  const preview = current?.preview;
  const pending = hasName && !current;

  useEffect(() => {
    if (!request.baseName.trim()) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const preview = await wavExport.preview(request);
        if (active) setChecked({ request, layoutRevision, attempt, preview });
      } catch (error) {
        if (active) setChecked({ request, layoutRevision, attempt, error: normalizeError(error) });
      }
    }, 180);
    return () => { active = false; clearTimeout(timer); };
  }, [request, layoutRevision, attempt]);

  const clearOutcome = () => {
    setResult(null);
    setOperationError(null);
  };
  const refresh = () => {
    clearOutcome();
    setAttempt(value => value + 1);
  };
  const chooseDirectory = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const path = await wavExport.chooseDirectory();
      if (path && path !== directory) {
        setDirectory(path);
        if (operationError?.code !== 'RevisionConflict') clearOutcome();
      }
    } catch (error) {
      setOperationError(normalizeError(error));
    } finally {
      setBusy(false);
    }
  };
  const ready = Boolean(directory && preview && !preview.identity.mixed
    && preview.rows.some(row => row.status === 'ready') && operationError?.code !== 'RevisionConflict');
  const submit = async () => {
    if (!ready || !preview || busy || result) return;
    setBusy(true);
    setOperationError(null);
    try {
      setResult(await wavExport.export(request, preview.identity, directory));
    } catch (error) {
      setOperationError(normalizeError(error));
    } finally {
      setBusy(false);
    }
  };

  const failed = result?.filter(row => row.error).length ?? 0;
  return <MediaDialog title="导出 WAV" returnFocus={draft.trigger} resolveReturnFocus={resolveReturnFocus} busy={busy} onClose={onClose}>
    <header><h2>导出 WAV</h2></header>
    <div className="source-import-body">
      <label>导出名称<input required aria-describedby={hasName ? undefined : nameHelpId}
        value={baseName} disabled={busy} onChange={event => { setBaseName(event.target.value); clearOutcome(); }}/></label>
      {!hasName && <p id={nameHelpId}>请输入导出名称</p>}
      <div className="source-import-row">
        <button className="button" disabled={busy} onClick={() => void chooseDirectory()}>选择目标目录…</button>
        <span className="source-path-summary" title={directory}>{directory || '尚未选择目标目录'}</span>
      </div>
      <div className="source-import-row">
        <h3>{result ? '导出结果' : '文件名预览'}</h3>
        <button className="button button-quiet" disabled={busy || pending || !hasName} onClick={refresh}>刷新预览</button>
      </div>
      {operationError && <p role="alert">{operationError.message}</p>}
      {current?.error && !result && <p role="alert">{current.error.message}</p>}
      {result ? <>
        <p role="status">已导出 {result.length - failed} 个，失败 {failed} 个。</p>
        <FileRows rows={result}/>
      </> : <>
        {pending && <p role="status">正在生成预览…</p>}
        {preview && <FileRows rows={preview.rows}/>}
      </>}
    </div>
    <footer className="dialog-actions">
      <button className="button" disabled={busy} onClick={onClose}>{result ? '关闭' : '取消'}</button>
      {!result && <button className="button button-accent" disabled={busy || !ready} onClick={() => void submit()}>导出</button>}
    </footer>
  </MediaDialog>;
}
