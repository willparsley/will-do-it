import type { RecurrenceSource, RepeatMode } from './types';

export const REPEAT_MODES = [
  { value: 'calendar', label: 'Calendar schedule' },
  { value: 'completion', label: 'Last completion' },
];

export function defaultRepeatMode(frequency: string, interval: number | '', stacking: boolean): RepeatMode {
  if (stacking) return 'calendar';
  const elapsed = frequency === 'every_n_days' || (frequency === 'monthly' && Number(interval) > 1);
  return elapsed ? 'completion' : 'calendar';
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

export function firstOccurrenceHelp(mode: RepeatMode, frequency: string, interval: number | '', dueAt: string) {
  const first = dueAt
    ? 'First due ' + new Date(dueAt).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) + '.'
    : mode === 'calendar' && (frequency === 'weekly' || frequency === 'monthly')
      ? 'Starts on the next matching day, including today.'
      : 'Starts today by default.';
  const count = frequency === 'daily' ? 1 : interval;
  if (!count) return first;
  const unit = frequency === 'weekly' ? 'week' : frequency === 'monthly' ? 'month' : 'day';
  const span = count + ' ' + unit + (count === 1 ? '' : 's');
  if (mode === 'completion') return first + ' Each new card is due ' + span + ' after you complete or cancel the previous one.';
  if (frequency === 'every_n_days') return first + ' Repeats every ' + span + ' from the first due date.';
  return first + (dueAt && frequency !== 'daily' ? ' Later cards follow your selected calendar schedule.' : '');
}
