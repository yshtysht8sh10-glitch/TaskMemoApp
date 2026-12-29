import { expect, it } from 'vitest';
import type { MemoNode } from '../models/node';
import { serializeNodeBackup, parseNodeBackup } from './nodeBackup';
import { assertRoutineTaskFields } from '../domain/routineTaskFormat';
import { nodeFromV2Value, nodeToV2Value } from '../sync/nodeV2Codec';
const now = new Date('2026-12-28T00:00:00.000Z');
const child: MemoNode = { id: 'child', type: 'memo', memoType: 'task', parentId: null, sortKey: 'a0', title: 'test', body: '', createdAt: now, updatedAt: now,
  deletedAt: now, purgedAt: now, dueAt: null, duePreset: 'none', status: 'completed', completedAt: now, repeatRule: null,
  routineId: 'parent', routineOriginalDate: '2026-12-28', routineResult: 'missed' };
it('uses a new explicit backup format and retains child provenance, result and deletion across restore', () => {
  const raw = serializeNodeBackup([child]);
  expect(JSON.parse(raw)).toMatchObject({ schemaVersion: 6, dataVersion: 4 });
  expect(parseNodeBackup(raw)).toEqual([child]);
});
it('rejects unknown outcomes, malformed origins and mismatched format without discarding raw', () => {
  for (const patch of [{ routineOriginalDate: '2026-02-30' }, { routineResult: 'future' }, { routineId: undefined }, { status: 'active' }])
    expect(() => assertRoutineTaskFields({ ...child, ...patch })).toThrow();
  const backup = JSON.parse(serializeNodeBackup([child]));
  backup.schemaVersion = 5; backup.dataVersion = 3;
  expect(() => parseNodeBackup(JSON.stringify(backup))).toThrow();
});
it('rejects Idea provenance in both codec and backup without silently hiding the task', () => {
  const ideaChild = { ...child, memoType: 'idea' as const };
  expect(() => nodeFromV2Value(nodeToV2Value(ideaChild))).toThrow();
  expect(() => parseNodeBackup(serializeNodeBackup([ideaChild]))).toThrow();
});
