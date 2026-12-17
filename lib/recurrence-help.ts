export function recurrenceHelp(stack: boolean, frequency: string, weekdays: number[]) {
  if (stack) return 'Keep the calendar schedule. Each missed occurrence stays as a separate card.';
  if (!frequency) return 'Keep one pending card.';
  if (frequency === 'every_n_days' || (frequency === 'weekly' && !weekdays.length)) {
    return 'Keep one pending card. The next repeat waits the full interval after completion or cancellation.';
  }
  return 'Keep one pending card on schedule. When the next date arrives, the unfinished card moves to Canceled and a new card takes its place.';
}
