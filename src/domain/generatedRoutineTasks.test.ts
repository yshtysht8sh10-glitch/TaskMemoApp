import { describe, expect, it } from 'vitest';
import type { MemoNode, Node } from '../models/node';
import { generateRoutineTasks, generatedRoutineGroups, prepareRoutineDefinitions } from './generatedRoutineTasks';
import { completeMemo, restoreMemo, hardDeleteNode, updateNode } from './nodeOperations';
import { moveMemoInDeadlineList } from './deadlineView';
import { createNodeHistory, commitNodeHistory, undoNodeHistory, redoNodeHistory } from './nodeHistory';
import { setRoutineResult } from './routine';

const now = new Date('2026-12-29T01:00:00.000Z');
const memo = (id: string, extra: Partial<MemoNode> = {}): MemoNode => ({ id, type: 'memo', memoType: 'task', parentId: null, sortKey: 'a0', title: '筋トレ', body: '', createdAt: now, updatedAt: now, deletedAt: null, dueAt: new Date('2026-12-28T12:00:00Z'), duePreset: 'custom', status: 'active', completedAt: null, ...extra });
const parent = () => memo('parent', { parentId: 'system-routine', nodeRole: 'routineDefinition', repeatRule: { frequency: 'day', interval: 1, startsOn: '2026-12-28' }, routineGeneration: { fromDate: '2026-12-28', timeZone: 'Asia/Tokyo', folderId: null } });
const root: Node = { id: 'system-routine', type: 'category', categoryKind: 'routineRoot', parentId: null, sortKey: 'a0', title: 'Routine', createdAt: now, updatedAt: now, deletedAt: null };
const generated = () => generateRoutineTasks([root, parent()], now, key => `child-${key}`);

describe('generated Routine ordinary tasks', () => {
  it.each(['missed', 'skipped'] as const)('preserves %s when the editor supplies unchanged completed status during body/deadline edits', result => {
    const task = memo('closed', { routineId: 'parent', routineOriginalDate: '2026-12-28', status: 'completed', routineResult: result, completedAt: now });
    const edited = updateNode([task], task.id, { status: 'completed', body: 'edited', dueAt: new Date('2026-12-30T12:00:00Z') }, now)[0] as MemoNode;
    expect(edited.routineResult).toBe(result);
  });
  it('keeps ordinary tasks unchanged and creates stable-origin ordinary children, never a child-ID list', () => {
    const normal = memo('ordinary'); const source = [root, parent(), normal];
    const after = generateRoutineTasks(source, now, key => `child-${key}`);
    expect(after.find(n => n.id === normal.id)).toBe(normal);
    const children = after.filter((n): n is MemoNode => n.type === 'memo' && !!n.routineId);
    expect(children.map(n => n.routineOriginalDate)).toEqual(['2026-12-28', '2026-12-29']);
    expect(children.every(n => n.parentId === null && n.repeatRule === null && n.routineId === 'parent')).toBe(true);
    expect(children[0].dueAt?.toISOString()).toBe('2026-12-28T12:00:00.000Z');
    expect(after.find(n => n.id === 'parent')).toBe(source[1]);
    expect(generateRoutineTasks(after, now)).toBe(after);
  });
  it('moves an overdue child like an ordinary task, preserves origin, and coexists with tomorrow occurrence', () => {
    const nodes = generated();
    const id = 'child-2026-12-28';
    const after = moveMemoInDeadlineList(nodes, id, 'tomorrow', undefined, now);
    const child = after.find(n => n.id === id) as MemoNode;
    expect(child.dueAt!.getDate()).toBe(30);
    expect(child.routineOriginalDate).toBe('2026-12-28');
    expect(after.find(n => n.id === 'parent')).toEqual(nodes.find(n => n.id === 'parent'));
    expect(after.some(n => n.id === 'child-2026-12-29')).toBe(true);
  });
  it('never regenerates soft-deleted, purged, or finalized children', () => {
    let nodes = generated();
    nodes = hardDeleteNode(nodes, 'child-2026-12-28', now);
    nodes = completeMemo(nodes, 'child-2026-12-29', now);
    expect(generateRoutineTasks(nodes, now)).toBe(nodes);
  });
  it('keeps duplicate originals, flags differences, and folds only equal unedited values', () => {
    const a = memo('a', { routineId: 'parent', routineOriginalDate: '2026-12-28' });
    const b = { ...a, id: 'b' };
    expect(generatedRoutineGroups([a, b])[0]).toMatchObject({ equivalent: true, ids: ['a', 'b'] });
    expect(generatedRoutineGroups([a, { ...b, body: 'edited' }])[0].equivalent).toBe(false);
    expect(generatedRoutineGroups([{ ...a, deadlineSortKey: 'a0' }, { ...b, deadlineSortKey: 'a1' }])[0].equivalent).toBe(false);
    expect(a.deletedAt).toBeNull();
  });
  it('selects missed/skip and cancellation on the original child, then normal completion clears stale outcome', () => {
    let nodes = generated();
    const date = new Date(2026, 11, 28);
    nodes = setRoutineResult(nodes, 'parent', date, 'missed', now);
    expect(nodes.find(n => n.id === 'child-2026-12-28')).toMatchObject({ status: 'completed', routineResult: 'missed' });
    nodes = restoreMemo(nodes, 'child-2026-12-28', now);
    expect(nodes.find(n => n.id === 'child-2026-12-28')).toMatchObject({ status: 'active', routineResult: undefined });
    nodes = completeMemo(nodes, 'child-2026-12-28', now);
    expect(nodes.find(n => n.id === 'child-2026-12-28')).toMatchObject({ status: 'completed', routineResult: 'completed' });
  });
  it('uses ordinary Undo/Redo for both due date and rank without changing origin', () => {
    const source = generated();
    const moved = moveMemoInDeadlineList(source, 'child-2026-12-28', 'tomorrow', undefined, now);
    let history = commitNodeHistory(createNodeHistory(source), 'move', () => moved);
    history = undoNodeHistory(history, now);
    expect((history.nodes.find(n => n.id === 'child-2026-12-28') as MemoNode).dueAt).toEqual((source.find(n => n.id === 'child-2026-12-28') as MemoNode).dueAt);
    history = redoNodeHistory(history, now);
    expect(history.nodes.find(n => n.id === 'child-2026-12-28')).toMatchObject({ routineOriginalDate: '2026-12-28' });
  });
  it('applies new rules only going forward and never rewrites existing children', () => {
    const source = generated();
    const changed = source.map(n => n.id === 'parent' ? { ...n, repeatRule: { frequency: 'week', interval: 1, startsOn: '2026-12-29' } } as MemoNode : n);
    const prepared = prepareRoutineDefinitions(source, changed, now);
    expect((prepared.find(n => n.id === 'parent') as MemoNode).routineGeneration?.fromDate).toBe('2026-12-30');
    expect(prepared.find(n => n.id === 'child-2026-12-28')).toBe(source.find(n => n.id === 'child-2026-12-28'));
  });
});
