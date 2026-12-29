import { beforeEach, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { MemoNode, Node } from '../models/node';
import { completeMemo, hardDeleteNode, updateNode } from '../domain/nodeOperations';
import { moveMemoInDeadlineList } from '../domain/deadlineView';
import { clearRoutineResult, parseLocalDateKey, setRoutineResult } from '../domain/routine';
import { IndexedDbTaskMemoApplicationJournal as Journal } from './indexedDbApplicationStorage';
import { TaskMemoV2ApplicationStore as Store } from './taskMemoApplicationStore';
import { TaskMemoV2SyncController as Controller } from './taskMemoV2SyncController';
import { InMemoryRevisionServer } from './revisionModel';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async () => null, setItem: () => { throw Error('legacy write forbidden'); }, removeItem: () => { throw Error('legacy delete forbidden'); },
} }));
const at = new Date('2026-12-29T01:00:00.000Z');
const root: Node = { id: 'system-routine', type: 'category', categoryKind: 'routineRoot', parentId: null, sortKey: 'a0',
  title: 'Routine', createdAt: at, updatedAt: at, deletedAt: null };
const definition: MemoNode = { id: 'template', type: 'memo', memoType: 'task', nodeRole: 'routineDefinition', parentId: root.id,
  sortKey: 'a0', title: 'Generated task', body: 'original body', createdAt: at, updatedAt: at, deletedAt: null,
  dueAt: new Date('2026-12-28T12:00:00.000Z'), duePreset: 'custom', status: 'active', completedAt: null,
  repeatRule: { frequency: 'day', interval: 1, startsOn: '2026-12-28' },
  routineGeneration: { fromDate: '2026-12-28', timeZone: 'Asia/Tokyo', folderId: null } };
const seeds = [root, definition];
let factory: IDBFactory;
beforeEach(() => { factory = new IDBFactory(); });
const children = (store: Store) => store.nodes.filter((n): n is MemoNode => n.type === 'memo' && !!n.routineId);
const childFor = (store: Store, key = '2026-12-28') => children(store).find(n => n.routineOriginalDate === key)!;
async function setup() {
  const p = await Journal.openVersion4('synthetic/generated', factory);
  const store = await Store.open(p, seeds, { deviceId: 'generated-device', dataVersion: 4, now: () => at });
  await store.command('materialize', 'update', nodes => nodes, { recordHistory: false });
  return { p, store };
}

it('materializes missing children as durable create operations without inserting generation into user History', async () => {
  const { p, store } = await setup();
  expect(children(store).map(n => n.routineOriginalDate).sort()).toEqual(['2026-12-28', '2026-12-29']);
  expect(store.outbox).toHaveLength(2); expect(store.outbox.every(op => op.type === 'create' && op.targetNodeId !== definition.id)).toBe(true);
  expect(store.historyDepths).toEqual({ past: 0, future: 0 });
  const raw = await p.loadCommitted(); await store.command('materialize again', 'update', nodes => nodes);
  expect(await p.loadCommitted()).toBe(raw); expect(store.outbox).toHaveLength(2);
});

it('moves and completes the same child through ordinary commands and preserves its immutable origin through Undo/Redo', async () => {
  const { store } = await setup(), child = childFor(store), parent = store.versionedNode(definition.id);
  const origin = { id: child.id, routineId: child.routineId, routineOriginalDate: child.routineOriginalDate };
  await store.command('defer', 'update', nodes => moveMemoInDeadlineList(nodes, child.id, 'tomorrow', undefined, at));
  const deferred = childFor(store); expect(deferred).toMatchObject(origin); expect(deferred.dueAt?.getTime()).not.toBe(child.dueAt?.getTime());
  await store.undo(new Date(at.getTime() + 1)); expect(childFor(store).dueAt).toEqual(child.dueAt);
  await store.redo(new Date(at.getTime() + 2)); expect(childFor(store).dueAt).toEqual(deferred.dueAt);
  await store.command('complete', 'update', nodes => completeMemo(nodes, child.id, at));
  expect(childFor(store)).toMatchObject({ ...origin, status: 'completed', routineResult: 'completed' });
  await store.undo(new Date(at.getTime() + 3)); expect(childFor(store)).toMatchObject({ ...origin, status: 'active' });
  await store.redo(new Date(at.getTime() + 4)); expect(childFor(store)).toMatchObject({ ...origin, status: 'completed', routineResult: 'completed' });
  expect(store.versionedNode(definition.id)).toEqual(parent);
  expect(children(store)).toHaveLength(2);
});

it.each(['completed', 'skipped', 'missed'] as const)('persists %s and cancellation against the original child without changing another occurrence', async outcome => {
  const { p, store } = await setup(), child = childFor(store), other = childFor(store, '2026-12-29');
  const date = parseLocalDateKey(child.routineOriginalDate!)!;
  await store.command(outcome, 'update', nodes => setRoutineResult(nodes, definition.id, date, outcome, at));
  expect(childFor(store)).toMatchObject({ id: child.id, status: 'completed', routineResult: outcome });
  expect(childFor(store, '2026-12-29')).toEqual(other);
  await store.command('cancel result', 'update', nodes => clearRoutineResult(nodes, definition.id, date, at));
  expect(childFor(store)).toMatchObject({ id: child.id, status: 'active', completedAt: null });
  expect(childFor(store).routineResult).toBeUndefined();
  await store.undo(new Date(at.getTime() + 1)); expect(childFor(store).routineResult).toBe(outcome);
  await store.redo(new Date(at.getTime() + 2)); expect(childFor(store).routineResult).toBeUndefined();
  const restored = await Store.open(p, [], { deviceId: 'ignored', dataVersion: 4 });
  expect(childFor(restored)).toEqual(childFor(store)); expect(restored.outbox).toEqual(store.outbox);
});

