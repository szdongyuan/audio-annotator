import type { Region } from '../../bridge/types';
import { drawRegion, type Point } from '../annotations/selection';
import type { AnnotationMode, SelectionTemplate, TemplateAnchor } from './annotationMode';

export type ConstrainedMode = Exclude<AnnotationMode, 'free'>;
export type DrawMode =
  | { mode: 'free' }
  | { mode: 'full-band' }
  | { mode: 'template'; template: SelectionTemplate };
export interface SelectionPreview {
  region: Region | null;
  invalid?: boolean;
  anchorSeconds?: number;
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
  const anchorSeconds = pointer.seconds;
  const offset = anchorFraction[template.anchor] * template.durationSeconds;
  const region = templatePreview({
    mediaId, channelIndex: channel, startSeconds: anchorSeconds - offset,
    endSeconds: anchorSeconds + (template.durationSeconds - offset), lowHz: template.lowHz, highHz: template.highHz,
  }, duration, nyquist);
  return {
    ...region, anchorSeconds, invalid: start.seconds < 0 || start.seconds > duration || region.invalid,
  };
}

const anchorFraction: Record<TemplateAnchor, number> = { start: 0, center: 0.5, end: 1 };

export function templatePreview(region: Region, duration: number, nyquist: number): SelectionPreview {
  // Allow roundoff at the exact boundary without shifting a template that really exceeds it.
  const tolerance = 2 * Number.EPSILON * Math.max(duration, 1);
  const startSeconds = region.startSeconds < 0 && region.startSeconds >= -tolerance ? 0 : region.startSeconds;
  const endSeconds = region.endSeconds > duration && region.endSeconds <= duration + tolerance ? duration : region.endSeconds;
  const invalid = startSeconds < 0 || endSeconds > duration || startSeconds >= endSeconds || region.highHz > nyquist;
  return { region: { ...region, startSeconds, endSeconds }, invalid };
}
