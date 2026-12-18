import { Undo2, Redo2 } from 'lucide-react';
import type { AnnotationUI } from './useAnnotations';
import { AnnotationModeControl } from '../selection/AnnotationModeControl';
import type { SelectionUI } from '../selection/useSelection';
export function AnnotationTools({ ui, selection }: { ui: AnnotationUI; selection: SelectionUI }) {
  const disabled = !ui.active || ui.active.store.editingDisabled;
  return <div className="toolbar-group tools">
    <span className="toolbar-divider" /><button className="icon-button" aria-label="撤销 · Ctrl Z" disabled={disabled || !ui.active?.store.snapshot.canUndo} onClick={() => ui.history('undo')}><Undo2 size={17} /></button><button className="icon-button" aria-label="重做 · Ctrl Y" disabled={disabled || !ui.active?.store.snapshot.canRedo} onClick={() => ui.history('redo')}><Redo2 size={17} /></button>
    <AnnotationModeControl ui={selection} />
  </div>;
}
