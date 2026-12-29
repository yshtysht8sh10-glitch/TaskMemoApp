import type { MemoNode, Node, RoutineOutcome } from '../models/node';
import { generateKeyBetween } from 'fractional-indexing';
import { isRepeatRuleDate, isValidRepeatRule, routineCategoryForMemo } from './routine';
import { assertRoutineOutcomesReadable } from './routineOutcomeMerge';

type MigrationOptions = { now: Date; timeZone: 'Asia/Tokyo'; migrationId: string };
export type RoutineTaskMigrationIssue = { routineId: string; originalDate?: string; code: string; preservedRank?: string };
export type RoutineTaskMigrationMapping = { routineId: string; originalDate: string; taskId: string };
type Occurrence = { result?: 'completed' | 'skipped' | 'missed'; changedAt?: Date; dueAt: Date | null };

const calendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
});
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const dateKey = (date: Date) => {
  const parts = calendar.formatToParts(date);
  const part = (type: string) => parts.find(value => value.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
};
function validDateKey(key: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(Date.parse(`${key}T00:00:00Z`)) &&
    new Date(`${key}T00:00:00Z`).toISOString().slice(0, 10) === key;
}
const nextDate = (key: string) => new Date(Date.parse(`${key}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
const instant = (raw: unknown) => typeof raw === 'string' && Number.isFinite(Date.parse(raw)) ? new Date(raw) : null;
const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
function scheduledDue(memo: MemoNode, key: string) {
  if (!memo.dueAt) return new Date(`${key}T23:59:59.999+09:00`);
  const time = clock.format(memo.dueAt);
  return new Date(`${key}T${time}.${String(memo.dueAt.getUTCMilliseconds()).padStart(3, '0')}+09:00`);
}
function ruleMatches(memo: MemoNode, key: string) {
  if (!isValidRepeatRule(memo.repeatRule)) return false;
  const [year, month, day] = key.split('-').map(Number);
  return isRepeatRuleDate(memo.repeatRule, new Date(year, month - 1, day));
}

/** Explicit preflight only. The caller archives the complete source before committing
 * this all-or-nothing result and starts a fresh Undo/Redo stack. No storage is touched. */
export function migrateRoutineTasks(nodes: Node[], options: MigrationOptions) {
  const issues: RoutineTaskMigrationIssue[] = [];
  const warnings: RoutineTaskMigrationIssue[] = [];
  const mapping: RoutineTaskMigrationMapping[] = [];
  const migratedParents = new Map<string, MemoNode>();
  const children: MemoNode[] = [];
  const ids = new Set(nodes.map(node => node.id));
  let lastRootRank = nodes.filter(node => node.parentId === null).map(node => node.sortKey).sort().at(-1) ?? null;
  if (ids.size !== nodes.length || options.timeZone !== 'Asia/Tokyo' || !options.migrationId ||
      !Number.isFinite(options.now.getTime())) {
    return { nodes, mapping, issues: [{ routineId: '', code: 'invalid-migration-input' }], warnings, migrated: false };
  }
  const today = dateKey(options.now);
  for (const memo of nodes) {
    if (memo.type !== 'memo' || memo.nodeRole === 'routineDefinition' || memo.routineId) continue;
    const oldCategory = routineCategoryForMemo(nodes, memo) ?? nodes.find(node => node.type === 'category' &&
      node.id === memo.parentId && node.categoryKind === 'routineRoot' && memo.memoType !== 'idea');
    if (!oldCategory) continue;
    const issue = (code: string, originalDate?: string) => issues.push({ routineId: memo.id, originalDate, code });
    const previousIssues = issues.length;
    const occurrences = new Map<string, Occurrence>();
    const pendingChangedAt = new Map<string, Date>();
    const retained = new Map<string, Date>();
    const override = new Map<string, Date>();
    if (memo.repeatRule && !isValidRepeatRule(memo.repeatRule)) issue('invalid-repeat-rule');
    if (memo.dueAt && (!(memo.dueAt instanceof Date) || !Number.isFinite(memo.dueAt.getTime()))) issue('invalid-definition-due');
    if ([memo.routineHistory, memo.routineOutcomes, memo.routineDueOverrides, memo.routineDeadlineSortKeys]
      .some(value => value !== undefined && !isMap(value))) { issue('invalid-legacy-map'); continue; }
    try { assertRoutineOutcomesReadable(memo.routineOutcomes); }
    catch { issue('invalid-outcome'); continue; }
    const periods = memo.routineLifecycle?.periods ?? [];
    if (memo.routineLifecycle && (!Number.isSafeInteger(memo.routineLifecycle.version) || !Array.isArray(periods))) {
      issue('invalid-lifecycle'); continue;
    }
    for (const period of periods) {
      if (!period || !instant(period.completedAt) || (period.resumedAt !== null && !instant(period.resumedAt)) ||
          (period.resumedAt !== null && Date.parse(period.resumedAt) < Date.parse(period.completedAt)) ||
          !period.retained || typeof period.retained !== 'object' || Array.isArray(period.retained)) {
        issue('invalid-lifecycle'); continue;
      }
      for (const [key, raw] of Object.entries(period.retained)) {
        const due = instant(raw);
        if (!validDateKey(key) || !due || key > today) { issue('invalid-retained', key); continue; }
        if (retained.has(key) && retained.get(key)!.getTime() !== due.getTime()) issue('conflicting-retained', key);
        retained.set(key, due);
      }
    }
    for (const [key, raw] of Object.entries(memo.routineDueOverrides ?? {})) {
      if (!validDateKey(key)) { issue('invalid-override-date', key); continue; }
      if (raw === null) continue;
      const due = instant(raw);
      if (!due) { issue('invalid-override', key); continue; }
      override.set(key, due);
    }
    for (const [key, rank] of Object.entries(memo.routineDeadlineSortKeys ?? {})) {
      if (!validDateKey(key) || typeof rank !== 'string' || !rank) issue('invalid-rank', key);
    }
    const savedKeys = new Set([...Object.keys(memo.routineHistory ?? {}), ...Object.keys(memo.routineOutcomes ?? {})]);
    for (const key of savedKeys) {
      if (!validDateKey(key) || key > today) { issue('invalid-result-date', key); continue; }
      const outcome = memo.routineOutcomes?.[key] as RoutineOutcome | undefined;
      const history = memo.routineHistory?.[key];
      if (history !== undefined && history !== null && !instant(history)) { issue('invalid-history', key); continue; }
      if (key in (memo.routineOutcomes ?? {}) && (!outcome || !['completed', 'skipped', 'missed', 'pending'].includes(outcome.state) ||
          !instant(outcome.changedAt) || !Number.isSafeInteger(outcome.version) || outcome.version < 1)) {
        issue('invalid-outcome', key); continue;
      }
      const state = outcome?.state ?? (history ? 'completed' : 'pending');
      // A cancellation tombstone alone does not prove that a past occurrence is still visible.
      if (state === 'pending') {
        if (outcome) pendingChangedAt.set(key, new Date(outcome.changedAt));
        continue;
      }
      const dueAt = override.get(key) ?? retained.get(key) ?? null;
      if (!dueAt) warnings.push({ routineId: memo.id, originalDate: key, code: 'historical-due-unknown' });
      occurrences.set(key, { result: state, changedAt: instant(outcome?.changedAt ?? history)!, dueAt });
    }
    for (const [key, due] of retained) {
      if (!occurrences.has(key)) occurrences.set(key, { dueAt: override.get(key) ?? due, changedAt: pendingChangedAt.get(key) });
    }
    if (issues.length !== previousIssues) continue;
    if (!memo.deletedAt && !memo.purgedAt && !oldCategory.deletedAt && !oldCategory.purgedAt && isValidRepeatRule(memo.repeatRule)) {
      const first = memo.repeatRule.startsOn;
      if (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`) > 366000 * 86400000) {
        issue('projection-range-too-large');
      } else for (let key = first; key <= today; key = nextDate(key)) {
        if (occurrences.has(key) || !ruleMatches(memo, key)) continue;
        const due = override.get(key) ?? scheduledDue(memo, key);
        const closed = periods.some(period => key >= dateKey(new Date(period.completedAt)) &&
          (!period.resumedAt || key < dateKey(new Date(period.resumedAt)) || due.getTime() < Date.parse(period.resumedAt)));
        if (!closed) occurrences.set(key, { dueAt: due, changedAt: pendingChangedAt.get(key) });
      }
    }
    for (const [key] of override) {
      if (!occurrences.has(key)) issue('override-without-occurrence', key);
    }
    for (const key of Object.keys(memo.routineDeadlineSortKeys ?? {})) {
      // A rank alone is not evidence that an occurrence exists. Preserve it in
      // the migration report (and complete source archive), without creating a task.
      if (!occurrences.has(key)) warnings.push({ routineId: memo.id, originalDate: key,
        code: 'rank-without-occurrence', preservedRank: memo.routineDeadlineSortKeys![key] });
    }
    for (const [key, occurrence] of [...occurrences].sort(([a], [b]) => a.localeCompare(b))) {
      const id = `routine-task:${encodeURIComponent(options.migrationId)}:${encodeURIComponent(memo.id)}:${key}`;
      if (ids.has(id)) { issue('task-id-collision', key); continue; }
      let sortKey: string;
      try { sortKey = generateKeyBetween(lastRootRank, null); }
      catch { issue('invalid-destination-rank', key); continue; }
      lastRootRank = sortKey;
      ids.add(id);
      const child: MemoNode = {
        id, type: 'memo', memoType: 'task', parentId: null, sortKey, title: memo.title, body: memo.body,
        createdAt: memo.createdAt, updatedAt: occurrence.changedAt ?? memo.updatedAt,
        deletedAt: memo.deletedAt ?? oldCategory.deletedAt,
        ...(memo.purgedAt || oldCategory.purgedAt ? { purgedAt: memo.purgedAt ?? oldCategory.purgedAt } : {}),
        ...(memo.deletionBatchId || oldCategory.deletionBatchId ? { deletionBatchId: memo.deletionBatchId ?? oldCategory.deletionBatchId } : {}),
        ...(memo.routineDeadlineSortKeys?.[key] ? { deadlineSortKey: memo.routineDeadlineSortKeys[key] } : {}),
        dueAt: occurrence.dueAt, duePreset: occurrence.dueAt ? 'custom' : 'none',
        status: occurrence.result ? 'completed' : 'active', completedAt: occurrence.result ? occurrence.changedAt ?? null : null,
        routineId: memo.id, routineOriginalDate: key,
        ...(occurrence.result ? { routineResult: occurrence.result } : {}),
      };
      children.push(child);
      mapping.push({ routineId: memo.id, originalDate: key, taskId: id });
    }
    const { routineHistory: _history, routineOutcomes: _outcomes, routineDueOverrides: _overrides,
      routineDeadlineSortKeys: _ranks, routineOccurrenceKey: _occurrence, routineSourceId: _source, ...definition } = memo;
    migratedParents.set(memo.id, { ...definition, nodeRole: 'routineDefinition',
      routineGeneration: { fromDate: nextDate(today), timeZone: 'Asia/Tokyo', folderId: null } });
  }
  if (issues.length) return { nodes, mapping: [], issues, warnings, migrated: false };
  return { nodes: migratedParents.size ? [...nodes.map(node => migratedParents.get(node.id) ?? node), ...children] : nodes,
    mapping, issues, warnings, migrated: migratedParents.size > 0 };
}
