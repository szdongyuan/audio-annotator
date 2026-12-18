import { ChevronDown, MousePointerSquareDashed, Trash2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { anchors, annotationModes, validTemplate, type SelectionTemplate, type TemplateAnchor } from './annotationMode';
import type { SelectionUI } from './useSelection';

type ModeSettings = SelectionUI['annotationMode'];
const numbers = [
  { key: 'durationSeconds', label: '时长（秒）', min: 0 },
  { key: 'lowHz', label: '最低频率（Hz）', min: 0 },
  { key: 'highHz', label: '最高频率（Hz）', min: 0 },
] as const;

function TemplateEditor({ settings, close }: { settings: ModeSettings; close: () => void }) {
  const { template, templateName, presets } = settings;
  const [draft, setDraft] = useState(() => ({
    durationSeconds: String(template.durationSeconds), lowHz: String(template.lowHz),
    highHz: String(template.highHz), anchor: template.anchor,
  }));
  const [name, setName] = useState(templateName);
  const values: SelectionTemplate = {
    durationSeconds: Number(draft.durationSeconds || NaN), lowHz: Number(draft.lowHz || NaN),
    highHz: Number(draft.highHz || NaN), anchor: draft.anchor,
  };
  const valid = validTemplate(values);
  const durationInvalid = !Number.isFinite(values.durationSeconds) || values.durationSeconds <= 0;
  const existingName = presets.some(preset => preset.name === name.trim());

  return <form className="selection-template-form" onSubmit={event => {
    event.preventDefault();
    if (!valid) return;
    const unchanged = numbers.every(({ key }) => values[key] === template[key]) && values.anchor === template.anchor;
    settings.applyTemplate(values, unchanged ? templateName : '');
    close();
  }}>
    {!!presets.length && <div className="template-preset-row">
      <label>模板<select value={templateName} onChange={event => {
        const preset = presets.find(item => item.name === event.target.value);
        if (preset) {
          const { name, ...values } = preset;
          settings.applyTemplate(values, name);
        } else settings.applyTemplate(template);
      }}>
        <option value="">自定义</option>
        {presets.map(preset => <option key={preset.name} value={preset.name}>{preset.name}</option>)}
      </select></label>
      <button type="button" className="icon-button" aria-label="删除模板" title="删除模板" disabled={!templateName}
        onClick={() => settings.deleteTemplate(templateName)}><Trash2 size={14} /></button>
    </div>}
    <div className="template-fields">
      {numbers.map(({ key, label, min }) => <label key={key}>{label}
        <input type="number" step="any" min={min} value={draft[key]}
          aria-invalid={(key === 'durationSeconds' ? durationInvalid : !valid && !durationInvalid) || undefined}
          onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
      </label>)}
      <label>锚点<select value={draft.anchor} onChange={event => setDraft({ ...draft, anchor: event.target.value as TemplateAnchor })}>
        {Object.entries(anchors).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
    </div>
    {!valid && <div className="template-error" role="alert">{durationInvalid ? '时长无效' : '频率范围无效'}</div>}
    <div className="template-save-row">
      <input aria-label="模板名称" placeholder="模板名称" maxLength={40} value={name} onChange={event => setName(event.target.value)} />
      <button className="button" type="button" disabled={!valid || !name.trim()}
        onClick={() => settings.saveTemplate(values, name)}>{existingName ? '更新模板' : '保存模板'}</button>
      <button className="button button-accent" type="submit" disabled={!valid}>应用</button>
    </div>
  </form>;
}

export function AnnotationModeControl({ ui }: { ui: SelectionUI }) {
  const settings = ui.annotationMode;
  const active = annotationModes.find(mode => mode.id === settings.mode)!;
  const owner = ui.active;
  const authorId = owner?.collaboration?.actor?.authorId;
  const disabled = !owner || owner.store.editingDisabled || ui.gesturing;
  const [popup, setPopup] = useState<{ owner: typeof owner; authorId?: string } | null>(null);
  const id = useId();
  const host = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const open = !!popup && popup.owner === owner && popup.authorId === authorId && !disabled;
  const close = () => { setPopup(null); trigger.current?.focus(); };
  useEffect(() => {
    if (!open) { setPopup(null); return; }
    host.current?.querySelector<HTMLButtonElement>('button[aria-pressed=true]')?.focus();
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !host.current?.contains(event.target)) setPopup(null);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  return <div className="annotation-mode-control" ref={host} onKeyDown={event => {
    if (open && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    <button ref={trigger} type="button" className="button button-quiet" disabled={disabled}
      aria-label={`标注模式：${active.label}`} title="标注模式" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-haspopup="dialog" onClick={() => open ? close() : setPopup({ owner, authorId })}>
      <MousePointerSquareDashed size={15} aria-hidden="true" />{active.label}<ChevronDown size={12} aria-hidden="true" />
    </button>
    {open && <div id={id} className="annotation-mode-popup" role="dialog" aria-label="标注模式">
      <div className="segmented-control" role="group" aria-label="框选方式">
        {annotationModes.map(mode => <button type="button" key={mode.id}
          className={`segment ${mode.id === settings.mode ? 'is-current' : ''}`}
          aria-pressed={mode.id === settings.mode} aria-keyshortcuts={`Alt+${mode.shortcut}`} title={`Alt+${mode.shortcut}`}
          onClick={() => { settings.setMode(mode.id); if (mode.id !== 'template') close(); }}>{mode.label}</button>)}
      </div>
      {settings.mode === 'template' && <TemplateEditor key={JSON.stringify([settings.templateName, settings.template])} settings={settings} close={close} />}
    </div>}
  </div>;
}
