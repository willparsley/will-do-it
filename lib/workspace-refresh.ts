import { calendarDay } from './card-views';
import type { Card, RecurrenceSource } from './types';

// Reconcile a suspended tab as soon as it returns, and keep a visible workspace
// reasonably current without polling hidden tabs or requiring a DB migration.
export function watchWorkspaceRefresh(refresh: () => Promise<void>) {
  let disposed = false;
  let running = false;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const available = () => !disposed && document.visibilityState === 'visible' && navigator.onLine !== false;
  const run = async () => {
    timer = undefined;
    if (!available()) return;
    if (running) { pending = true; return; }
    running = true;
    try {
      await refresh();
    } catch {
      // A transient background failure is retried by the next wake/interval.
    } finally {
      running = false;
      if (pending && !disposed) { pending = false; schedule(); }
    }
  };
  const schedule = () => {
    if (!available() || timer !== undefined) return;
    // Browsers commonly emit focus and visibilitychange together.
    timer = setTimeout(() => { void run(); }, 250);
  };
  window.addEventListener('focus', schedule);
  window.addEventListener('pageshow', schedule);
  window.addEventListener('online', schedule);
  document.addEventListener('visibilitychange', schedule);
  const interval = setInterval(schedule, 60_000);
  return () => {
    disposed = true;
    clearTimeout(timer);
    clearInterval(interval);
    window.removeEventListener('focus', schedule);
    window.removeEventListener('pageshow', schedule);
    window.removeEventListener('online', schedule);
    document.removeEventListener('visibilitychange', schedule);
  };
}

export function hasNewRecurrenceDay(previous: Date | null, sources: RecurrenceSource[], now = new Date()) {
  const zones = new Set(sources.filter(source => !source.stopped_at).map(source => source.recurrence_timezone || undefined));
  for (const zone of zones) {
    if (!previous || calendarDay(previous, zone) !== calendarDay(now, zone)) return true;
  }
  return false;
}

// Only a hint to call the RPC. The database rechecks ownership, dates and
// current status before moving anything, including cards edited in another tab.
export function hasDueBacklog(cards: Card[], now = new Date()) {
  const todayByZone = new Map<string | undefined, string>();
  return cards.some(card => {
    if (card.status !== 'backlog' && card.status !== 'priority_backlog') return false;
    if (!card.due_at && !card.remind_at) return false;
    const zone = card.recurrence_timezone;
    const today = todayByZone.get(zone) ?? calendarDay(now, zone);
    todayByZone.set(zone, today);
    return [card.due_at, card.remind_at].some(date => date && calendarDay(date, zone) <= today);
  });
}
