import { generateKeyBetween } from 'fractional-indexing';
import type { MemoNode, Node } from '../models/node';
import { isRepeatRuleDate, isValidRepeatRule, parseLocalDateKey } from './routine';
import { isRoutineDefinitionCompleted } from './routineLifecycle';

const JST = 9 * 60 * 60 * 1000;
export const generationDateKey = (now: Date) => new Date(now.getTime() + JST).toISOString().slice(0, 10);
export function nextGenerationDate(key: string) {
  return new Date(Date.parse(`${key}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
}
export const isGeneratedRoutineDefinition = (node: Node): node is MemoNode => node.type === 'memo' && node.nodeRole === 'routineDefinition';

/** Convert only newly created templates; legacy data requires the explicit batch migration. */
export function prepareRoutineDefinitions(before: Node[], after: Node[], now: Date): Node[] {
  const previous = new Map(before.map(n => [n.id, n]));
  return after.map(node => {
    if (node.type !== 'memo' || node.routineId) return node;
    const old = previous.get(node.id);
    const parent = after.find(n => n.id === node.parentId && n.type === 'category' && n.categoryKind === 'routineRoot');
    if (!old && parent && node.memoType !== 'idea') return { ...node, nodeRole: 'routineDefinition' as const,
      routineGeneration: { fromDate: generationDateKey(now), timeZone: 'Asia/Tokyo' as const, folderId: null } };
    if (isGeneratedRoutineDefinition(node) && old?.type === 'memo' &&
      (JSON.stringify(old.repeatRule) !== JSON.stringify(node.repeatRule) || old.dueAt?.getTime() !== node.dueAt?.getTime() ||
       JSON.stringify(old.routineLifecycle) !== JSON.stringify(node.routineLifecycle))) {
      return { ...node, routineGeneration: { ...node.routineGeneration!, fromDate: nextGenerationDate(generationDateKey(now)) } };
    }
    return node;
  });
}

/** Materialize only missing dates. Tombstones and all result states count as generated. */
export function generateRoutineTasks(nodes: Node[], now = new Date(), createId?: (dateKey: string, routineId: string) => string): Node[] {
  const today = generationDateKey(now);
  let result = nodes;
  const ids = new Set(nodes.map(n => n.id));
  const origins = new Set(nodes.filter((n): n is MemoNode => n.type === 'memo' && !!n.routineId)
    .map(n => JSON.stringify([n.routineId, n.routineOriginalDate])));
  for (const parent of nodes.filter(isGeneratedRoutineDefinition)) {
    if (parent.deletedAt || parent.purgedAt || isRoutineDefinitionCompleted(parent) || !isValidRepeatRule(parent.repeatRule)) continue;
    const config = parent.routineGeneration;
    if (!config || config.timeZone !== 'Asia/Tokyo' || !parseLocalDateKey(config.fromDate)) throw Error('Routine生成設定が不明です。原本を保持しました。');
    if (config.folderId && !nodes.some(n => n.id === config.folderId && n.type === 'category' && !n.deletedAt && !n.purgedAt && !n.categoryKind))
      throw Error('Routineの生成先フォルダを確認してください。');
    let visited = 0;
    for (let key = config.fromDate; key <= today; key = nextGenerationDate(key)) {
      if (++visited > 20000) throw Error('Routine生成対象が多すぎます。切り捨てず停止しました。');
      const tuple = JSON.stringify([parent.id, key]);
      if (origins.has(tuple) || !isRepeatRuleDate(parent.repeatRule, parseLocalDateKey(key)!)) continue;
      // Preserve closed intervals; a resume starts the next generation window.
      if (parent.routineLifecycle?.periods.some(p => key >= generationDateKey(new Date(p.completedAt)) &&
        (!p.resumedAt || key < generationDateKey(new Date(p.resumedAt))))) continue;
      const id = createId?.(key, parent.id) ?? `memo-${now.getTime()}-${globalThis.crypto.randomUUID()}`;
      if (ids.has(id)) throw Error('生成Task IDが重複しています。原本を保持しました。');
      const peers = result.filter(n => n.parentId === config.folderId && !n.deletedAt && !n.purgedAt).map(n => n.sortKey).sort();
      const clock = parent.dueAt ? new Date(parent.dueAt.getTime() + JST).toISOString().slice(11, 23) : '23:59:59.999';
      const child: MemoNode = { id, type: 'memo', memoType: 'task', parentId: config.folderId, sortKey: generateKeyBetween(peers.at(-1) ?? null, null),
        title: parent.title, body: parent.body, createdAt: now, updatedAt: now, deletedAt: null, deletionBatchId: null,
        dueAt: new Date(`${key}T${clock}+09:00`), duePreset: 'custom', status: 'active', completedAt: null, repeatRule: null,
        routineId: parent.id, routineOriginalDate: key };
      if (result === nodes) result = [...nodes];
      result.push(child); ids.add(id); origins.add(tuple);
    }
  }
  return result;
}

export function generatedRoutineGroups(nodes: Node[]) {
  const groups = new Map<string, MemoNode[]>();
  for (const node of nodes) if (node.type === 'memo' && node.routineId && node.routineOriginalDate && !node.deletedAt && !node.purgedAt) {
    const key = JSON.stringify([node.routineId, node.routineOriginalDate]);
    groups.set(key, [...(groups.get(key) ?? []), node]);
  }
  return [...groups.entries()].filter(([, items]) => items.length > 1).map(([key, items]) => {
    const value = (n: MemoNode) => JSON.stringify([n.title, n.body, n.parentId, n.dueAt?.toISOString(), n.duePreset, n.deadlineSortKey, n.status, n.completedAt?.toISOString(), n.routineResult]);
    // Non-destructive display folding only. A changed timestamp is treated as edited/unknown.
    return { key, ids: items.map(n => n.id).sort(), equivalent: items.every(n => n.createdAt.getTime() === n.updatedAt.getTime() && value(n) === value(items[0])) };
  });
}
