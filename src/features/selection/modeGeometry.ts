import type { Region } from '../../bridge/types';
import { drawRegion, type Point } from '../annotations/selection';
import { clamp } from '../spectrogram/coordinates';
import type { AnnotationMode, SelectionTemplate, TemplateAnchor } from './annotationMode';

export type ConstrainedMode = Exclude<AnnotationMode, 'free'>;
export type DrawMode =
  | { mode: 'free' }
  | { mode: 'full-band' }
  | { mode: 'template'; template: SelectionTemplate };
export interface SelectionPreview {
  region: Region | null;
  anchorFraction?: number;
}

export function drawSelection(
  tool: DrawMode, mediaId: string, channel: number, start: Point, pointer: Point, duration: number, nyquist: number,
): SelectionPreview {
  if (tool.mode === 'free') return { region: drawRegion(mediaId, channel, start, pointer, duration, nyquist) };
  if (tool.mode === 'full-band') return {
    region: start.seconds >= 0 && start.seconds <= duration
      ? drawRegion(mediaId, channel, { seconds: start.seconds, hz: 0 }, { seconds: pointer.seconds, hz: nyquist }, duration, nyquist)
      : null,
  };
  const { template } = tool;
  if (start.seconds < 0 || start.seconds > duration || template.highHz > nyquist) return { region: null };
  const anchorFraction = templateAnchors[template.anchor];
  const bounds = templateTimeBounds(pointer.seconds - anchorFraction * template.durationSeconds, template.durationSeconds, duration);
  if (bounds.startSeconds >= bounds.endSeconds) return { region: null };
  return {
    region: { mediaId, channelIndex: channel, ...bounds, lowHz: template.lowHz, highHz: template.highHz },
    anchorFraction,
  };
}

const templateAnchors: Record<TemplateAnchor, number> = { start: 0, center: 0.5, end: 1 };

export function templateTimeBounds(requestedStart: number, requestedLength: number, duration: number) {
  const length = Math.min(requestedLength, duration);
  const lastStart = duration - length;
  const startSeconds = clamp(requestedStart, 0, lastStart);
  const endSeconds = startSeconds === lastStart ? duration : startSeconds + length;
  return { startSeconds, endSeconds };
}
