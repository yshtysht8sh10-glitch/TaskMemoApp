import { beforeEach, expect, it, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { dataVersion, versionedScope } from './dataVersion';
import { validateCompatibilityGate } from './compatibilityGate';
import { IndexedDbTaskMemoApplicationJournal as Journal } from './indexedDbApplicationStorage';
import { TaskMemoV2ApplicationStore as Store } from './taskMemoApplicationStore';
import { createFirebaseSyncAdapter } from './firebaseSyncAdapter';
import type { SyncOperation } from './types';

const legacy = vi.hoisted(() => new Map<string, string>());
const cloud = vi.hoisted(() => new Map<string, any>());
const interleave = vi.hoisted(() => ({ beforeRead: undefined as undefined | (() => Promise<void>) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => { await interleave.beforeRead?.(); return legacy.get(key) ?? null; },
  setItem: () => { throw Error('legacy write forbidden'); }, removeItem: () => { throw Error('legacy delete forbidden'); },
} }));
vi.mock('firebase/firestore', () => ({
  doc: (_db: unknown, ...parts: string[]) => parts.join('/'),
  getDocFromServer: async (path: string) => ({ exists: () => cloud.has(path), data: () => cloud.get(path) }),
  serverTimestamp: () => 'server-time',
  Timestamp: class {},
  runTransaction: async (_db: unknown, action: (tx: unknown) => Promise<unknown>) => {
    const pending = new Map<string, unknown>();
    const result = await action({
      get: async (path: string) => ({ exists: () => cloud.has(path), data: () => cloud.get(path) }),
      set: (path: string, value: unknown) => pending.set(path, value),
    });
    for (const [key, value] of pending) cloud.set(key, value);
    return result;
  },
}));

beforeEach(() => { legacy.clear(); cloud.clear(); interleave.beforeRead = undefined; });
const scope = 'synthetic-owner/uid';
const gate = { schemaVersion: 1, minimumSyncProtocol: 4, v1WritesAllowed: false, v2Enabled: true };
const api = () => createFirebaseSyncAdapter({ app: { options: { projectId: 'demo-taskmemo-v2' } } } as never, 'uid', 'test', { emulator: true });
async function rows(factory: IDBFactory) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open('taskmemo-v2-local-application');
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try {
    const tx = db.transaction('scopes', 'readonly'), request = tx.objectStore('scopes').getAll();
    return await new Promise<any[]>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  } finally { db.close(); }
}
async function settled3(factory: IDBFactory) {
  const p = await Journal.openVersion3(scope, { nodes: [] }, factory);
  await Store.open(p, [], { deviceId: 'old-device', dataVersion: 3 });
  const raw = (await p.loadCommitted())!, e = JSON.parse(raw);
  e.profile.pinnedNote.migrationPending = false; e.profile.features.migrationPending = false;
  await p.writeAtomic(raw, JSON.stringify(e));
  return p;
}

it('accepts known Ver4 while preserving Ver2/3 scopes and rejecting unknown versions', () => {
  expect(dataVersion(4)).toBe(4);
  expect(versionedScope(scope, 2)).toBe(scope); expect(versionedScope(scope, 3)).toBe(scope+'/data-v3');
  expect(versionedScope(scope, 4)).toBe(scope+'/data-v4');
  expect(validateCompatibilityGate(gate)).toEqual(gate);
  expect(() => dataVersion(5)).toThrow(/Ver/);
  expect(() => validateCompatibilityGate({ ...gate, minimumSyncProtocol: 5 })).toThrow();
});

it('opens a fresh Ver4 replica without creating operations or writing any older scope', async () => {
  const factory = new IDBFactory();
  const p = await Journal.openVersion4(scope, factory);
  expect(await p.loadCommitted()).toBeNull(); expect(await p.loadJournal()).toBeNull();
  const store = await Store.open(p, [], { deviceId: 'new-four', dataVersion: 4 });
  expect(store.outbox).toEqual([]); expect(store.nodes).toEqual([]);
  const committed = await p.loadCommitted();
  expect(JSON.parse(committed!).dataVersion).toBe(4);
  expect((await rows(factory)).map(r => r.scope)).toEqual([scope+'/data-v4']);
  expect(await (await Journal.openVersion4(scope, factory)).loadCommitted()).toBe(committed);
  expect(legacy.size).toBe(0);
});

it('retains quiescent Ver3 bytes and History without copying them into Ver4', async () => {
  const factory = new IDBFactory(), old = await settled3(factory), before = await old.loadCommitted();
  const oldRow = (await rows(factory))[0];
  const p = await Journal.openVersion4(scope, factory);
  expect(await old.loadCommitted()).toBe(before);
  expect((await rows(factory)).find(r => r.scope === scope+'/data-v3')).toEqual(oldRow);
  expect(await p.loadCommitted()).toBeNull();
});

