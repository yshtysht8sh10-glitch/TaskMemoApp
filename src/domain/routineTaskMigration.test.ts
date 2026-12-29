import { expect, it } from 'vitest';
import type { MemoNode, Node } from '../models/node';
import { migrateRoutineTasks } from './routineTaskMigration';

const now = new Date('2026-12-29T15:30:00.000Z');
const root: Node = { id: 'root', type: 'category', categoryKind: 'routineRoot', parentId: null, title: 'Routine',
  sortKey: 'a0', createdAt: now, updatedAt: now, deletedAt: null };
const routine: MemoNode = { id: 'r', type: 'memo', parentId: 'root', title: 'same', body: 'keep', sortKey: 'a1',
  createdAt: now, updatedAt: now, deletedAt: null, dueAt: new Date('2026-12-27T11:00:00Z'), duePreset: 'custom',
  status: 'active', completedAt: null, repeatRule: { frequency: 'day', interval: 1, startsOn: '2026-12-27' } };
const options = { now, timeZone: 'Asia/Tokyo' as const, migrationId: 'migration-1' };

it('archives unmatched legacy ranks without inventing occurrences or losing real occurrence ranks', () => {
  const old: MemoNode = { ...routine, routineDeadlineSortKeys: {
    '2026-11-17': 'a3', '2026-11-19': 'a4', '2026-12-29': 'a5',
  } };
  const source = [root, old], raw = JSON.stringify(source);
  const result = migrateRoutineTasks(source, options);
  expect(result.issues).toEqual([]);
  expect(result.migrated).toBe(true);
  expect(result.warnings).toEqual([
    { routineId: 'r', originalDate: '2026-11-17', code: 'rank-without-occurrence', preservedRank: 'a3' },
    { routineId: 'r', originalDate: '2026-11-19', code: 'rank-without-occurrence', preservedRank: 'a4' },
  ]);
  expect(result.mapping.some(row => row.originalDate.startsWith('2026-11'))).toBe(false);
  expect((result.nodes.find(node => node.type === 'memo' && node.routineOriginalDate === '2026-12-29') as MemoNode).deadlineSortKey).toBe('a5');
  expect(JSON.stringify(source)).toBe(raw);
  expect(migrateRoutineTasks(source, options)).toEqual(result);
});

it('still rejects malformed unmatched ranks instead of treating corruption as archival data', () => {
  const source = [root, { ...routine, routineDeadlineSortKeys: { '2026-11-17': '' } }];
  const result = migrateRoutineTasks(source, options);
  expect(result.issues).toContainEqual({ routineId: 'r', originalDate: '2026-11-17', code: 'invalid-rank' });
  expect(result.nodes).toBe(source);
  expect(result.migrated).toBe(false);
  expect(result.mapping).toEqual([]);
});

it('migrates saved results and pending projections once, preserves input and ordinary nodes, and is idempotent', () => {
  const ordinary: MemoNode = { ...routine, id: 'ordinary', parentId: null };
  const old: MemoNode = { ...routine, routineHistory: { '2026-12-27': '2026-12-28T01:00:00Z' },
    routineOutcomes: { '2026-12-28': { state: 'skipped', changedAt: '2026-12-28T12:00:00Z', version: 2 } },
    routineDueOverrides: { '2026-12-29': '2026-12-31T01:00:00Z' }, routineDeadlineSortKeys: { '2026-12-29': 'Zz' } };
  const input = [root, old, ordinary], before = JSON.stringify(input);
  const result = migrateRoutineTasks(input, options);
  expect(result.issues).toEqual([]); expect(result.migrated).toBe(true);
  const children = result.nodes.filter(n => n.type === 'memo' && n.routineId === 'r') as MemoNode[];
  expect(children.map(n => n.routineOriginalDate)).toEqual(['2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30']);
  expect(children[0].routineResult).toBe('completed'); expect(children[0].completedAt).toEqual(new Date('2026-12-28T01:00:00Z'));
  expect(children[1].routineResult).toBe('skipped'); expect(children[2].dueAt).toEqual(new Date('2026-12-31T01:00:00Z'));
  expect(children[2].deadlineSortKey).toBe('Zz'); expect(children[3].dueAt).toEqual(new Date('2026-12-30T11:00:00Z'));
  expect(result.nodes.find(n => n.id === 'ordinary')).toBe(ordinary); expect(JSON.stringify(input)).toBe(before);
  const rootRanks = result.nodes.filter(n => n.parentId === null).map(n => n.sortKey);
  expect(new Set(rootRanks).size).toBe(rootRanks.length);
  expect(migrateRoutineTasks(result.nodes, options).nodes).toEqual(result.nodes);
});

