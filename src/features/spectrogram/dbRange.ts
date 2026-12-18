import type { MediaView } from '../../bridge/types';
import { clamp } from './coordinates';

export type DbDisplay = Pick<MediaView, 'gainDb' | 'dynamicRangeDb'>;
export type DbRange = { low: number; high: number };
export type Handle = keyof DbRange | 'both';

// Keep the saved representation, including the limits accepted by existing clients.
export const DB_MIN = -220, DB_MAX = 60;
const round = (value: number) => Math.round(value * 1000) / 1000;

export function dbRange(display: DbDisplay): DbRange {
  const high = -display.gainDb || 0;
  return { low: round(high - display.dynamicRangeDb), high };
}

export function dbDisplay({ low, high }: DbRange): DbDisplay {
  return { gainDb: -high || 0, dynamicRangeDb: round(high - low) };
}

export function adjustDb(range: DbRange, handle: Handle, delta: number): DbRange {
  const { low, high } = range;
  if (!Number.isFinite(delta)) return range;
  if (handle === 'both') {
    const shift = clamp(delta, -60 - high, 60 - high);
    return { low: round(low + shift), high: round(high + shift) };
  }
  if (handle === 'low') return { low: round(clamp(low + delta, high - 160, high - 20)), high };
  return { low, high: round(clamp(high + delta, Math.max(-60, low + 20), Math.min(60, low + 160))) };
}