it.each(['journal', 'outbox', 'dirty', 'migration', 'ownership', 'unknown', 'body', 'features'])('rejects active or inconsistent Ver3 %s without installing Ver4', async problem => {
  const factory = new IDBFactory(), old = await settled3(factory);
  const raw = (await old.loadCommitted())!, e = JSON.parse(raw);
  if (problem === 'outbox') e.sync.outbox.push({ opId: 'keep' });
  if (problem === 'dirty') e.profile.pinnedNote.dirtySince = '2026-12-29T00:00:00Z';
  if (problem === 'migration') e.profile.features.migrationPending = true;
  if (problem === 'ownership') e.ownershipRecoverySeed = {};
  if (problem === 'unknown') e.dataVersion = 99;
  if (problem === 'body') e.profile.pinnedNote.localBody = 'unsent';
  if (problem === 'features') e.profile.features.localIdeasEnabled = true;
  if (problem === 'journal') await old.writeJournal(raw);
  else await old.writeAtomic(raw, JSON.stringify(e));
  const before = await rows(factory);
  await expect(Journal.openVersion4(scope, factory)).rejects.toThrow();
  expect(await rows(factory)).toEqual(before);
});

it('does not ignore an active legacy Journal when IndexedDB is absent', async () => {
  const key = '@taskmemo/sync-v2/taskmemo-application-journal/v2/'+encodeURIComponent(scope);
  legacy.set(key, '{opaque old Journal');
  await expect(Journal.openVersion4(scope, new IDBFactory())).rejects.toThrow();
  expect(legacy.get(key)).toBe('{opaque old Journal');
});

it('marks Ver4 Node and receipt writes and latches unknown remote record versions', async () => {
  cloud.set('syncControl/current', { schemaVersion: 1, writesEnabled: true });
  cloud.set('users/uid/syncMetadataV2/compatibility', gate);
  const adapter = api(); await adapter.connect(); expect(adapter.dataVersion).toBe(4);
  const operation: SyncOperation = { opId: 'four:1', deviceId: 'four', localSeq: 1, targetNodeId: 'n', type: 'create', baseRevision: 0,
    payload: { node: { id: 'n', type: 'category', title: 'saved', parentId: null, sortKey: 'a0' } },
    createdAt: new Date(0).toISOString(), status: 'pending', attemptCount: 0, nextRetryAt: null, lastError: null };
  await adapter.upload(operation);
  expect(cloud.get('users/uid/nodesV2/n').dataVersion).toBe(4);
  expect(cloud.get('users/uid/syncOperationsV2/four:1').dataVersion).toBe(4);
  cloud.set('users/uid/profileV2/pinnedNote', { dataVersion: 5, record: {} });
  await expect(adapter.readPinnedNote!()).rejects.toThrow(); expect(adapter.dataVersionValid).toBe(false);
  await expect(adapter.upload({ ...operation, opId: 'four:2', localSeq: 2 })).rejects.toBeDefined();
  expect(cloud.has('users/uid/syncOperationsV2/four:2')).toBe(false);
});


async function putRow(factory: IDBFactory, row: any) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = factory.open('taskmemo-v2-local-application'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
  });
  try {
    const tx = db.transaction('scopes', 'readwrite'); tx.objectStore('scopes').put(row);
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });
  } finally { db.close(); }
}
async function completedArchive() {
  const factory = new IDBFactory(), old = await Journal.open(scope, factory);
  await Store.open(old, [], { deviceId: 'recovered', dataVersion: 2 });
  const raw = (await old.loadCommitted())!, e = JSON.parse(raw);
  e.profile.features.migrationPending = false; const current = JSON.stringify(e);
  const archived = JSON.stringify({ ...e, sync: { ...e.sync, outbox: [{ opId: 'keep-archived' }] } });
  const committedKey = '@taskmemo/sync-v2/taskmemo-application/v2/'+encodeURIComponent(scope);
  const journalKey = '@taskmemo/sync-v2/taskmemo-application-journal/v2/'+encodeURIComponent(scope);
  legacy.set(committedKey, archived); legacy.set(journalKey, archived);
  const fingerprint = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([archived, archived]))))].map(b => b.toString(16).padStart(2,'0')).join('');
  const row = { ...(await rows(factory))[0], committed: current, legacyFingerprint: fingerprint, recoveryCompleted: true,
    localRecoveryMode: false, selfRepairCompletedAt: '2026-12-29T00:00:00.000Z', preservedSelfRepairCommitted: current,
    preservedRecoveryCommitted: archived, preservedRecoveryJournal: archived,
    authoritativeRecoveryPlan: JSON.stringify({ version: 1, sourceFingerprint: fingerprint }) };
  await putRow(factory, row); await Journal.openVersion3(scope, { nodes: [] }, factory);
  return factory;
}

it('reuses the completed recovery proof without replaying or modifying archived Ver2/Ver3 bytes', async () => {
  const factory = await completedArchive(), before = await rows(factory), beforeLegacy = [...legacy.entries()];
  const p = await Journal.openVersion4(scope, factory);
  expect(await p.loadCommitted()).toBeNull(); expect(await p.loadJournal()).toBeNull();
  expect((await rows(factory)).filter(r => r.scope !== scope+'/data-v4')).toEqual(before);
  expect([...legacy.entries()]).toEqual(beforeLegacy);
});

