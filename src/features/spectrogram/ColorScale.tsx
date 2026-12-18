import { useId, type PointerEvent } from 'react';
import type { MediaView } from '../../bridge/types';
import { DismissibleLayer } from '../../components/popover/DismissibleLayer';
import { globalPreferences, useLocalSettings } from '../settings/localSettings';
import { dbDisplay, dbRange, type DbDisplay } from './dbRange';
import { useRangeDraft } from './RangePreview';
import { useDbDrag } from './RangeControl';
import { paletteGradient } from './palette';
export function ColorScale({ view, onSave, disabled, inspection }: {
  view: MediaView; onSave?: (patch: DbDisplay) => void; disabled?: boolean; inspection?: boolean;
}) {
  const local = useLocalSettings(), id = useId();
  const adjustable = !!onSave && !disabled;
  const { draft, preview } = useRangeDraft();
  const range = dbRange(view);
  const { shown, begin, events } = useDbDrag(range, next => { if (adjustable) preview(next); }, true);
  function start(e: PointerEvent<HTMLDivElement>) {
    if (!adjustable) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = (e.clientY - rect.top) / rect.height;
    begin(e, ratio < .2 ? 'high' : ratio > .8 ? 'low' : 'both', (range.high - range.low) / rect.height);
  }
  const name = view.spectrumKind === 'mel' ? '梅尔带功率' : '归一化幅度';
  return <>
    <div className="color-scale" data-db-scale={id} data-pane-control data-adjustable={adjustable || undefined}
      aria-label={name + ' dB 色阶'} title={adjustable ? '拖动两端调整上下限，拖动中间平移，双击恢复全局范围' : name + ' · 固定 dB 参考'}
      onPointerDown={start} {...events} onDoubleClick={() => {
        if (adjustable) preview(dbRange(globalPreferences(local?.value).display));
      }}>
      <span>{shown.high}</span><i style={{ background: paletteGradient(view.palette) }} /><span>{shown.low}</span><small>dB</small>
    </div>
    {draft && <DismissibleLayer className="db-range-quick" data-pane-control role="dialog" aria-label="预览频谱范围"
      triggerSelector={'[data-db-scale="' + id + '"]'} onClose={() => preview(null)}>
      <button type="button" className="button button-quiet" onClick={() => preview(null)}>取消</button>
      <button type="button" className="button button-accent" disabled={!adjustable}
        onClick={() => { onSave?.(dbDisplay(draft)); preview(null); }}>{inspection ? '应用到本次查看' : '保存范围'}</button>
    </DismissibleLayer>}
  </>;
}
