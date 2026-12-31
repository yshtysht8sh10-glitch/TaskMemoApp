// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { useTaskMemoSync } from './useTaskMemoSync';
import { createNodeHistory } from '../domain/nodeHistory';
import { IndexedDbTaskMemoApplicationJournal as Persistence } from '../sync/indexedDbApplicationStorage';
import { TaskMemoV2ApplicationStore as Store } from '../sync/taskMemoApplicationStore';
import { InMemoryRevisionServer } from '../sync/revisionModel';
import type { MemoNode } from '../models/node';
import type { SyncAdapter, VersionedNode } from '../sync/types';

const fake = vi.hoisted(() => ({ auth: undefined as undefined | ((user: { uid: string } | null) => void),
  version: 2 as 2 | 3 | 4, production: false, legacy: new Map<string, string>(),
  offline: false, gate: undefined as Promise<void> | undefined, auditGate: undefined as Promise<void> | undefined,
  events: [] as string[], subscriptions: new Map<string, { receive: (record: VersionedNode) => void | Promise<void>;
    applied: (source: 'cache' | 'server') => void; batch: (records: VersionedNode[]) => void | Promise<void> }>() }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' }, Alert: { alert: vi.fn() },
  AppState: { addEventListener: () => ({ remove: vi.fn() }) } }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => fake.legacy.get(key) ?? null,
  setItem: () => { throw Error('legacy writes forbidden'); }, removeItem: () => { throw Error('legacy deletes forbidden'); },
} }));
vi.mock('firebase/auth', () => ({ onAuthStateChanged: (_: unknown, callback: typeof fake.auth) => { fake.auth = callback; return () => {}; },
  signOut: vi.fn(), signInWithEmailAndPassword: vi.fn(), createUserWithEmailAndPassword: vi.fn() }));
vi.mock('../services/firebaseConfig', () => ({ firebaseConfiguration: () => ({ config: { projectId: 'taskmemoapp-dev' }, environment: fake.production ? 'production' : 'development', error: null }) }));
vi.mock('../services/firebaseClient', () => ({ getFirebaseClient: () => ({ auth: {}, db: { app: { options: { projectId: 'taskmemoapp-dev' } } } }) }));
vi.mock('../services/localV2Application', async () => {
  const { migrateLocalApplication } = await import('../sync/localApplication');
  return { openCommonLocalApplication: async () => {
    let raw: string | null = null;
    const store = await migrateLocalApplication({ loadCommitted: async () => raw, loadJournal: async () => null,
      writeAtomic: async (expected, value) => { if (raw !== expected) throw Error('CAS'); raw = value; },
      writeCommitted: async () => {}, writeJournal: async () => {}, clearJournal: async () => {} },
    { source: '[]', scope: 'anonymous', deviceId: 'anonymous', profile: { body: '', ideasEnabled: false } });
    return { scope: 'anonymous', store };
  } };
});
vi.mock('../sync/firebaseSyncAdapter', () => ({ createFirebaseSyncAdapter: (_: unknown, uid: string): SyncAdapter => {
  const server = new InMemoryRevisionServer();
  return {
    dataVersion: fake.version, dataVersionValid: true, connect: async () => { await fake.gate; if (fake.offline) throw { kind: 'offline', message: 'synthetic offline' }; },
    auditOutbox: async operations => { fake.events.push(`audit-start:${operations.length}`); await fake.auditGate;
      fake.events.push('audit-complete'); return { received: 0, missing: operations.length }; },
    upload: async operation => { fake.events.push('upload'); return server.apply(operation); },
    subscribe: (receive, _error, applied, batch) => { fake.subscriptions.set(uid, { receive, applied: applied!, batch: batch! }); return () => {}; },
  };
} }));

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, indexedDB: new IDBFactory() });
  fake.auth = undefined; fake.offline = false; fake.gate = undefined; fake.auditGate = undefined;
  fake.events = []; fake.subscriptions.clear();
  fake.version = 2; fake.production = false; fake.legacy.clear();
  vi.spyOn(window, 'alert').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
