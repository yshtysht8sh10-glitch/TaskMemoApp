import { expect, it, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { IndexedDbTaskMemoApplicationJournal as Journal } from './indexedDbApplicationStorage';
import { TaskMemoV2ApplicationStore as Store } from './taskMemoApplicationStore';
import { TaskMemoV2SyncController as Controller } from './taskMemoV2SyncController';
import type { SyncAdapter, VersionedNode, VersionedPinnedNote, VersionedFeatures } from './types';
const legacy = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => legacy.get(key) ?? null,
  setItem: () => { throw Error('legacy write forbidden'); }, removeItem: () => { throw Error('legacy delete forbidden'); },
} }));
const identity = { revision: 3, lastOpId: 'cloud:3', lastDeviceId: 'cloud', lastLocalSeq: 3, operationType: 'update' as const };
const node: VersionedNode = { ...identity, value: { id: 'saved-task', type: 'memo', memoType: 'task', parentId: null,
  sortKey: 'a0', title: 'Cloud task', body: 'keep', status: 'active', dueAt: null, duePreset: 'none',
  completedAt: null, deletedAt: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(1).toISOString() } };
const pinnedNote: VersionedPinnedNote = { ...identity, value: { body: 'Cloud note' } };
const features: VersionedFeatures = { ...identity, value: { ideasEnabled: true } };
const baseline = { nodes: [node], pinnedNote, features, receiptDocumentCount: 5 };

it('starts a storage-empty Ver3 device from Cloud without uploading defaults or changing Cloud', async () => {
  legacy.clear(); const factory = new IDBFactory(), cloudBefore = JSON.stringify(baseline);
  const p = await Journal.openVersion3('demo/account', baseline, factory);
  const store = await Store.open(p, [], { deviceId: 'new-pc', dataVersion: 3 });
  expect(store.outbox).toEqual([]);
  const upload = vi.fn<SyncAdapter['upload']>();
  const controller = new Controller(store, { dataVersion: 3, dataVersionValid: true, connect: async () => {},
    auditOutbox: async () => ({ received: 0, missing: 0 }), upload,
    readPinnedNote: async () => pinnedNote, readFeatures: async () => features,
    subscribe: (_receive, onError, applied, batch) => {
      void Promise.resolve().then(async () => { await batch!([node]); applied!('server'); }).catch(onError);
      return () => {};
    },
  });
  try {
    await controller.start();
    await vi.waitFor(() => expect(controller.snapshotSource).toBe('server'));
    expect(store.nodes.map(n => n.title)).toEqual(['Cloud task']);
    expect(store.pinnedNote.body).toBe('Cloud note'); expect(store.ideasEnabled).toBe(true);
    expect(store.outbox).toEqual([]); expect(upload).not.toHaveBeenCalled();
    expect(JSON.stringify(baseline)).toBe(cloudBefore); expect(legacy.size).toBe(0);
    const raw = await p.loadCommitted();
    const reopened = await Journal.openVersion3('demo/account', baseline, factory);
    expect(await reopened.loadCommitted()).toBe(raw);
    const restart = await Store.open(reopened, [], { deviceId: 'ignored', dataVersion: 3 });
    expect(restart.nodes).toEqual(store.nodes); expect(restart.deviceId).toBe('new-pc');
    expect(restart.historyDepths).toEqual({ past: 0, future: 0 }); expect(restart.outbox).toEqual([]);
  } finally { controller.stop(); }
});

it('does not treat a legacy Journal without Committed as an empty device', async () => {
  legacy.clear(); const key = '@taskmemo/sync-v2/taskmemo-application-journal/v2/'+encodeURIComponent('demo/journal');
  legacy.set(key, '{keep original');
  try { await expect(Journal.openVersion3('demo/journal', baseline, new IDBFactory())).rejects.toThrow(/復旧|保存待ち/);
    expect(legacy.get(key)).toBe('{keep original');
  } finally { legacy.clear(); }
});

it('does not install a partial fresh scope when its atomic add fails', async () => {
  legacy.clear(); const factory = new IDBFactory();
  const fail = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => { throw Error('quota'); });
  try { await expect(Journal.openVersion3('demo/abort', baseline, factory)).rejects.toThrow('quota'); }
  finally { fail.mockRestore(); }
  const p = await Journal.openVersion3('demo/abort', baseline, factory);
  expect(await p.loadCommitted()).toBeNull(); expect(await p.loadJournal()).toBeNull();
});
