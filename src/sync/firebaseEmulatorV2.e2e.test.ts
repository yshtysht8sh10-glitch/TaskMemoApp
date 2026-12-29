import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { collection, getDocs, doc, getDoc, runTransaction, setDoc, Timestamp, type Firestore } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateNKeysBetween } from 'fractional-indexing';

import { createNode, hardDeleteNode, updateNode } from "../domain/nodeOperations";
import { deadlineGroups, moveMemoInDeadlineList } from '../domain/deadlineView';
import type { Node, MemoNode } from "../models/node";
import type { ApplicationJournalPersistence } from "./applicationStore";
import { createFirebaseSyncAdapter } from "./firebaseSyncAdapter";
import { TaskMemoV2ApplicationStore } from "./taskMemoApplicationStore";
import { TaskMemoV2SyncController } from "./taskMemoV2SyncController";
import { nodeToV2Value } from './nodeV2Codec';
import { runSyncSelfRepair } from "./syncSelfRepair";
import { IDBFactory } from 'fake-indexeddb';
import { IndexedDbTaskMemoApplicationJournal } from "./indexedDbApplicationStorage";
import { beginSelfRepairDiagnostics, finishSelfRepairDiagnostics, getSelfRepairDiagnostics } from "./selfRepairDiagnostics";
import { applyRevisionOperation } from "./revisionModel";
import type { SyncOperation } from "./types";
import { skipRoutineOccurrence, clearRoutineSkip, completeRoutineOccurrence, setRoutineResult, clearRoutineResult } from '../domain/routine';
import { completionHistoryGroups } from '../domain/completionHistory';
import { completeRoutineDefinition, resumeRoutineDefinition, isRoutineDefinitionCompleted } from '../domain/routineLifecycle';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null } }));

const enabled = process.env.TASKMEMO_EMULATOR_E2E === "1";
const waitFor = async (predicate: () => boolean, timeout = 5_000) => {
  const started = Date.now();
  while (!predicate()) { if (Date.now() - started > timeout) throw new Error("condition timeout"); await new Promise((resolveWait) => setTimeout(resolveWait, 20)); }
};
class MemoryPersistence implements ApplicationJournalPersistence { committed: string | null = null; journal: string | null = null; loadCommitted = async () => this.committed; loadJournal = async () => this.journal; writeJournal = async (v: string) => { this.journal = v; }; writeCommitted = async (v: string) => { this.committed = v; }; clearJournal = async () => { this.journal = null; }; }
const now = (second: number) => new Date(`2026-09-18T00:00:${String(second).padStart(2, "0")}.000Z`);