async function seed(uid: string, pending = false) {
  const p = await Persistence.open(`taskmemoapp-dev/${uid}`);
  const node: MemoNode = { id: `${uid}-memo`, type: 'memo', memoType: 'task', parentId: null, sortKey: 'a0', title: `cached ${uid}`, body: '',
    dueAt: null, duePreset: 'none', status: 'active', completedAt: null, deletedAt: null, createdAt: new Date(0), updatedAt: new Date(0) };
  const store = await Store.open(p, [node], { deviceId: `${uid}-device` });
  if (pending) await store.command('offline edit', 'update', nodes => nodes.map(n => ({ ...n, title: `pending ${uid}` })));
  return p;
}
async function mount() {
  let current!: ReturnType<typeof useTaskMemoSync>;
  function Probe() {
    const [history, setHistory] = useState(() => createNodeHistory([]));
    current = useTaskMemoSync(history, true, setHistory);
    return <div>{current.startup.showData ? history.nodes.map(n => n.title).join(',') : 'restoring'}</div>;
  }
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  await act(async () => { root.render(<Probe />); });
  const settle = async (check: () => void) => vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); check();
  });
  await settle(() => expect(fake.auth).toBeTypeOf('function'));
  return { host, current: () => current, settle, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

async function scopeRows(update?: Record<string, unknown>[]) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('taskmemo-v2-local-application');
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try {
    const tx = db.transaction('scopes', update ? 'readwrite' : 'readonly');
    const done = new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); });
    if (update) for (const row of update) tx.objectStore('scopes').put(row);
    const rows = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const request = tx.objectStore('scopes').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    await done; return rows;
  } finally { db.close(); }
}

async function seedCompletedArchive(scope: string) {
  const old = await Persistence.open(scope);
  const fixture = process.env.TASKMEMO_STARTUP_PRIVATE_FIXTURE;
  if (fixture) {
    // Optional Owner-provided raw input stays outside the repository; never log its contents.
    const raw = JSON.parse(readFileSync(fixture, 'utf8')) as {
      entries: { key: string; value: string }[]; indexedDb: { records: Record<string, unknown>[] } };
    const prior = raw.indexedDb.records.find(row => String(row.scope).endsWith('/data-v3') && row.recoveryCompleted);
    if (!prior) throw Error('private fixture lacks a completed prior scope');
    const sourceScope = String(prior.scope).replace(/\/data-v3$/, '');
    await scopeRows(raw.indexedDb.records.filter(row => row.scope === sourceScope || row === prior)
      .map(row => ({ ...row, scope: String(row.scope).replace(sourceScope, scope) })));
    for (const entry of raw.entries) if (entry.key.includes(encodeURIComponent(sourceScope)))
      fake.legacy.set(entry.key.replace(encodeURIComponent(sourceScope), encodeURIComponent(scope)), entry.value);
    return;
  }
  await Store.open(old, [], { deviceId: 'recovered', dataVersion: 2 });
  const envelope = JSON.parse((await old.loadCommitted())!);
  envelope.profile.features.migrationPending = false;
  const current = JSON.stringify(envelope);
  const archived = JSON.stringify({ ...envelope, sync: { ...envelope.sync, outbox: [{ opId: 'archived-never-resend' }] } });
  fake.legacy.set('@taskmemo/sync-v2/taskmemo-application/v2/'+encodeURIComponent(scope), archived);
  fake.legacy.set('@taskmemo/sync-v2/taskmemo-application-journal/v2/'+encodeURIComponent(scope), archived);
  const fingerprint = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([archived, archived]))))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
  await scopeRows([{ ...(await scopeRows())[0], committed: current, legacyFingerprint: fingerprint, recoveryCompleted: true,
    localRecoveryMode: false, selfRepairCompletedAt: '2026-12-29T00:00:00.000Z', preservedSelfRepairCommitted: current,
    preservedRecoveryCommitted: archived, preservedRecoveryJournal: archived,
    authoritativeRecoveryPlan: JSON.stringify({ version: 1, sourceFingerprint: fingerprint }) }]);
  await Persistence.openVersion3(scope, { nodes: [] });
}

