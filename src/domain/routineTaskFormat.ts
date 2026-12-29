import { parseLocalDateKey } from './routine';
import type { Node } from '../models/node';

export function hasLegacyRoutineDefinitions(nodes: readonly Node[]) {
  const roots = new Set(nodes.filter(n => n.type === 'category' && n.categoryKind === 'routineRoot').map(n => n.id));
  return nodes.some(n => n.type === 'memo' && n.memoType !== 'idea' && !n.routineId && n.nodeRole !== 'routineDefinition' && roots.has(n.parentId ?? ''));
}

export function hasRoutineTaskFields(value: Record<string, unknown>) {
  return ['nodeRole', 'routineGeneration', 'routineId', 'routineOriginalDate', 'routineResult'].some(k => value[k] !== undefined);
}
export function assertRoutineTaskFields(value: Record<string, unknown>) {
  if (!hasRoutineTaskFields(value)) return;
  const fail = () => { throw Error('新Routine形式が不明または不整合です。原本を保持しました。'); };
  if (value.type !== 'memo' || (value.memoType !== undefined && value.memoType !== 'task') ||
    (value.nodeRole !== undefined && value.nodeRole !== 'routineDefinition')) fail();
  if (value.nodeRole === 'routineDefinition') {
    const g = value.routineGeneration as Record<string, unknown> | undefined;
    if (value.routineId !== undefined || value.routineOriginalDate !== undefined || value.routineResult !== undefined || !g ||
      typeof g.fromDate !== 'string' || !parseLocalDateKey(g.fromDate) || g.timeZone !== 'Asia/Tokyo' ||
      (g.folderId !== null && typeof g.folderId !== 'string') || Object.keys(g).some(k => !['fromDate', 'timeZone', 'folderId'].includes(k))) fail();
  } else if (typeof value.routineId !== 'string' || !value.routineId || typeof value.routineOriginalDate !== 'string' ||
    !parseLocalDateKey(value.routineOriginalDate) || value.routineGeneration !== undefined || value.repeatRule != null ||
    (value.routineResult !== undefined && (!['completed', 'skipped', 'missed'].includes(value.routineResult as string) || value.status !== 'completed'))) fail();
}