describe.runIf(enabled)("V2 Firestore Emulator", () => {
  let environment: RulesTestEnvironment;
  beforeAll(async () => {
    environment = await initializeTestEnvironment({ projectId: "demo-taskmemo-v2", firestore: { host: "127.0.0.1", port: 8180 } });
  });
  const v2Gate = { schemaVersion: 1, minimumSyncProtocol: 2, v1WritesAllowed: false, v2Enabled: true };
  beforeEach(async () => {
    await environment.clearFirestore();
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), "syncControl/current"), { schemaVersion: 1, writesEnabled: true });
      for (const uid of ["owner", "same-user", "purge-user"])
        await setDoc(doc(context.firestore(), `users/${uid}/syncMetadataV2/compatibility`), v2Gate);
    });
  });
  afterAll(async () => environment.cleanup());

  it('Ver4 ordinary Routine children sync deadline/results; cached Ver3 writes are rejected', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'users/owner/syncMetadataV2/compatibility'), { ...v2Gate, minimumSyncProtocol: 4 });
    });
    class AtomicMemory extends MemoryPersistence {
      writeAtomic = async (expected: string | null, value: string) => { expect(this.committed).toBe(expected); this.committed = value; this.journal = null; };
    }
    const at = new Date('2026-12-29T00:00:00Z');
    const child = { ...createNode([], 'memo', { parentId: null, title: 'generated', dueAt: at }, at, 'child')[0],
      routineId: 'definition', routineOriginalDate: '2026-12-28' } as MemoNode;
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const a = await TaskMemoV2ApplicationStore.open(new AtomicMemory(), [child], { deviceId: 'generated-a', dataVersion: 4, bootstrapInitialNodes: true, now: () => at });
    const b = await TaskMemoV2ApplicationStore.open(new AtomicMemory(), [], { deviceId: 'generated-b', dataVersion: 4, bootstrapInitialNodes: false, now: () => at });
    const adapterA = createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true });
    const ca = new TaskMemoV2SyncController(a, adapterA);
    const cb = new TaskMemoV2SyncController(b, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
    try {
      await ca.start(); await ca.flush(); await cb.start();
      await waitFor(() => b.nodes.some(n => n.id === 'child'));
      await a.command('move', 'update', nodes => updateNode(nodes, 'child', { dueAt: new Date('2026-12-30T12:00:00Z') }, at));
      await a.command('missed', 'complete', nodes => setRoutineResult(nodes, 'child', new Date(2026, 11, 28), 'missed', at));
      await ca.flush();
      await waitFor(() => (b.nodes.find(n => n.id === 'child') as MemoNode)?.routineResult === 'missed');
      expect(b.nodes.find(n => n.id === 'child')).toMatchObject({ routineId: 'definition', routineOriginalDate: '2026-12-28', status: 'completed' });
      const saved = (await getDoc(doc(db, 'users/owner/nodesV2/child'))).data()!;
      await assertFails(setDoc(doc(db, 'users/owner/nodesV2/child'), { ...saved, dataVersion: 3 }));
      expect((await getDoc(doc(db, 'users/owner/nodesV2/child'))).data()).toEqual(saved);
      await a.command('cancel', 'uncomplete', nodes => clearRoutineResult(nodes, 'child', new Date(2026, 11, 28), at));
      await ca.flush();
      await waitFor(() => (b.nodes.find(n => n.id === 'child') as MemoNode)?.status === 'active');
      expect((b.nodes.find(n => n.id === 'child') as MemoNode).routineResult).toBeUndefined();
      await adapterA.withExclusiveRepair!('sync-self-repair-v4-test', async () => {
        expect((await getDoc(doc(db, 'users/owner/syncMetadataV2/repairLock'))).exists()).toBe(true);
      });
      expect((await getDoc(doc(db, 'users/owner/syncMetadataV2/repairLock'))).exists()).toBe(false);
    } finally { ca.stop(); cb.stop(); }
  }, 20000);

  it('Ver3 saves, syncs and cancels missed; old writer cannot replace the record or create a receipt', async () => {
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'users/owner/syncMetadataV2/compatibility'), { ...v2Gate, minimumSyncProtocol: 3 });
    });
    class AtomicMemory extends MemoryPersistence {
      writeAtomic = async (expected: string | null, value: string) => { expect(this.committed).toBe(expected); this.committed = value; this.journal = null; };
    }
    const at = new Date(2026, 10, 26, 12);
    const root: Node = { id: 'r', type: 'category', categoryKind: 'routineRoot', title: 'R', parentId: null, sortKey: 'a0', createdAt: at, updatedAt: at, deletedAt: null };
    const routine: MemoNode = { id: 'routine', type: 'memo', title: 'R', parentId: 'r', sortKey: 'a0', body: '', status: 'active', completedAt: null, dueAt: at, duePreset: 'custom', createdAt: at, updatedAt: at, deletedAt: null, repeatRule: { frequency: 'day', interval: 1, startsOn: '2026-11-26' } };
    const a = await TaskMemoV2ApplicationStore.open(new AtomicMemory(), [root, routine], { deviceId: 'new-a', dataVersion: 3, bootstrapInitialNodes: true });
    const b = await TaskMemoV2ApplicationStore.open(new AtomicMemory(), [], { deviceId: 'new-b', dataVersion: 3 });
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const ca = new TaskMemoV2SyncController(a, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
    const cb = new TaskMemoV2SyncController(b, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
    try {
      await ca.start(); await ca.flush(); await cb.start();
      await waitFor(() => b.nodes.some(node => node.id === 'routine'));
      await a.command('missed', 'update', nodes => setRoutineResult(nodes, 'routine', at, 'missed', at)); await ca.flush();
      await waitFor(() => (b.nodes.find(node => node.id === 'routine') as MemoNode).routineOutcomes?.['2026-11-26']?.state === 'missed');
      const saved = (await getDoc(doc(db, 'users/owner/nodesV2/routine'))).data()!;
      const { dataVersion: _version, ...oldRecord } = saved;
      await assertFails(setDoc(doc(db, 'users/owner/nodesV2/routine'), oldRecord));
      await assertFails(setDoc(doc(db, 'users/owner/syncOperationsV2/old:1'), { ownerUid: 'owner', schemaVersion: 2, operation: { opId: 'old:1' }, acknowledgement: { opId: 'old:1' } }));
      expect((await getDoc(doc(db, 'users/owner/nodesV2/routine'))).data()).toEqual(saved);
      await a.command('cancel', 'update', nodes => clearRoutineResult(nodes, 'routine', at, at)); await ca.flush();
      await waitFor(() => (b.nodes.find(node => node.id === 'routine') as MemoNode).routineOutcomes?.['2026-11-26']?.state === 'pending');
      await a.undo(); await ca.flush(); await waitFor(() => (b.nodes.find(node => node.id === 'routine') as MemoNode).routineOutcomes?.['2026-11-26']?.state === 'missed');
      await a.redo(); await ca.flush(); await waitFor(() => (b.nodes.find(node => node.id === 'routine') as MemoNode).routineOutcomes?.['2026-11-26']?.state === 'pending');
    } finally { ca.stop(); cb.stop(); }
  }, 20000);

  it('fresh Ver3 PC hydrates existing Cloud without initial writes, then edits and restarts normally', async () => {
    const saved: MemoNode = { id: 'cloud-start', type: 'memo', memoType: 'task', parentId: null, sortKey: 'a0',
      title: 'Cloud original', body: 'keep body', status: 'active', completedAt: null, dueAt: null, duePreset: 'none',
      createdAt: now(0), updatedAt: now(0), deletedAt: null };
    const record = { value: nodeToV2Value(saved), revision: 4, lastOpId: 'cloud:4', lastDeviceId: 'cloud', lastLocalSeq: 4, operationType: 'update' as const };
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'users/owner/syncMetadataV2/compatibility'), { ...v2Gate, minimumSyncProtocol: 3 });
      await setDoc(doc(context.firestore(), 'users/owner/nodesV2/cloud-start'), { ownerUid: 'owner', schemaVersion: 2, dataVersion: 3, record });
    });
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const api = createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true });
    await api.connect();
    const baseline = await api.readRecoverySnapshot!();
    const factory = new IDBFactory(), scope = 'demo-taskmemo-v2/owner';
    const persistence = await IndexedDbTaskMemoApplicationJournal.openVersion3(scope, baseline, factory);
    const app = await TaskMemoV2ApplicationStore.open(persistence, [], { deviceId: 'fresh-pc', dataVersion: 3,
      writePermission: () => api.dataVersionValid === true && api.dataVersion === 3 });
    const controller = new TaskMemoV2SyncController(app, api);
    try {
      await controller.start(); await waitFor(() => controller.snapshotSource === 'server');
      expect(app.nodes).toEqual([saved]); expect(app.outbox).toEqual([]);
      expect((await getDoc(doc(db, 'users/owner/nodesV2/cloud-start'))).data()!.record).toEqual(record);
      expect((await api.readRecoverySnapshot!()).receiptDocumentCount).toBe(0);
      await controller.commandLocal('edit', 'update', nodes => updateNode(nodes, saved.id, { title: 'PC explicit edit' }, now(1)));
      await controller.flush();
      // commandLocal confirms local CAS; the same-generation auto drain may still be in flight.
      await waitFor(() => app.outbox.length === 0);
      expect((await getDoc(doc(db, 'users/owner/nodesV2/cloud-start'))).data()!.record.value.title).toBe('PC explicit edit');
      expect((await api.readRecoverySnapshot!()).receiptDocumentCount).toBe(1);
      controller.stop();
      const raw = await persistence.loadCommitted();
      const restarted = await IndexedDbTaskMemoApplicationJournal.openVersion3(scope, await api.readRecoverySnapshot!(), factory);
      expect(await restarted.loadCommitted()).toBe(raw);
      const reopened = await TaskMemoV2ApplicationStore.open(restarted, [], { deviceId: 'ignored', dataVersion: 3 });
      expect(reopened.nodes).toEqual(app.nodes); expect(reopened.outbox).toEqual([]);
    } finally { controller.stop(); }
  });

  it('applies the real SDK initial snapshot through one atomic envelope commit and skips an identical restart', async () => {
    const keys = generateNKeysBetween(null, null, 50);
    const records = Array.from({ length: 50 }, (_, i) => ({
      value: { id: `startup-${i}`, type: 'memo', memoType: 'task', parentId: null, sortKey: keys[i],
        title: `synthetic startup ${i}`, body: '', status: 'active', completedAt: null, deletedAt: null,
        dueAt: null, duePreset: 'none', createdAt: '2026-11-04T00:00:00Z', updatedAt: '2026-11-04T00:00:00Z' },
      revision: 1, lastOpId: `server:${i}`, lastDeviceId: 'server', lastLocalSeq: i, operationType: 'import' as const,
    }));
    await environment.withSecurityRulesDisabled(async context => {
      await Promise.all(records.map(record => setDoc(doc(context.firestore(), `users/owner/nodesV2/${record.value.id}`),
        { ownerUid: 'owner', schemaVersion: 2, record })));
    });
    let raw: string | null = null, commits = 0;
    const persistence: ApplicationJournalPersistence = { loadCommitted: async () => raw, loadJournal: async () => null,
      writeAtomic: async (expected, value) => { if (raw !== expected) throw Error('CAS'); raw = value; commits++; },
      writeCommitted: async () => { throw Error('atomic only'); }, writeJournal: async () => { throw Error('no WAL'); }, clearJournal: async () => {} };
    const bootstrap = await TaskMemoV2ApplicationStore.open(persistence, [], { deviceId: 'startup-sdk' });
    // Provision the clean synthetic profile so the counter measures Node reception only.
    await bootstrap.initializePinnedNote(); await bootstrap.initializeFeatures(); commits = 0;
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const controller = new TaskMemoV2SyncController(bootstrap, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
    try {
      await controller.start(); await waitFor(() => controller.snapshotSource === 'server');
      expect(bootstrap.nodes).toHaveLength(50); expect(commits).toBe(1);
      expect(JSON.parse(raw!).sync.outbox).toEqual([]);
      commits = 0; await controller.start(); await waitFor(() => controller.snapshotSource === 'server');
      expect(commits).toBe(0); expect(bootstrap.historyDepths).toEqual({ past: 0, future: 0 });
    } finally { controller.stop(); }
  }, 20_000);

  it('keeps pending tasks and definition completion through SDK receipts, another session and resume', async () => {
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const p = new MemoryPersistence();
    Object.assign(p, { writeAtomic: async (expected: string | null, value: string) => {
      if (p.committed !== expected || p.journal) throw new Error('CAS'); p.committed = value;
    } });
    let a = await TaskMemoV2ApplicationStore.open(p, [], { deviceId: 'lifecycle-A' });
    const b = await TaskMemoV2ApplicationStore.open(new MemoryPersistence(), [], { deviceId: 'lifecycle-B' });
    let ca = new TaskMemoV2SyncController(a, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
    const cb = new TaskMemoV2SyncController(b, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
    const definition = (s: TaskMemoV2ApplicationStore) => s.nodes.find(n => n.id === 'daily') as MemoNode | undefined;
    try {
      await Promise.all([ca.start(), cb.start()]);
      const parentId = await ca.ensureRoutineRoot();
      const start = new Date(2026, 9, 1, 9);
      await a.command('create', 'create', n => createNode(n, 'memo', { title: 'daily', parentId, dueAt: start, duePreset: 'custom', repeatRule: { frequency: 'day', interval: 1, startsOn: '2026-10-01' } }, start, 'daily'));
      await ca.flush(); await waitFor(() => !!definition(b));
      await a.command('finish', 'update', n => completeRoutineDefinition(n, 'daily', new Date(2026, 9, 3, 8)));
      await ca.flush(); await waitFor(() => !!definition(b) && isRoutineDefinitionCompleted(definition(b)!));
      const cloud = (await getDoc(doc(db, 'users/owner/nodesV2/daily'))).data()!.record.value;
      expect(cloud.routineLifecycle.periods[0].retained).toHaveProperty('2026-10-03');
      ca.stop();
      a = await TaskMemoV2ApplicationStore.open(p, [], { deviceId: 'ignored' });
      ca = new TaskMemoV2SyncController(a, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
      await ca.start(); expect(isRoutineDefinitionCompleted(definition(a)!)).toBe(true);
      await a.command('resume', 'update', n => resumeRoutineDefinition(n, 'daily', new Date(2026, 9, 6, 10)));
      await ca.flush(); await waitFor(() => !isRoutineDefinitionCompleted(definition(b)!));
      expect(deadlineGroups(b.nodes, new Date(2026, 9, 7, 8)).flatMap(g => g.memos).filter(m => m.routineOccurrenceKey).map(m => m.routineOccurrenceKey).sort()).toEqual(['2026-10-01', '2026-10-02', '2026-10-03']);
    } finally { ca.stop(); cb.stop(); }
  }, 30_000);

  it('confirms startup only after the real server snapshot is durable and never queues a stale cache as an edit', async () => {
    const value: MemoNode = { id: 'startup-memo', type: 'memo', parentId: null, sortKey: 'a0', title: 'Old local', body: '', dueAt: null,
      duePreset: 'none', status: 'active', completedAt: null, createdAt: now(0), updatedAt: now(0), deletedAt: null };
    const record = { value: nodeToV2Value({ ...value, title: 'Latest server', updatedAt: now(2) }), revision: 2,
      lastOpId: 'remote:2', lastDeviceId: 'remote', lastLocalSeq: 2, operationType: 'update' as const };
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), 'users/owner/nodesV2/startup-memo'), { record });
    });
    const persistence = new MemoryPersistence();
    const store = await TaskMemoV2ApplicationStore.open(persistence, [value], { deviceId: 'startup-reader' });
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true });
    await adapter.connect();
    let confirmed = false, failure: unknown;
    const stop = adapter.subscribe!(async incoming => { await store.receive(incoming); }, reason => { failure = reason; }, source => {
      if (source === 'server') confirmed = true;
    });
    try {
      await waitFor(() => confirmed || !!failure);
      expect(failure).toBeUndefined();
      const restarted = await TaskMemoV2ApplicationStore.open(persistence, [], { deviceId: 'ignored' });
      expect(restarted.nodes[0].title).toBe('Latest server');
      await store.receive({ ...record, revision: 1, lastOpId: 'remote:1', value: nodeToV2Value(value) });
      expect(store.nodes[0].title).toBe('Latest server');
      expect(store.outbox).toEqual([]);
      expect(store.historyDepths).toEqual({ past: 0, future: 0 });
    } finally { stop(); }
  });

  it('persists running skips via SDK/Rules/receipts, merges offline dates and supports restart and Undo/Redo', async () => {
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const day = new Date(2026, 9, 17, 10), past = new Date(2026, 9, 16, 10), next = new Date(2026, 9, 18, 10);
    const root: Node = { id: 'system-routine', type: 'category', categoryKind: 'routineRoot', parentId: null, sortKey: 'a0', title: 'ルーティーン', createdAt: day, updatedAt: day, deletedAt: null };
    const running: MemoNode = { ...root, id: 'running', type: 'memo', parentId: root.id, title: 'ランニング', body: '30分', dueAt: day, duePreset: 'custom', status: 'active', completedAt: null,
      repeatRule: { frequency: 'day', interval: 1, startsOn: '2026-10-15' }, routineHistory: { '2026-10-15': past.toISOString() } };
    const persistence = new MemoryPersistence();
    let a = await TaskMemoV2ApplicationStore.open(persistence, [root, running], { deviceId: 'skip-A', now: () => day });
    const b = await TaskMemoV2ApplicationStore.open(new MemoryPersistence(), [root, running], { deviceId: 'skip-B', now: () => day });
    const api = createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true });
    await api.connect();
    const sync = async (store: TaskMemoV2ApplicationStore) => {
      for (const op of store.outbox) { const ack = await api.upload(op); await store.acknowledge(op.opId, ack.record); }
      const cloud = (await getDoc(doc(db, 'users/owner/nodesV2/running'))).data()!.record;
      await store.receive(cloud); return cloud;
    };
    await a.command('今回だけスキップ', 'update', n => skipRoutineOccurrence(n, 'running', day, day));
    await sync(a);
    a = await TaskMemoV2ApplicationStore.open(persistence, [], { deviceId: 'ignored' });
    expect(completionHistoryGroups(a.nodes, 'completedAt').flatMap(g => g.items).some(i => i.outcome === 'skipped')).toBe(true);
    await a.undo(); await sync(a);
    expect(deadlineGroups(a.nodes, day).flatMap(g => g.memos).map(m => m.id)).toContain('running');
    await a.redo(); await sync(a);
    // b was offline: its update must preserve A's independent date.
    await b.command('昨日だけスキップ', 'update', n => skipRoutineOccurrence(n, 'running', past, day));
    const cloud = await sync(b); await a.receive(cloud);
    expect(completionHistoryGroups(b.nodes, 'completedAt').flatMap(g => g.items).filter(i => i.outcome === 'skipped')).toHaveLength(2);
    expect(deadlineGroups(a.nodes, next).flatMap(g => g.memos).map(m => m.id)).toEqual(['running']);
    expect((a.nodes.find(n => n.id === 'running') as MemoNode).routineHistory).toEqual(running.routineHistory);
    expect(cloud.value).toMatchObject({ deletedAt: null, repeatRule: running.repeatRule, title: 'ランニング', body: '30分', parentId: root.id });
    await b.command('スキップ取消', 'update', n => clearRoutineSkip(n, 'running', past, day)); await sync(b);
    expect(deadlineGroups(b.nodes, day).flatMap(g => g.memos).some(m => m.routineOccurrenceKey === '2026-10-16')).toBe(true);
    await b.command('過去回を完了', 'complete', n => completeRoutineOccurrence(n, 'running', past, day)); await sync(b);
    expect(completionHistoryGroups(b.nodes, 'completedAt').flatMap(g => g.items).find(i => i.occurrenceDate?.getDate() === 16)?.outcome).toBe('completed');
    const receipts = await getDocs(collection(db, 'users/owner/syncOperationsV2'));
    expect(receipts.docs.every(d => d.data().operation.type !== 'softDelete' && !d.data().operation.payload.node.deletedAt)).toBe(true);
  }, 30_000);

  it('syncs independent missed Routine ranks through real SDK receipts, second device and restart', async () => {
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const persistence = new MemoryPersistence();
    Object.assign(persistence, { writeAtomic: async (expected: string | null, value: string) => {
      if (persistence.committed !== expected || persistence.journal) throw new Error('CAS'); persistence.committed = value;
    } });
    let a = await TaskMemoV2ApplicationStore.open(persistence, [], { deviceId: 'rank-A' });
    const b = await TaskMemoV2ApplicationStore.open(new MemoryPersistence(), [], { deviceId: 'rank-B' });
    let ca = new TaskMemoV2SyncController(a, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
    const cb = new TaskMemoV2SyncController(b, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
    const start = new Date(2026, 9, 3, 9), current = new Date(2026, 9, 5, 8);
    const order = (store: TaskMemoV2ApplicationStore) => deadlineGroups(store.nodes, current).find(g => g.key === 'overdue')!.memos.map(m => m.id);
    try {
      await Promise.all([ca.start(), cb.start()]);
      const parentId = await ca.ensureRoutineRoot();
      await a.command('create', 'create', nodes => createNode(nodes, 'memo', { title: 'daily', parentId, repeatRule: { frequency: 'day', interval: 1, startsOn: '2026-10-03' }, dueAt: start, duePreset: 'custom' }, start, 'daily'));
      await ca.flush(); await waitFor(() => order(b).length === 2);
      const before = order(a);
      await a.command('reorder', 'update', nodes => moveMemoInDeadlineList(nodes, before[0], 'overdue', undefined, current));
      await ca.flush(); await waitFor(() => order(b)[0] === before[1]);
      expect(order(b)).toEqual([...before].reverse());
      const cloud = (await getDoc(doc(db, 'users/owner/nodesV2/daily'))).data()!.record.value;
      expect(Object.keys(cloud.routineDeadlineSortKeys)).toEqual(['2026-10-03', '2026-10-04']);
      expect(cloud).toMatchObject({ status: 'active', completedAt: null, dueAt: start.toISOString(), repeatRule: { startsOn: '2026-10-03' } });
      ca.stop();
      a = await TaskMemoV2ApplicationStore.open(persistence, [], { deviceId: 'ignored' });
      ca = new TaskMemoV2SyncController(a, createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true }));
      await ca.start(); expect(order(a)).toEqual([...before].reverse());
      await a.undo(new Date(current.getTime() + 1)); await ca.flush(); await waitFor(() => order(b)[0] === before[0]);
      await a.redo(new Date(current.getTime() + 2)); await ca.flush(); await waitFor(() => order(b)[0] === before[1]);
      expect(a.nodes).toHaveLength(2); expect(a.outbox).toHaveLength(0);
    } finally { ca.stop(); cb.stop(); }
  }, 30_000);

  it('provisions a fresh system Routine area concurrently using strict V2 receipts without rewriting the winner', async () => {
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const stores = await Promise.all(['routine-A', 'routine-Z'].map(async deviceId => {
      const persistence = new MemoryPersistence();
      Object.assign(persistence, { writeAtomic: async (expected: string | null, value: string) => {
        if (persistence.committed !== expected || persistence.journal) throw new Error('CAS'); persistence.committed = value;
      } });
      return TaskMemoV2ApplicationStore.open(persistence, [], { deviceId });
    }));
    let arrivals = 0, release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const controllers = stores.map(store => {
      const api = createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true });
      const original = api.readRecoverySnapshot!.bind(api);
      api.readRecoverySnapshot = async () => {
        const snapshot = await original(); if (++arrivals === 2) release(); await barrier; return snapshot;
      };
      return new TaskMemoV2SyncController(store, api);
    });
    try {
      await Promise.all(controllers.map(controller => controller.start()));
      expect(await Promise.all(controllers.map(controller => controller.ensureRoutineRoot()))).toEqual(['system-routine', 'system-routine']);
      await waitFor(() => stores.every(store => !store.outbox.length));
      const roots = await getDocs(collection(db, 'users/owner/nodesV2'));
      expect(roots.size).toBe(1);
      const winner = roots.docs[0].data().record;
      expect(winner.value.categoryKind).toBe('routineRoot');
      for (const store of stores) {
        expect(store.versionedNode('system-routine')).toEqual(winner);
        expect(store.historyDepths.past).toBe(0);
        await store.undo(); expect(store.nodes[0].deletedAt).toBeNull();
      }
      const receipts = await getDocs(collection(db, 'users/owner/syncOperationsV2'));
      const creates = receipts.docs.map(snapshot => snapshot.data()).filter(data => data.operation.targetNodeId === 'system-routine');
      expect(creates).toHaveLength(2);
      expect(creates.filter(data => data.acknowledgement.result === 'applied')).toHaveLength(1);
      expect(creates.filter(data => data.acknowledgement.result === 'superseded')).toHaveLength(1);
      expect((await getDoc(doc(db, 'users/owner/syncMetadataV2/compatibility'))).data()).toEqual(v2Gate);
    } finally { controllers.forEach(controller => controller.stop()); }
  });

  it('automatically adopts an empty verified Account through strict receipts and preserves the compatibility gate', async () => {
    const source = { scope: 'anonymous', nodes: { initial: { id: 'initial', type: 'category', title: 'Initial', parentId: null, sortKey: 'a0',
      createdAt: now(1).toISOString(), updatedAt: now(1).toISOString(), deletedAt: null } }, profile: { body: '', ideasEnabled: false } };
    for (const uid of ['owner', 'unprovisioned']) {
      const persistence = new MemoryPersistence();
      Object.assign(persistence, { writeAtomic: async (expected: string | null, value: string) => {
        if (persistence.committed !== expected) throw new Error('CAS'); persistence.committed = value;
      } });
      const store = await TaskMemoV2ApplicationStore.open(persistence, [], { deviceId: `initial-${uid}` });
      const db = environment.authenticatedContext(uid).firestore() as unknown as Firestore;
      const adapter = createFirebaseSyncAdapter(db, uid, 'test', { emulator: true });
      const options = { initialOwnership: { source: () => source, targetScope: uid } };
      const sync = new TaskMemoV2SyncController(store, adapter, () => {}, options);
      await sync.start();
      if (uid === 'owner') {
        sync.stop();
        expect(store.nodes[0].title).toBe('Initial'); expect(store.historyDepths.past).toBe(1);
        expect((await adapter.readRecoverySnapshot!()).receiptDocumentCount).toBe(1);
        const restart = new TaskMemoV2SyncController(await TaskMemoV2ApplicationStore.open(persistence, [], { deviceId: `initial-${uid}` }), adapter, () => {}, options);
        await restart.start(); restart.stop();
        expect((await adapter.readRecoverySnapshot!()).receiptDocumentCount).toBe(1);
      } else {
        expect(sync.state.phase).toBe('error'); expect(sync.state.lastError).toContain('compatibility');
        expect(store.nodes).toEqual([]); expect(store.outbox).toEqual([]); sync.stop();
        expect((await getDoc(doc(db, `users/${uid}/syncMetadataV2/compatibility`))).exists()).toBe(false);
      }
    }
  });

  it('ownership adoption rejects stale server state atomically and receipt retry stays idempotent', async () => {
    const db = environment.authenticatedContext('owner').firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, 'owner', 'test', { emulator: true });
    await adapter.connect();
    const op: SyncOperation = { opId: 'ownership:1', deviceId: 'ownership', localSeq: 1, targetNodeId: 'adoption', type: 'create', baseRevision: 0,
      payload: { node: { id: 'adoption', type: 'category', title: 'Local', parentId: null, sortKey: 'a0' } },
      createdAt: now(1).toISOString(), status: 'pending', attemptCount: 0, nextRetryAt: null, lastError: null,
      ownership: { reconcileId: 'review:1', expectedCurrent: null } };
    const { ownership: _ownership, ...ordinary } = op;
    const remote = { ...ordinary, opId: 'cloud:1', deviceId: 'cloud', payload: { node: { ...op.payload.node as object, title: 'Cloud' } } };
    await adapter.upload(remote);
    await expect(adapter.upload(op)).rejects.toThrow();
    const snapshot = await adapter.readRecoverySnapshot!();
    expect(snapshot.nodes[0].value.title).toBe('Cloud');
    const fresh = { ...op, opId: 'ownership:2', localSeq: 2, baseRevision: snapshot.nodes[0].revision,
      ownership: { reconcileId: 'review:2', expectedCurrent: snapshot.nodes[0] } };
    const accepted = await adapter.upload(fresh);
    expect(await adapter.upload(fresh)).toEqual(accepted);
    expect((await adapter.readRecoverySnapshot!()).nodes[0].value.title).toBe('Local');
  });

  it("connects and reads the server snapshot after acquiring the production repair lease", async () => {
    const uid = "owner";
    const db = environment.authenticatedContext(uid).firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, uid, "test", { emulator: true });
    await adapter.withExclusiveRepair!("sync-self-repair-gate-regression", async () => {
      await adapter.connect();
      expect((await adapter.readRecoverySnapshot!()).nodes).toEqual([]);
      await assertFails(setDoc(doc(db, "syncControl/current"), { schemaVersion: 1, writesEnabled: false }));
      await assertFails(getDoc(doc(environment.unauthenticatedContext().firestore(), "syncControl/current")));
    });
  });

  it("reads Timestamp and nullable legacy fields identically through server query and diagnostic transaction, with zero writes", async () => {
    const db = environment.authenticatedContext("owner").firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, "owner", "test", { emulator: true });
    const prior = { value: { id: "timestamp-node", type: "memo", parentId: null, title: "private title",
      sortKey: "a0", deletedAt: null, updatedAt: Timestamp.fromMillis(123456),
      dueAt: null, routineHistory: { "2026-09-27": ["a", "b"] } },
      revision: 5, lastOpId: "prior:5", lastDeviceId: "prior", lastLocalSeq: 5, operationType: "update" as const };
    await setDoc(doc(db, "users/owner/nodesV2/timestamp-node"), { ownerUid: "owner", schemaVersion: 2, record: prior });
    beginSelfRepairDiagnostics("local", true);
    const initial = await adapter.readRecoverySnapshot!();
    await adapter.convergeRecoveryTarget!({ targetType: "node", targetNodeId: "timestamp-node",
      observed: initial.nodes[0], desired: { ...initial.nodes[0].value, title: "local desired" }, diagnosticOnly: true,
      identity: { deviceId: "sync-self-repair-diagnostic", localSeq: 1, createdAt: "2026-09-27T00:00:00.000Z" } });
    expect(getSelfRepairDiagnostics()?.lastComparison?.outcome).toBe("baseline-match");
    const final = await adapter.readRecoverySnapshot!();
    expect(final.nodes).toEqual(initial.nodes);
    expect(final.receiptDocumentCount).toBe(initial.receiptDocumentCount);
    finishSelfRepairDiagnostics("diagnosed");
    // The old recovery persists its baseline as JSON. Timestamp.toJSON adds `type`,
    // whereas its stableValue comparator enumerates only the SDK instance's fields.
    const savedBaseline = JSON.parse(JSON.stringify(initial.nodes[0]));
    const oldOperation: SyncOperation = { opId: "old-recovery:1", deviceId: "old-recovery", localSeq: 1,
      targetNodeId: "timestamp-node", type: "update", baseRevision: 5, payload: { node: { ...prior.value, title: "desired" } },
      createdAt: "2026-09-27T00:00:00.000Z", status: "pending", attemptCount: 0, nextRetryAt: null, lastError: null };
    await expect(adapter.upload(oldOperation, applyRevisionOperation(initial.nodes[0], oldOperation), savedBaseline))
      .rejects.toMatchObject({ recoveryReason: "predicted-base-mismatch" });
    expect((await adapter.readRecoverySnapshot!()).nodes).toEqual(initial.nodes);
  });

  it("converges a live Node revision and verifies its immutable Receipt", async () => {
    const db = environment.authenticatedContext("owner").firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, "owner", "test", { emulator: true });
    const prior = { value: { id: "self-repair-node", type: "memo", parentId: null,
      title: "old", sortKey: "a0", deletedAt: null, purgedAt: null }, revision: 7,
      lastOpId: "old:7", lastDeviceId: "old", lastLocalSeq: 7, operationType: "update" as const };
    await setDoc(doc(db, "users/owner/nodesV2/self-repair-node"),
      { ownerUid: "owner", schemaVersion: 2, record: prior });
    await adapter.withExclusiveRepair!("sync-self-repair-emulator", async () => {
    const result = await adapter.convergeRecoveryTarget!({ targetType: "node", targetNodeId: "self-repair-node",
      desired: { ...prior.value, title: "local" }, observed: prior,
      identity: { deviceId: "sync-self-repair-emulator", localSeq: 1,
        createdAt: "2026-09-27T00:00:00.000Z" } });
    expect(result.operation?.baseRevision).toBe(7);
    expect(result.acknowledgement?.record?.revision).toBe(8);
    expect(await adapter.auditOutbox!([result.operation!])).toMatchObject({ received: 1, missing: 0 });
    const snapshot = await adapter.readRecoverySnapshot!();
    expect(snapshot.nodes.find((record) => record.value.id === "self-repair-node")?.value.title).toBe("local");
    const again = await adapter.convergeRecoveryTarget!({ targetType: "node", targetNodeId: "self-repair-node",
      desired: { ...prior.value, title: "local" }, observed: prior,
      identity: { deviceId: "sync-self-repair-emulator", localSeq: 1,
        createdAt: "2026-09-27T00:00:00.000Z" } });
    expect(again.operation?.opId).toBe(result.operation?.opId);
    });
  });

  it("server repair lease blocks an old-context direct write and a second repair owner", async () => {
    const db = environment.authenticatedContext("owner").firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, "owner", "test", { emulator: true });
    const other = createFirebaseSyncAdapter(db, "owner", "test", { emulator: true });
    const ref = doc(db, "users/owner/nodesV2/lock-node");
    const prior = { value: { id: "lock-node", type: "memo", parentId: null,
      title: "before", sortKey: "a0", deletedAt: null }, revision: 1,
      lastOpId: "normal:1", lastDeviceId: "normal", lastLocalSeq: 1, operationType: "update" as const };
    await setDoc(ref, { ownerUid: "owner", schemaVersion: 2, record: prior });
    beginSelfRepairDiagnostics("local", false);
    await adapter.withExclusiveRepair!("sync-self-repair-lock-test", async () => {
      await assertFails(setDoc(ref, { ownerUid: "owner", schemaVersion: 2,
        record: { ...prior, revision: 2, lastOpId: "old-build:2", lastDeviceId: "old-build", lastLocalSeq: 2 } }));
      const normal: SyncOperation = { opId: "normal:2", deviceId: "normal", localSeq: 2,
        targetNodeId: "lock-node", type: "update", baseRevision: 1, payload: { node: prior.value },
        createdAt: new Date().toISOString(), status: "pending", attemptCount: 0, nextRetryAt: null, lastError: null };
      await expect(other.upload(normal)).rejects.toBeTruthy();
      await expect(other.withExclusiveRepair!("sync-self-repair-other", async () => undefined)).rejects.toBeTruthy();
      const result = await adapter.convergeRecoveryTarget!({ targetType: "node", targetNodeId: "lock-node",
        desired: { ...prior.value, title: "repaired" }, observed: prior,
        identity: { deviceId: "sync-self-repair-lock-test", localSeq: 1, createdAt: new Date().toISOString() } });
      expect(result.acknowledgement?.result).toBe("applied");
      expect(getSelfRepairDiagnostics()).toMatchObject({ repairLockAcquired: true,
        normalUploadBlockedByRepairCount: 1, normalWriteDuringRepairCount: 0 });
    });
    finishSelfRepairDiagnostics("completed");
    expect((await getDoc(ref)).data()?.record.value.title).toBe("repaired");
    expect((await getDoc(doc(db, "users/owner/syncMetadataV2/repairLock"))).exists()).toBe(false);
  });
  it("an old transaction begun before repair cannot commit after the server lease", async () => {
    const db = environment.authenticatedContext("owner").firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, "owner", "test", { emulator: true });
    const ref = doc(db, "users/owner/nodesV2/in-flight-node");
    const prior = { value: { id: "in-flight-node", type: "memo", parentId: null, title: "before", sortKey: "a0" },
      revision: 1, lastOpId: "normal:1", lastDeviceId: "normal", lastLocalSeq: 1, operationType: "update" as const };
    await setDoc(ref, { ownerUid: "owner", schemaVersion: 2, record: prior });
    let resume!: () => void, started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const held = new Promise<void>(resolve => { resume = resolve; });
    const oldWrite = runTransaction(db, async transaction => {
      await transaction.get(ref);
      started();
      await held;
      transaction.set(ref, { ownerUid: "owner", schemaVersion: 2,
        record: { ...prior, revision: 2, lastOpId: "old-build:2", lastDeviceId: "old-build", lastLocalSeq: 2 } });
    }, { maxAttempts: 1 }).then(() => "committed", () => "rejected");
    await entered;
    await adapter.withExclusiveRepair!("sync-self-repair-inflight", async () => {
      resume();
      expect(await oldWrite).toBe("rejected");
      expect((await getDoc(ref)).data()?.record.lastOpId).toBe("normal:1");
    });
  });

  it("rebuilds from current local state, retains remote-only, verifies receipts and normalizes Outbox", async () => {
    const db = environment.authenticatedContext("owner").firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, "owner", "test", { emulator: true });
    const value = (id: string, title: string, sortKey: string) => ({ id, type: "memo", parentId: null,
      title, sortKey, deletedAt: null, purgedAt: null });
    const versioned = (id: string, title: string, sortKey: string, revision: number) => ({
      value: value(id, title, sortKey), revision, lastOpId: `prior:${id}:${revision}`,
      lastDeviceId: "prior", lastLocalSeq: revision, operationType: "update" as const });
    const old = versioned("common", "old", "a0", 5);
    const remoteOnly = versioned("remote-only", "cloud", "b0", 2);
    for (const record of [old, remoteOnly])
      await setDoc(doc(db, `users/owner/nodesV2/${record.value.id}`),
        { ownerUid: "owner", schemaVersion: 2, record });
    const local = versioned("common", "local current", "a0", 9);
    const localOnly = versioned("local-only", "new memo", "c0", 1);
    let raw = JSON.stringify({ version: 2, deviceId: "local-generation", nextLocalSeq: 4,
      domain: { common: local, "local-only": localOnly }, history: { past: [], future: [] },
      sync: { outbox: [{ opId: "local-generation:1" }], seenOpIds: [] },
      profile: { pinnedNote: { localBody: "", synced: null, dirtySince: null, migrationPending: false },
        features: { localIdeasEnabled: false, synced: null, migrationPending: false } } });
    let mode = true;
    const persistence = { isLocalRecoveryMode: async () => mode, loadCommitted: async () => raw,
      loadJournal: async () => null,
      loadLocalRecoveryEvidence: async () => ({ journal: "archived-journal", committed: "archived-application",
        recoveredAt: "2026-09-27T00:00:00.000Z", archivedOutboxCount: 1024 }),
      completeLocalSelfRepair: async (expected: string, next: string) => {
        expect(raw).toBe(expected); raw = next; mode = false;
      } } as unknown as IndexedDbTaskMemoApplicationJournal;
    const result = await runSyncSelfRepair(persistence, adapter);
    expect(result).toMatchObject({ nodeCount: 3, remoteOnlyCount: 1, operationCount: 3, receiptCount: 3 });
    expect(mode).toBe(false);
    expect(JSON.parse(raw).sync.outbox).toEqual([]);
    const final = await adapter.readRecoverySnapshot!();
    expect(final.nodes.find((record) => record.value.id === "common")?.value.title).toBe("local current");
    expect(final.nodes.find((record) => record.value.id === "remote-only")?.value.title).toBe("⭐⭐⭐cloud");
    expect(final.nodes.find((record) => record.value.id === "local-only")?.value.title).toBe("new memo");
  });

  it("enforces owner isolation, ownerUid, required identity fields, and monotonic revision", async () => {
    const owner = environment.authenticatedContext("owner").firestore();
    const other = environment.authenticatedContext("other").firestore();
    const valid = { ownerUid: "owner", schemaVersion: 2, record: { value: { id: "a" }, revision: 1, lastOpId: "device:1", lastDeviceId: "device", lastLocalSeq: 1, operationType: "create" } };
    await assertSucceeds(setDoc(doc(owner, "users/owner/nodesV2/a"), valid));
    await assertFails(getDoc(doc(other, "users/owner/nodesV2/a")));
    await assertFails(setDoc(doc(owner, "users/owner/nodesV2/spoof"), { ...valid, ownerUid: "other" }));
    await assertFails(setDoc(doc(owner, "users/owner/nodesV2/extra"), { ...valid, unexpected: true }));
    await assertFails(setDoc(doc(owner, "users/owner/nodesV2/a"), { ...valid, record: { ...valid.record, revision: 0 } }));
    await assertFails(setDoc(doc(owner, "users/owner/syncOperationsV2/wrong"), { ownerUid: "owner", schemaVersion: 2, operation: { opId: "different" }, acknowledgement: { opId: "different" } }));
    await assertFails(getDoc(doc(owner, "users/owner/externalAiRequestsV2/request-a")));
    await assertFails(setDoc(doc(owner, "users/owner/externalAiRequestsV2/request-a"), { ownerUid: "owner" }));
  });

  it("isolates and validates the separate pinned-note profile resource", async () => {
    const owner = environment.authenticatedContext("owner").firestore();
    const other = environment.authenticatedContext("other").firestore();
    const valid = { ownerUid: "owner", schemaVersion: 2, record: { value: { body: "shared" }, revision: 2, lastOpId: "device:2", lastDeviceId: "device", lastLocalSeq: 2 } };
    const ref = doc(owner, "users/owner/profileV2/pinnedNote");
    await assertSucceeds(setDoc(ref, valid));
    await assertFails(getDoc(doc(other, "users/owner/profileV2/pinnedNote")));
    await assertFails(setDoc(ref, { ...valid, ownerUid: "other" }));
    await assertFails(setDoc(ref, { ...valid, record: { ...valid.record, revision: 1 } }));
    await assertFails(setDoc(ref, { ...valid, record: { ...valid.record, value: {} } }));
  });

  it("isolates and validates the separate feature profile resource", async () => {
    const owner = environment.authenticatedContext("owner").firestore();
    const other = environment.authenticatedContext("other").firestore();
    const valid = { ownerUid: "owner", schemaVersion: 2, record: { value: { ideasEnabled: true }, revision: 2, lastOpId: "device:2", lastDeviceId: "device", lastLocalSeq: 2 } };
    const ref = doc(owner, "users/owner/profileV2/features");
    await assertSucceeds(setDoc(ref, valid));
    await assertFails(getDoc(doc(other, "users/owner/profileV2/features")));
    await assertFails(setDoc(ref, { ...valid, ownerUid: "other" }));
    await assertFails(setDoc(ref, { ...valid, record: { ...valid.record, revision: 1 } }));
    await assertFails(setDoc(ref, { ...valid, record: { ...valid.record, value: { ideasEnabled: "yes" } } }));
    await assertFails(setDoc(ref, { ...valid, record: { ...valid.record, value: { ideasEnabled: true, theme: "dark" } } }));
  });

  it("rejects stale V1, dual-write, missing markers, and both protocols during maintenance", async () => {
    const owner = environment.authenticatedContext("owner").firestore();
    const valid = { ownerUid: "owner", schemaVersion: 2, record: { value: { id: "a" }, revision: 1, lastOpId: "device:1", lastDeviceId: "device", lastLocalSeq: 1, operationType: "create" } };
    await assertFails(setDoc(doc(owner, "users/owner/nodes/legacy"), { id: "legacy" }));
    await assertFails(getDoc(doc(owner, "users/owner/nodes/legacy")));
    await assertSucceeds(setDoc(doc(owner, "users/owner/nodesV2/a"), valid));
    // The previous draft allowed this dual-write configuration. It violates cutover isolation.
    await environment.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "users/owner/syncMetadataV2/compatibility"), { ...v2Gate, v1WritesAllowed: true });
    });
    await assertFails(setDoc(doc(owner, "users/owner/nodes/legacy"), { id: "legacy" }));
    await assertFails(setDoc(doc(owner, "users/owner/nodesV2/a"), valid));
    await assertFails(setDoc(doc(owner, "users/owner/syncMetadataV2/compatibility"), v2Gate));
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), "users/owner/syncMetadataV2/compatibility"), { ...v2Gate, minimumSyncProtocol: 1, v1WritesAllowed: true, v2Enabled: false });
    });
    await assertSucceeds(setDoc(doc(owner, "users/owner/nodes/legacy"), { id: "legacy" }));
    await assertSucceeds(getDoc(doc(owner, "users/owner/nodes/legacy")));
    await assertFails(setDoc(doc(owner, "users/owner/nodesV2/a"), valid));
    await environment.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(), "syncControl/current"), { schemaVersion: 1, writesEnabled: false });
    });
    await assertFails(setDoc(doc(owner, "users/owner/nodes/legacy"), { id: "legacy" }));
    await assertSucceeds(getDoc(doc(owner, "users/owner/nodes/legacy")));
    await assertFails(setDoc(doc(owner, "users/owner/nodesV2/a"), valid));
    const missing = environment.authenticatedContext("missing-marker").firestore();
    await assertFails(setDoc(doc(missing, "users/missing-marker/nodes/legacy"), { id: "legacy" }));
  });

  it("allows the selected V2 canary to read while global writes are frozen", async () => {
    const owner = environment.authenticatedContext("owner").firestore();
    const valid = { ownerUid: "owner", schemaVersion: 2, record: { value: { id: "a" }, revision: 1, lastOpId: "device:1", lastDeviceId: "device", lastLocalSeq: 1, operationType: "create" } };
    await setDoc(doc(owner, "users/owner/nodesV2/a"), valid);
    await environment.withSecurityRulesDisabled(context => setDoc(doc(context.firestore(), "syncControl/current"), { schemaVersion: 1, writesEnabled: false }));
    await assertSucceeds(getDoc(doc(owner, "users/owner/nodesV2/a")));
    await assertFails(setDoc(doc(owner, "users/owner/nodesV2/b"), { ...valid, record: { ...valid.record, value: { id: "b" } } }));
  });

  it("classifies received and missing outbox receipts without writing, and stops on contradictory receipt", async () => {
    const uid = "owner";
    const db = environment.authenticatedContext(uid).firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, uid, "test", { emulator: true });
    const operation = { opId: "device-a:1", deviceId: "device-a", localSeq: 1, targetNodeId: "node-a", type: "create" as const,
      baseRevision: 0, payload: { node: { id: "node-a", title: "A" } }, createdAt: now(1).toISOString(),
      status: "pending" as const, attemptCount: 0, nextRetryAt: null, lastError: null };
    const missing = { ...operation, opId: "device-a:2", localSeq: 2, targetNodeId: "node-b", payload: { node: { id: "node-b", title: "B" } } };
    expect(await adapter.auditOutbox?.([operation, missing])).toEqual({ received: 0, missing: 2, receivedOperationIndexes: [] });
    await adapter.upload(operation);
    expect(await adapter.auditOutbox?.([operation, missing])).toEqual({ received: 1, missing: 1, receivedOperationIndexes: [0] });
    for (const receiptReadMode of ["parallel", "serial"] as const) {
      const events: { slot: number; phase: string }[] = [];
      const diagnostic = createFirebaseSyncAdapter(db, uid, "test", { emulator: true, receiptReadMode,
        receiptLookupTimeoutMs: 10_000, onReceiptLookup: (event) => events.push(event) });
      expect(await diagnostic.auditOutbox?.([operation, missing])).toEqual({ received: 1, missing: 1, receivedOperationIndexes: [0] });
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ slot: 0, phase: "found" }),
        expect.objectContaining({ slot: 1, phase: "not-found" }),
      ]));
    }
    const intervalStarts: number[] = [];
    const paced = createFirebaseSyncAdapter(db, uid, "test", { emulator: true, receiptReadMode: "serial",
      receiptLookupIntervalMs: 100, receiptLookupTimeoutMs: 10_000,
      onReceiptLookup: (event) => { if (event.phase === "start") intervalStarts.push(Date.now()); } });
    expect(await paced.auditOutbox?.([operation, missing])).toEqual({ received: 1, missing: 1, receivedOperationIndexes: [0] });
    expect(intervalStarts).toHaveLength(2);
    expect(intervalStarts[1] - intervalStarts[0]).toBeGreaterThanOrEqual(100);
    await expect(adapter.auditOutbox?.([operation, operation])).rejects.toMatchObject({ kind: "permanent" });
    await expect(adapter.auditOutbox?.([{ ...operation, payload: { node: { id: "node-a", title: "wrong" } } }])).rejects.toMatchObject({ kind: "permanent" });
  });

  it("aborts a recovery transaction before writing when its winner differs from preflight", async () => {
    const uid = "owner";
    const db = environment.authenticatedContext(uid).firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, uid, "test", { emulator: true });
    const operation = { opId: "recovery:1", deviceId: "recovery", localSeq: 1,
      targetNodeId: "recovery-node", type: "create" as const, baseRevision: 0,
      payload: { node: { id: "recovery-node", title: "private" } }, createdAt: now(1).toISOString(),
      status: "pending" as const, attemptCount: 0, nextRetryAt: null, lastError: null };
    const wrongExpected = { opId: operation.opId, revision: 2,
      result: "superseded" as const };
    await expect(adapter.upload(operation, wrongExpected)).rejects.toMatchObject({ kind: "permanent" });
    expect((await getDoc(doc(db, `users/${uid}/nodesV2/recovery-node`))).exists()).toBe(false);
    expect((await getDoc(doc(db, `users/${uid}/syncOperationsV2/recovery:1`))).exists()).toBe(false);
    const actual = await adapter.upload(operation);
    await expect(adapter.upload(operation, wrongExpected)).rejects.toMatchObject({ kind: "permanent" });
    expect((await getDoc(doc(db, `users/${uid}/syncOperationsV2/recovery:1`))).data()?.acknowledgement).toEqual(actual);
  });

  it("reads the server Node/profile snapshot and receipt count without changing any document", async () => {
    const uid = "owner";
    const db = environment.authenticatedContext(uid).firestore() as unknown as Firestore;
    const adapter = createFirebaseSyncAdapter(db, uid, "test", { emulator: true });
    const node = { ownerUid: uid, schemaVersion: 2,
      record: { value: { id: "node-a", title: "private" }, revision: 1, lastOpId: "device:1",
        lastDeviceId: "device", lastLocalSeq: 1, operationType: "create" } };
    await setDoc(doc(db, `users/${uid}/nodesV2/node-a`), node);
    const snapshot = await adapter.readRecoverySnapshot?.();
    expect(snapshot).toMatchObject({ receiptDocumentCount: 0, nodes: [node.record] });
    expect(await getDoc(doc(db, `users/${uid}/nodesV2/node-a`))).toMatchObject({ exists: expect.any(Function) });
    expect((await getDoc(doc(db, `users/${uid}/nodesV2/node-a`))).data()).toEqual(node);
  });

  it("reads 21 immutable receipt IDs as two server queries under the existing owner rules", async () => {
    const uid = "owner";
    const db = environment.authenticatedContext(uid).firestore() as unknown as Firestore;
    const events: { phase: string; operationCount: number }[] = [];
    const adapter = createFirebaseSyncAdapter(db, uid, "test", { emulator: true,
      onReceiptRead: (event) => events.push(event) });
    const operations = Array.from({ length: 21 }, (_, index) => ({
      opId: `chunk-device:${index + 1}`, deviceId: "chunk-device", localSeq: index + 1,
      targetNodeId: `chunk-node-${index + 1}`, type: "create" as const, baseRevision: 0,
      payload: { node: { id: `chunk-node-${index + 1}`, title: `item-${index + 1}` } },
      createdAt: now(1).toISOString(), status: "pending" as const, attemptCount: 0, nextRetryAt: null, lastError: null,
    }));
    await adapter.upload(operations[0]);
    await adapter.upload(operations[20]);
    expect(await adapter.auditOutbox?.(operations)).toEqual({ received: 2, missing: 19, receivedOperationIndexes: [0, 20] });
    expect(events.filter((event) => event.phase === "start").map((event) => event.operationCount)).toEqual([20, 1]);
  });

  it("runs two isolated devices through create, bidirectional edits, conflict, restart, replay, Undo/Redo, and backlog drain", async () => {
    const uid = "same-user";
    const dbA = environment.authenticatedContext(uid).firestore() as unknown as Firestore;
    const dbB = environment.authenticatedContext(uid).firestore() as unknown as Firestore;
    const persistenceA = new MemoryPersistence(); const persistenceB = new MemoryPersistence();
    let a = await TaskMemoV2ApplicationStore.open(persistenceA, [], { deviceId: "device-a", now: () => now(50) });
    const b = await TaskMemoV2ApplicationStore.open(persistenceB, [], { deviceId: "device-b", now: () => now(51) });
    let controllerA = new TaskMemoV2SyncController(a, createFirebaseSyncAdapter(dbA, uid, "test", { emulator: true }));
    const controllerB = new TaskMemoV2SyncController(b, createFirebaseSyncAdapter(dbB, uid, "test", { emulator: true }));
    await Promise.all([controllerA.start(), controllerB.start()]);
    expect(a.pinnedNote.body).toBe(""); expect(a.ideasEnabled).toBe(false); expect(a.legacyPinnedNoteCandidates).toEqual([]);

    const historyBeforeFeatures = a.historyDepths;
    await controllerA.updateIdeasEnabled(true);
    await waitFor(() => b.ideasEnabled === true);
    await controllerB.updateIdeasEnabled(false);
    await waitFor(() => a.ideasEnabled === false);
    expect(a.historyDepths).toEqual(historyBeforeFeatures);

    await a.command("create", "create", (nodes) => createNode(nodes, "memo", { title: "A", parentId: null }, now(1), "memo-a"));
    await controllerA.flush(); await waitFor(() => b.nodes.some((node) => node.id === "memo-a"));
    await a.command("edit", "update", (nodes) => updateNode(nodes, "memo-a", { title: "B" }, now(2))); await controllerA.flush();
    await waitFor(() => b.nodes.find((node) => node.id === "memo-a")?.title === "B");
    await b.command("edit", "update", (nodes) => updateNode(nodes, "memo-a", { title: "C" }, now(3))); await controllerB.flush();
    await waitFor(() => a.nodes.find((node) => node.id === "memo-a")?.title === "C");

    await a.setPinnedNoteDraft("from A", now(3)); await a.queuePinnedNoteOperation(now(3)); await controllerA.flush();
    await waitFor(() => b.pinnedNote.body === "from A");
    await b.setPinnedNoteDraft("from B", now(4)); await b.queuePinnedNoteOperation(now(4)); await controllerB.flush();
    await waitFor(() => a.pinnedNote.body === "from B");
    await a.setPinnedNoteDraft("undoable pinned note", now(6)); await a.queuePinnedNoteOperation(now(6)); await controllerA.flush();
    await waitFor(() => b.pinnedNote.body === "undoable pinned note");
    await a.undo(now(7)); await controllerA.flush(); await waitFor(() => b.pinnedNote.body === "from B");
    await a.redo(now(8)); await controllerA.flush(); await waitFor(() => b.pinnedNote.body === "undoable pinned note");

    controllerA.stop(); controllerB.stop();
    await a.command("offline A", "update", (nodes) => updateNode(nodes, "memo-a", { title: "offline-A" }, now(4)));
    await b.command("offline B", "update", (nodes) => updateNode(nodes, "memo-a", { title: "offline-B" }, now(5)));
    a = await TaskMemoV2ApplicationStore.open(persistenceA, [], { deviceId: "ignored" });
    controllerA = new TaskMemoV2SyncController(a, createFirebaseSyncAdapter(dbA, uid, "test", { emulator: true }));
    await controllerB.start(); await controllerB.flush(); await controllerA.start();
    await waitFor(() => a.nodes.find((node) => node.id === "memo-a")?.title === b.nodes.find((node) => node.id === "memo-a")?.title);

    await a.command("edit before undo", "update", (nodes) => updateNode(nodes, "memo-a", { title: "undo-target" }, now(6))); await controllerA.flush();
    await a.undo(now(7)); await controllerA.flush(); await a.redo(now(8)); await controllerA.flush();
    await waitFor(() => b.nodes.find((node) => node.id === "memo-a")?.title === "undo-target");
    expect(a.historyDepths).toEqual({ past: 6, future: 0 });

    for (let index = 0; index < 15; index += 1) await a.command(`bulk-${index}`, "update", (nodes) => updateNode(nodes, "memo-a", { body: String(index) }, now(10 + index)));
    expect(a.outbox).toHaveLength(15);
    await controllerA.flush(); await waitFor(() => { const node = b.nodes.find((item) => item.id === "memo-a"); return node?.type === "memo" && node.body === "14"; });
    controllerB.stop(); await controllerB.start();
    expect(a.outbox).toHaveLength(0); expect(controllerA.state.phase).toBe("synced");
    expect(a.nodes).toEqual(b.nodes);
  }, 30_000);

  it("prevents category subtree resurrection when an offline child edit races a purge", async () => {
    const uid = "purge-user"; const dbA = environment.authenticatedContext(uid).firestore() as unknown as Firestore; const dbB = environment.authenticatedContext(uid).firestore() as unknown as Firestore;
    const category: Node = { id: "category-a", type: "category", parentId: null, sortKey: "a", title: "Category", createdAt: now(0), updatedAt: now(0), deletedAt: null };
    const child = createNode([category], "memo", { title: "Child", parentId: "category-a" }, now(0), "memo-a")[1];
    const a = await TaskMemoV2ApplicationStore.open(new MemoryPersistence(), [category, child], { deviceId: "device-a" });
    const b = await TaskMemoV2ApplicationStore.open(new MemoryPersistence(), [category, child], { deviceId: "device-b" });
    await a.command("purge subtree", "purge", (nodes) => hardDeleteNode(nodes, "category-a", now(2)));
    await b.command("stale child edit", "update", (nodes) => updateNode(nodes, "memo-a", { title: "stale" }, now(3)));
    const ca = new TaskMemoV2SyncController(a, createFirebaseSyncAdapter(dbA, uid, "test", { emulator: true }));
    const cb = new TaskMemoV2SyncController(b, createFirebaseSyncAdapter(dbB, uid, "test", { emulator: true }));
    await cb.start(); await ca.start();
    await waitFor(() => Boolean(a.nodes.find((node) => node.id === "memo-a")?.purgedAt) && Boolean(b.nodes.find((node) => node.id === "memo-a")?.purgedAt));
    expect(a.nodes.find((node) => node.id === "category-a")?.purgedAt).toBeTruthy();
    expect(b.nodes.find((node) => node.id === "memo-a")?.purgedAt).toBeTruthy();
  }, 15_000);
});