it.each(['completed', 'pending', 'tampered', 'outbox'] as const)('runs the production guarded Ver4 hook with %s prior recovery evidence', async condition => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubEnv('EXPO_PUBLIC_GUARDED_RECOVERY_ENABLED', 'true');
  fake.production = true; fake.version = 4;
  const scope = 'taskmemoapp-dev/recovered';
  await seedCompletedArchive(scope);
  if (condition !== 'completed') {
    const rows = await scopeRows();
    const prior = rows.find(row => row.scope === scope+'/data-v3')!;
    if (condition === 'pending') prior.journal = prior.committed;
    else if (condition === 'tampered') prior.preservedRecoveryJournal = 'changed-evidence';
    else {
      const envelope = JSON.parse(String(prior.committed));
      envelope.sync.outbox.push({ opId: 'unsent-must-not-retire' });
      prior.committed = JSON.stringify(envelope);
    }
    await scopeRows(rows);
  }
  const before = JSON.stringify(await scopeRows()), legacyBefore = JSON.stringify([...fake.legacy]);
  const view = await mount();
  try {
    await act(async () => { fake.auth!({ uid: 'recovered' }); });
    if (condition === 'completed') {
      await view.settle(() => expect({ subscribed: fake.subscriptions.has('recovered'), error: view.current().error })
        .toEqual({ subscribed: true, error: null }));
      expect(view.current().startup.editable).toBe(false);
      await act(async () => { fake.subscriptions.get('recovered')!.applied('server'); });
      expect(view.current().startup.editable).toBe(true);
    } else {
      await view.settle(() => expect(view.current().applicationState).toBe('error'));
      expect(fake.subscriptions.size).toBe(0);
    }
    expect(JSON.stringify((await scopeRows()).filter(row => row.scope !== scope+'/data-v4')) === before).toBe(true);
    expect(JSON.stringify([...fake.legacy]) === legacyBefore).toBe(true);
    expect(fake.events).not.toContain('upload');
  } finally { await view.close(); }
  if (condition === 'completed') {
    fake.subscriptions.clear();
    const restarted = await mount();
    try {
      await act(async () => { fake.auth!({ uid: 'recovered' }); });
      await restarted.settle(() => expect(fake.subscriptions.has('recovered')).toBe(true));
      expect(restarted.current().startup.editable).toBe(false);
      await act(async () => { fake.subscriptions.get('recovered')!.applied('server'); });
      expect(restarted.current().startup.editable).toBe(true);
      expect(JSON.stringify((await scopeRows()).filter(row => row.scope !== scope+'/data-v4')) === before).toBe(true);
      expect(JSON.stringify([...fake.legacy]) === legacyBefore).toBe(true);
      expect(fake.events).not.toContain('upload');
    } finally { await restarted.close(); }
  }
});

it('renders restored Web account tasks before delayed Cloud and keeps editing gated until the server snapshot', async () => {
  await seed('early'); let release!: () => void; fake.gate = new Promise(resolve => { release = resolve; });
  const view = await mount();
  try {
    expect(view.host.textContent).toBe('restoring');
    await act(async () => { fake.auth!({ uid: 'early' }); });
    // The authenticated dataVer gate must succeed before any account cache is exposed.
    expect(view.host.textContent).toBe('restoring');
    expect(view.current().startup.showData).toBe(false);
    expect(fake.subscriptions.size).toBe(0);
    await act(async () => { release(); });
    await view.settle(() => expect(fake.subscriptions.has('early')).toBe(true));
    expect(view.host.textContent).toBe('cached early');
    expect(view.current().startup).toMatchObject({ showData: true, editable: false, canUseCache: false });
    await act(async () => { fake.subscriptions.get('early')!.applied('server'); });
    expect(view.current().startup.editable).toBe(true);
  } finally { release(); await view.close(); }
});