it('changes the parent rule only for future generation and keeps all current children byte-equivalent', async () => {
  const { store } = await setup(), before = children(store).map(n => store.versionedNode(n.id));
  await store.command('parent cycle', 'update', nodes => updateNode(nodes, definition.id, {
    repeatRule: { frequency: 'week', interval: 1, startsOn: '2026-12-29' }, body: 'new template body',
  }, at));
  expect((store.nodes.find(n => n.id === definition.id) as MemoNode).routineGeneration?.fromDate).toBe('2026-12-30');
  expect(children(store).map(n => store.versionedNode(n.id))).toEqual(before);
  await store.command('do not refill old dates', 'update', nodes => nodes);
  expect(children(store)).toHaveLength(2);
});

it('keeps pending raw, memory, History and Outbox after quota failure and blocks later sync', async () => {
  const { p, store } = await setup(), before = await p.loadCommitted(), nodes = store.nodes, outbox = store.outbox, history = store.historyDepths;
  const fail = vi.spyOn(p, 'writeAtomic').mockRejectedValueOnce(new DOMException('quota', 'QuotaExceededError'));
  try { await expect(store.command('failed edit', 'update', value => updateNode(value, childFor(store).id, { title: 'must not commit' }, at))).rejects.toThrow(); }
  finally { fail.mockRestore(); }
  expect(await p.loadCommitted()).toBe(before); expect(await p.loadJournal()).toBeNull();
  expect(store.nodes).toEqual(nodes); expect(store.outbox).toEqual(outbox); expect(store.historyDepths).toEqual(history);
  expect(store.protectionError).not.toBeNull();
  await expect(store.command('later edit', 'update', value => completeMemo(value, childFor(store).id, at))).rejects.toThrow();
  const connect = vi.fn(), upload = vi.fn(); const controller = new Controller(store, { connect, upload, dataVersion: 4 });
  await controller.start(); expect(connect).not.toHaveBeenCalled(); expect(upload).not.toHaveBeenCalled();
});

it('preserves a stale writer and all its operations when another store wins raw CAS', async () => {
  const { p, store } = await setup(), stale = await Store.open(p, [], { deviceId: 'ignored', dataVersion: 4, now: () => at });
  const before = stale.nodes, staleOutbox = stale.outbox, child = childFor(store);
  await store.command('winner', 'update', nodes => updateNode(nodes, child.id, { title: 'winning edit' }, at));
  const winningRaw = await p.loadCommitted();
  await expect(stale.command('stale', 'update', nodes => completeMemo(nodes, child.id, at))).rejects.toThrow();
  expect(await p.loadCommitted()).toBe(winningRaw); expect(stale.nodes).toEqual(before); expect(stale.outbox).toEqual(staleOutbox);
  expect(stale.historyDepths).toEqual({ past: 0, future: 0 }); expect(stale.protectionError).not.toBeNull();
});

it('does not regenerate a purged occurrence after JSON persistence and restart', async () => {
  const { p, store } = await setup(), child = childFor(store);
  await store.command('purge child', 'purge', nodes => hardDeleteNode(nodes, child.id, at));
  const before = (await p.loadCommitted())!;
  expect(JSON.parse(JSON.stringify(JSON.parse(before)))).toEqual(JSON.parse(before));
  const restarted = await Store.open(p, [], { deviceId: 'ignored', dataVersion: 4, now: () => at });
  await restarted.command('generate after restart', 'update', nodes => nodes, { recordHistory: false });
  expect(await p.loadCommitted()).toBe(before);
  expect(children(restarted).filter(n => n.routineOriginalDate === child.routineOriginalDate)).toHaveLength(1);
  expect(childFor(restarted).purgedAt).toEqual(at);
});

it('merges ordinary Cloud operation records into a peer without changing origin or adding peer History', async () => {
  const { store } = await setup(), server = new InMemoryRevisionServer();
  const peerPersistence = await Journal.openVersion4('synthetic/peer', new IDBFactory());
  const peer = await Store.open(peerPersistence, seeds, { deviceId: 'peer', dataVersion: 4, now: () => at });
  const flush = async () => {
    for (const operation of store.outbox) {
      const ack = server.apply(operation); await store.acknowledge(operation.opId, ack.record); await peer.receive(ack.record!);
    }
  };
  await flush();
  const child = childFor(store), origin = { id: child.id, routineId: child.routineId, routineOriginalDate: child.routineOriginalDate };
  await store.command('defer', 'update', nodes => moveMemoInDeadlineList(nodes, child.id, 'tomorrow', undefined, at));
  await store.command('complete', 'update', nodes => completeMemo(nodes, child.id, at)); await flush();
  expect(peer.nodes.find(n => n.id === child.id)).toMatchObject({ ...origin, status: 'completed', routineResult: 'completed' });
  expect(childFor(peer).dueAt).toEqual(childFor(store).dueAt);
  expect(peer.outbox).toEqual([]); expect(peer.historyDepths).toEqual({ past: 0, future: 0 });
  expect(peer.versionedNode(definition.id)).toEqual(store.versionedNode(definition.id));
});

it('rejects Ver4 payload commands in a Ver3 scope before changing its original state', async () => {
  const p = await Journal.openVersion3('synthetic/old-three', { nodes: [] }, new IDBFactory());
  const store = await Store.open(p, [root], { deviceId: 'old-three', dataVersion: 3, now: () => at });
  const before = await p.loadCommitted();
  await expect(store.command('new definition', 'create', nodes => [...nodes, definition])).rejects.toThrow(/Ver4/);
  expect(await p.loadCommitted()).toBe(before); expect(store.outbox).toEqual([]); expect(store.nodes).toEqual([root]);
});