it.each(['authoritativeRecoveryPlan', 'preservedRecoveryJournal'])('rejects changed Ver3 archive evidence %s', async key => {
  const factory = await completedArchive(); const row = (await rows(factory)).find(r => r.scope === scope+'/data-v3');
  row[key] = 'tampered'; await putRow(factory, row); const before = await rows(factory);
  await expect(Journal.openVersion4(scope, factory)).rejects.toThrow();
  expect(await rows(factory)).toEqual(before);
});

it('preserves prior scopes when Ver4 creation runs out of quota', async () => {
  const factory = new IDBFactory(); await settled3(factory); const before = await rows(factory);
  const fail = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => { throw Error('quota'); });
  try { await expect(Journal.openVersion4(scope, factory)).rejects.toThrow('quota'); }
  finally { fail.mockRestore(); }
  expect(await rows(factory)).toEqual(before);
});

it('rejects a prior-scope write between validation and Ver4 atomic creation', async () => {
  const factory = new IDBFactory(), prior = await settled3(factory); let reads = 0;
  interleave.beforeRead = async () => {
    if (++reads !== 7) return;
    const raw = (await prior.loadCommitted())!, e = JSON.parse(raw);
    e.sync.outbox.push({ opId: 'new-unsent-operation' });
    await prior.writeAtomic(raw, JSON.stringify(e));
  };
  await expect(Journal.openVersion4(scope, factory)).rejects.toThrow(/並行/);
  interleave.beforeRead = undefined;
  expect((await rows(factory)).some(r => r.scope === scope+'/data-v4')).toBe(false);
  expect(JSON.parse((await prior.loadCommitted())!).sync.outbox).toEqual([{ opId: 'new-unsent-operation' }]);
});

it('checks newly pending old operations even when Ver4 already exists', async () => {
  const factory = new IDBFactory(), prior = await settled3(factory);
  const p = await Journal.openVersion4(scope, factory); await Store.open(p, [], { deviceId: 'four', dataVersion: 4 });
  const fourBefore = await p.loadCommitted(), raw = (await prior.loadCommitted())!, e = JSON.parse(raw);
  e.sync.outbox.push({ opId: 'old-device-unsent' }); await prior.writeAtomic(raw, JSON.stringify(e));
  await expect(Journal.openVersion4(scope, factory)).rejects.toThrow();
  expect(await p.loadCommitted()).toBe(fourBefore);
});

it('does not treat another UID scope as an import source', async () => {
  const factory = new IDBFactory(), prior = await settled3(factory), before = await prior.loadCommitted();
  const other = await Journal.openVersion4('synthetic-owner/other-user', factory);
  expect(await other.loadCommitted()).toBeNull(); expect(await prior.loadCommitted()).toBe(before);
});

it('refuses a Ver4 transaction before connect and latches generation changes after connect', async () => {
  cloud.set('syncControl/current', { schemaVersion: 1, writesEnabled: true }); cloud.set('users/uid/syncMetadataV2/compatibility', gate);
  const adapter = api();
  const operation: SyncOperation = { opId: 'direct:1', deviceId: 'direct', localSeq: 1, targetNodeId: 'n', type: 'create', baseRevision: 0,
    payload: { node: { id: 'n', title: 'keep' } }, createdAt: new Date(0).toISOString(), status: 'pending', attemptCount: 0, nextRetryAt: null, lastError: null };
  await expect(adapter.upload(operation)).rejects.toBeDefined(); expect(cloud.has('users/uid/syncOperationsV2/direct:1')).toBe(false);
  const connected = api(); await connected.connect();
  cloud.set('users/uid/syncMetadataV2/compatibility', { ...gate, minimumSyncProtocol: 3 });
  await expect(connected.connect()).rejects.toBeDefined(); expect(connected.dataVersionValid).toBe(false);
  cloud.set('users/uid/syncMetadataV2/compatibility', gate);
  await expect(connected.connect()).rejects.toBeDefined();
});


it('does not reopen Ver3 or enable a Ver2 scope after this account has a Ver4 sibling', async () => {
  const factory = new IDBFactory(), p = await Journal.openVersion4(scope, factory);
  const current = await Store.open(p, [], { deviceId: 'four', dataVersion: 4 });
  const before = await p.loadCommitted();
  await expect(Journal.openVersion3(scope, { nodes: [] }, factory)).rejects.toThrow(/Ver4/);
  const old = await Journal.open(scope, factory);
  await expect(old.assertNoVersion3Sibling()).rejects.toThrow(/Ver3/);
  expect(await p.loadCommitted()).toBe(before); expect(current.outbox).toEqual([]);
});


it.each(['taskmemo-application', 'taskmemo-application-journal'])('does not ignore an existing Ver4 localStorage %s original', async kind => {
  const key = '@taskmemo/sync-v2/'+kind+'/v2/'+encodeURIComponent(scope+'/data-v4');
  legacy.set(key, '{unknown-current-generation-original');
  await expect(Journal.openVersion4(scope, new IDBFactory())).rejects.toThrow(/Ver4/);
  expect(legacy.get(key)).toBe('{unknown-current-generation-original');
});
