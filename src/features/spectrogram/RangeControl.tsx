import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { LockKeyhole, UnlockKeyhole } from 'lucide-react';
import { adjustDb, DB_MAX, DB_MIN, dbDisplay, dbRange, type DbDisplay, type DbRange, type Handle } from './dbRange';
import { useRangeDraft } from './RangePreview';
import './rangeControl.css';

type Drag = { id: number; range: DbRange; handle: Handle; start: number; scale: number; offset: number };

// A drag updates only the control. Repaint the spectrogram once, on release.
export function useDbDrag(range: DbRange, commit: (next: DbRange) => void, vertical = false) {
  const drag = useRef<Drag | null>(null);
  const [moving, setMoving] = useState<DbRange | null>(null);
  const cancel = () => { drag.current = null; setMoving(null); };
  useEffect(() => {
    if (!moving) return;
    window.addEventListener('blur', cancel);
    return () => window.removeEventListener('blur', cancel);
  }, [!!moving]);
  const position = (e: PointerEvent) => vertical ? -e.clientY : e.clientX;
  function at(e: PointerEvent) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return null;
    return adjustDb(d.range, d.handle, Math.round((position(e) - d.start) * d.scale + d.offset));
  }
  function begin(e: PointerEvent, handle: Handle, scale: number, offset = 0) {
    if (e.button !== 0 || drag.current || !Number.isFinite(scale)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, range, handle, scale, start: position(e), offset };
    setMoving(at(e));
  }
  const events = {
    onPointerMove(e: PointerEvent) { const value = at(e); if (value) setMoving(value); },
    onPointerUp(e: PointerEvent) {
      const value = at(e);
      if (!value) return;
      cancel();
      if (value.low !== range.low || value.high !== range.high) commit(value);
    },
    onPointerCancel: cancel, onLostPointerCapture: cancel,
  };
  return { shown: moving ?? range, begin, events };
}

const position = (value: number) => 100 * (value - DB_MIN) / (DB_MAX - DB_MIN);
const names = { low: '下限', high: '上限' };
export function RangeControl({ value, onChange, prefix = '', disabled }: {
  value: DbRange; onChange: (range: DbRange) => void; prefix?: string; disabled?: boolean;
}) {
  const [locked, setLocked] = useState(false);
  const [editing, setEditing] = useState<{ key: keyof DbRange; text: string } | null>(null);
  const pointerValue = useRef('');
  const { shown, begin, events } = useDbDrag(value, onChange);
  const change = (key: keyof DbRange, next: number) => {
    if (Number.isFinite(next)) onChange(adjustDb(value, locked ? 'both' : key, next - value[key]));
  };
  const field = (key: keyof DbRange) => <label>
    {names[key]}
    <input aria-label={prefix + '频谱' + names[key] + '（dB）'} type="number" step="any" disabled={disabled}
      value={editing?.key === key ? editing.text : shown[key]}
      onChange={e => setEditing({ key, text: e.target.value })}
      onPointerDown={e => { pointerValue.current = e.currentTarget.value; }}
      onPointerUp={e => {
        if (pointerValue.current !== e.currentTarget.value) {
          change(key, e.currentTarget.valueAsNumber);
          setEditing(null);
        }
      }}
      onKeyUp={e => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          change(key, e.currentTarget.valueAsNumber);
          setEditing(null);
        }
      }}
      onBlur={e => {
        if (editing?.key === key) change(key, e.currentTarget.valueAsNumber);
        setEditing(null);
      }}
      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }} />
  </label>;
  function start(e: PointerEvent<HTMLDivElement>) {
    if (disabled || e.currentTarget.closest('fieldset:disabled')) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const width = rect.width - 14;
    if (width <= 0) return;
    const x = e.clientX - rect.left - 7;
    const low = position(value.low) * width / 100, high = position(value.high) * width / 100;
    const nearest = Math.abs(x - low) < Math.abs(x - high) ? 'low' : 'high';
    const offset = x - (nearest === 'low' ? low : high);
    const handle = locked || (x > low + 7 && x < high - 7) ? 'both' : nearest;
    const scale = (DB_MAX - DB_MIN) / width;
    begin(e, handle, scale, handle === 'both' || Math.abs(offset) <= 7 ? 0 : offset * scale);
  }
  return <div className="db-range" role="group" aria-label={prefix + '频谱显示范围（dB）'}>
    <div className="db-range-fields">
      {field('low')}
      <button type="button" className="icon-button" aria-label={prefix + '锁定区间宽度'} aria-pressed={locked}
        title={locked ? '解锁区间宽度' : '锁定区间宽度'} disabled={disabled} onClick={() => setLocked(!locked)}>
        {locked ? <LockKeyhole size={13}/> : <UnlockKeyhole size={13}/>}
      </button>
      {field('high')}<span>dB</span>
    </div>
    <div className="db-range-track" onPointerDown={start} {...events}>
      <div><i style={{ left: position(shown.low) + '%', right: 100 - position(shown.high) + '%' }}/></div>
      {(['low', 'high'] as const).map(key => <input key={key} type="range" disabled={disabled}
        aria-label={prefix + '频谱' + names[key]} aria-valuetext={shown[key] + ' dB'}
        min={DB_MIN} max={DB_MAX} step={1} value={shown[key]} onChange={e => change(key, e.currentTarget.valueAsNumber)} />)}
    </div>
  </div>;
}

export function RangeEditor({ view, onSave, disabled, inspection = false }: {
  view: DbDisplay; onSave: (display: DbDisplay) => void; disabled?: boolean; inspection?: boolean;
}) {
  const { draft, preview } = useRangeDraft();
  return <div className="db-range-editor">
    <RangeControl prefix={inspection ? '查看' : ''} value={draft ?? dbRange(view)} onChange={preview} disabled={disabled}/>
    <div className="db-range-actions">
      <button type="button" className="button button-quiet" disabled={!draft} onClick={() => preview(null)}>还原</button>
      <button type="button" className="button button-accent" disabled={disabled}
        onClick={() => { if (draft) { onSave(dbDisplay(draft)); preview(null); } }}>
        {inspection ? '应用到本次查看' : '保存范围'}
      </button>
    </div>
  </div>;
}
