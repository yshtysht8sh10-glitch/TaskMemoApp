import type { MemoNode, Node } from '../models/node';
import { localDateKey, missedRoutineOccurrences, parseLocalDateKey, routineHistoryDays } from '../domain/routine';

/** Read-only editor projection; recurrence generation and stored results stay unchanged. */
export function routineHistoryRows(nodes: Node[], memo: MemoNode, now = new Date(), count = 7) {
  if (memo.nodeRole === 'routineDefinition') {
    const days = new Map<string, { key: string; date: Date; completed: boolean; outcome: 'completed' | 'skipped' | 'missed' | 'pending'; duplicateCount?: number }>();
    for (const child of nodes) if (child.type === 'memo' && child.routineId === memo.id && child.routineOriginalDate && !child.deletedAt && !child.purgedAt) {
      const date = parseLocalDateKey(child.routineOriginalDate);
      if (!date || child.routineOriginalDate > localDateKey(now)) continue;
      const outcome = child.status === 'completed' ? child.routineResult ?? 'completed' : 'pending';
      // Duplicate dates remain visible as one date but actions require a unique child.
      const previous = days.get(child.routineOriginalDate);
      if (previous) previous.duplicateCount = (previous.duplicateCount ?? 1) + 1;
      else days.set(child.routineOriginalDate, { key: child.routineOriginalDate, date, completed: outcome === 'completed', outcome });
    }
    return [...days.values()].sort((a, b) => b.key.localeCompare(a.key)).slice(0, Math.max(0, count));
  }
  const days = new Map(routineHistoryDays(memo, now, Infinity).map(day => [day.key, day]));
  if (memo.status === 'active' && memo.memoType !== 'idea') {
    // Use the exact same overdue occurrences as the deadline list, not a new rule expansion.
    for (const occurrence of missedRoutineOccurrences(nodes, memo, now)) {
      const key = occurrence.routineOccurrenceKey!, date = parseLocalDateKey(key);
      if (date && !days.has(key)) days.set(key, { key, date, completed: false, outcome: 'pending' });
    }
  }
  return [...days.values()].sort((a, b) => b.key.localeCompare(a.key)).slice(0, Math.max(0, count));
}
