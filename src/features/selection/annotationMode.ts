import { useCallback, useEffect, useState } from 'react';
import { menuIsOpen } from '../../components/menu/menuModel';

export const annotationModes = [
  { id: 'free', label: '自由框选', shortcut: '1' },
  { id: 'full-band', label: '全频段选时间', shortcut: '2' },
  { id: 'template', label: '固定模板', shortcut: '3' },
] as const;
export type AnnotationMode = typeof annotationModes[number]['id'];
export const anchors = { center: '中点', start: '起点', end: '终点' } as const;
export type TemplateAnchor = keyof typeof anchors;
export interface SelectionTemplate {
  durationSeconds: number;
  lowHz: number;
  highHz: number;
  anchor: TemplateAnchor;
}
export type NamedTemplate = SelectionTemplate & { name: string };
interface Settings {
  mode: AnnotationMode;
  template: SelectionTemplate;
  templateName: string;
  presets: NamedTemplate[];
}
const defaults: Settings = {
  mode: 'free',
  template: { durationSeconds: 0.5, lowHz: 1000, highHz: 5000, anchor: 'center' },
  templateName: '',
  presets: [],
};

export function validTemplate(value: Partial<SelectionTemplate>): value is SelectionTemplate {
  const { durationSeconds, lowHz, highHz, anchor } = value;
  return typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0 &&
    typeof lowHz === 'number' && Number.isFinite(lowHz) && lowHz >= 0 &&
    typeof highHz === 'number' && Number.isFinite(highHz) && highHz > lowHz &&
    (anchor === 'center' || anchor === 'start' || anchor === 'end');
}

function readSettings(key: string | null): Settings {
  if (!key) return defaults;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return defaults;
    const saved = JSON.parse(raw) as Partial<Settings> | null;
    if (!saved || typeof saved !== 'object') return defaults;
    const presets = Array.isArray(saved.presets) ? saved.presets.filter(
      p => p && typeof p.name === 'string' && p.name.trim() && validTemplate(p),
    ) : [];
    return {
      mode: annotationModes.find(m => m.id === saved.mode)?.id ?? defaults.mode,
      template: saved.template && validTemplate(saved.template) ? saved.template : defaults.template,
      templateName: presets.find(p => p.name === saved.templateName)?.name ?? '',
      presets,
    };
  } catch { return defaults; }
}

export function useAnnotationMode(projectId?: string, authorId?: string) {
  const key = projectId ? `audio-annotator.annotation-mode.v1:${projectId}:${authorId ?? ''}` : null;
  const [current, setCurrent] = useState(() => ({ key, settings: readSettings(key), dirty: false }));
  if (current.key !== key) setCurrent({ key, settings: readSettings(key), dirty: false });
  useEffect(() => {
    if (!key || current.key !== key || !current.dirty) return;
    try { localStorage.setItem(key, JSON.stringify(current.settings)); } catch { /* Optional local preference. */ }
  }, [key, current]);

  const change = useCallback((update: (settings: Settings) => Settings) => {
    setCurrent(current => current.key === key ? { key, settings: update(current.settings), dirty: true } : current);
  }, [key]);
  const setMode = useCallback((mode: AnnotationMode) => change(settings => ({ ...settings, mode })), [change]);
  return {
    ...current.settings,
    setMode,
    applyTemplate: (template: SelectionTemplate, templateName = '') => {
      if (validTemplate(template)) change(settings => ({ ...settings, template, templateName }));
    },
    saveTemplate: (template: SelectionTemplate, name: string) => {
      if (!validTemplate(template) || !name.trim()) return;
      const templateName = name.trim();
      change(settings => ({
        ...settings, template, templateName,
        presets: settings.presets.some(preset => preset.name === templateName)
          ? settings.presets.map(preset => preset.name === templateName ? { ...template, name: templateName } : preset)
          : [...settings.presets, { ...template, name: templateName }],
      }));
    },
    deleteTemplate: (name: string) => change(settings => ({
      ...settings, templateName: settings.templateName === name ? '' : settings.templateName,
      presets: settings.presets.filter(preset => preset.name !== name),
    })),
  };
}

export function annotationModeShortcut(event: KeyboardEvent): AnnotationMode | undefined {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing || event.repeat ||
    menuIsOpen() || document.querySelector('dialog[open], [role=dialog], [role=alertdialog]') ||
    event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
  return annotationModes.find(mode => mode.shortcut === event.key)?.id;
}