it('keeps a deleted closed Routine retained occurrence and result dates from old rules', () => {
  const old: MemoNode = { ...routine, deletedAt: now, repeatRule: { frequency: 'week', interval: 1, startsOn: '2026-12-29' },
    routineHistory: { '2026-11-01': '2026-11-01T12:00:00Z' },
    routineLifecycle: { version: 1, periods: [{ completedAt: '2026-12-28T12:00:00Z', resumedAt: null,
      retained: { '2026-12-27': '2026-12-27T14:00:00Z' } }] } };
  const result = migrateRoutineTasks([root, old], options);
  expect(result.issues).toEqual([]);
  const children = result.nodes.filter(n => n.type === 'memo' && n.routineId === 'r') as MemoNode[];
  expect(children.map(n => n.routineOriginalDate)).toEqual(['2026-11-01', '2026-12-27']);
  expect(children[0].dueAt).toBeNull(); expect(children[1].dueAt).toEqual(new Date('2026-12-27T14:00:00Z'));
  expect(children.every(n => n.deletedAt === now)).toBe(true);
});

it.each(['invalid-date', 'unknown-result', 'invalid-override', 'collision'])('fails closed on %s without changing originals', kind => {
  const old = { ...routine };
  if (kind === 'invalid-date') old.routineHistory = { '2026-02-30': '2026-03-01T00:00:00Z' };
  if (kind === 'unknown-result') old.routineOutcomes = { '2026-12-28': { state: 'future', changedAt: now.toISOString(), version: 1 } } as never;
  if (kind === 'invalid-override') old.routineDueOverrides = { '2026-12-28': 'broken' };
  const input: Node[] = [root, old];
  if (kind === 'collision') {
    const generated = migrateRoutineTasks(input, options).mapping[0].taskId;
    input.push({ ...routine, id: generated, parentId: null });
  }
  const result = migrateRoutineTasks(input, options);
  expect(result.issues.length).toBeGreaterThan(0); expect(result.nodes).toBe(input); expect(result.migrated).toBe(false);
});

it('retains a pending cancellation without reviving old completion, and drops retired parent maps', () => {
  const old: MemoNode = { ...routine, routineHistory: { '2026-12-28': '2026-12-28T00:00:00Z' },
    routineOutcomes: { '2026-12-28': { state: 'pending', changedAt: '2026-12-29T00:00:00Z', version: 2 } } };
  const result = migrateRoutineTasks([root, old], options);
  expect(result.issues).toEqual([]);
  const child = result.nodes.find(n => n.type === 'memo' && n.routineOriginalDate === '2026-12-28') as MemoNode;
  expect(child.status).toBe('active'); expect(child.completedAt).toBeNull(); expect(child.routineResult).toBeUndefined();
  expect(child.updatedAt).toEqual(new Date('2026-12-29T00:00:00Z'));
  const parent = result.nodes.find(n => n.id === 'r') as MemoNode;
  expect(parent.nodeRole).toBe('routineDefinition'); expect(parent.routineHistory).toBeUndefined();
  expect(parent.routineOutcomes).toBeUndefined(); expect(parent.routineGeneration?.fromDate).toBe('2026-12-31');
});

it('fails closed on null legacy maps and preserves saved retained rows under a deleted root', () => {
  const invalid = { ...routine, routineHistory: null } as unknown as MemoNode;
  const source = [root, invalid];
  expect(migrateRoutineTasks(source, options).nodes).toBe(source);
  expect(migrateRoutineTasks(source, options).issues[0].code).toBe('invalid-legacy-map');
  const deletedRoot = { ...root, deletedAt: now };
  const old = { ...routine, deletedAt: now, routineHistory: { '2026-12-27': '2026-12-27T12:00:00Z' } };
  const result = migrateRoutineTasks([deletedRoot, old], options);
  expect(result.issues).toEqual([]); expect(result.mapping).toHaveLength(1);
  expect(result.nodes.find(n => n.id === result.mapping[0].taskId)?.deletedAt).toBe(now);
});