it('fails closed before an offline version gate, retains raw Outbox, and audits on authenticated reconnection', async () => {
  const p = await seed('pending', true); const before = await p.loadCommitted(); fake.offline = true;
  const view = await mount();
  try {
    await act(async () => { fake.auth!({ uid: 'pending' }); });
    await view.settle(() => expect(view.current().status).toBe('error'));
    expect(view.host.textContent).toBe('restoring');
    expect(view.current().startup.showData).toBe(false);
    expect(view.current().startup.editable).toBe(false);
    expect(await p.loadCommitted()).toBe(before);
    expect(await p.loadJournal()).toBeNull();
    expect(fake.subscriptions.size).toBe(0);
    await act(async () => { view.current().useCachedData(); await view.current().retrySync(); });
    expect(view.current().startup.editable).toBe(false);
    expect(await p.loadCommitted()).toBe(before);
    expect(JSON.parse((await p.loadCommitted())!).sync.outbox).toHaveLength(1);
    expect(fake.events).not.toContain('upload');
    fake.offline = false; let release!: () => void; fake.auditGate = new Promise(resolve => { release = resolve; });
    // Re-enter activation after the version gate becomes reachable; no controller existed before it.
    await act(async () => { fake.auth!({ uid: 'pending' }); });
    await view.settle(() => expect(fake.events).toContain('audit-start:1'));
    expect(fake.events).not.toContain('upload');
    await act(async () => { release(); });
    await vi.waitFor(async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); expect(JSON.parse((await p.loadCommitted())!).sync.outbox).toHaveLength(0); });
    expect(fake.events.indexOf('audit-complete')).toBeLessThan(fake.events.indexOf('upload'));
    expect(JSON.parse((await p.loadCommitted())!).sync.outbox).toHaveLength(0);
  } finally { await view.close(); }
});

it('keeps mismatching Journal protected and never displays or uploads the account cache', async () => {
  const p = await seed('journal'); const raw = (await p.loadCommitted())!;
  const journal = raw.replace('cached journal', 'unverified journal'); await p.writeJournal(journal);
  const view = await mount();
  try {
    await act(async () => { fake.auth!({ uid: 'journal' }); });
    await view.settle(() => expect(view.current().applicationState).toBe('error'));
    expect(view.host.textContent).toBe('restoring'); expect(view.current().startup.showData).toBe(false);
    expect(await p.loadCommitted()).toBe(raw); expect(await p.loadJournal()).toBe(journal);
    expect(fake.events).not.toContain('upload'); expect(fake.subscriptions.size).toBe(0);
  } finally { await view.close(); }
});

it('ignores retired account batch/server notifications while showing the newly authenticated scope', async () => {
  const a = await seed('account-a'); await seed('account-b'); const view = await mount();
  try {
    await act(async () => { fake.auth!({ uid: 'account-a' }); });
    await view.settle(() => expect(fake.subscriptions.has('account-a')).toBe(true));
    const retired = fake.subscriptions.get('account-a')!, before = await a.loadCommitted();
    let release!: () => void; fake.gate = new Promise(resolve => { release = resolve; });
    await act(async () => { fake.auth!({ uid: 'account-b' }); });
    expect(view.host.textContent).toBe('restoring');
    expect(view.current().startup.showData).toBe(false);
    const old = JSON.parse(before!).domain['account-a-memo'] as VersionedNode;
    await act(async () => { await retired.batch([{ ...old, revision: 9, value: { ...old.value, title: 'retired data' } }]); retired.applied('server'); });
    expect(view.host.textContent).toBe('restoring'); expect(view.current().startup.editable).toBe(false);
    expect(await a.loadCommitted()).toBe(before);
    await act(async () => { release(); });
    await view.settle(() => expect(view.host.textContent).toBe('cached account-b'));
    expect(view.current().startup.editable).toBe(false);
    expect(await a.loadCommitted()).toBe(before);
  } finally { await view.close(); }
});
