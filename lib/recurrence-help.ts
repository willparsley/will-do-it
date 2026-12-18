import type { RecurrenceSource, RepeatMode } from './types';

export const REPEAT_MODES = [
  { value: 'calendar', label: 'Calendar schedule' },
  { value: 'completion', label: 'Last completion' },
];

export function defaultRepeatMode(frequency: string): RepeatMode {
  return frequency === 'every_n_days' ? 'completion' : 'calendar';
}

// Match calendar_schedule for sources created before the explicit choice.
export function savedRepeatMode(source: RecurrenceSource): RepeatMode {
  if (source.repeat_mode) return source.repeat_mode;
  if (source.stack_missed || (source.frequency === 'daily' && (source.interval ?? 1) === 1)
    || (source.frequency === 'weekly' && source.weekdays?.length)
    || (source.frequency === 'monthly' && source.month_day)) return 'calendar';
  return 'completion';
}

export function recurrenceHelp(mode: RepeatMode, stack: boolean) {
  if (mode === 'completion') {
    return 'Keep one card, even when overdue. The next interval starts when you complete or cancel it.';
  }
  if (stack) return 'Keep the calendar schedule. Each missed occurrence stays as a separate card.';
  return 'Keep one pending card on schedule. When the next date arrives, the unfinished card moves to Canceled and a new card takes its place.';
}
