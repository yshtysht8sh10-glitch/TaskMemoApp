import { expect, it } from 'vitest';
import type { Node } from '../../src/models/node';
import { serializeNodeBackup, serializeTaskMemoBackup, type TaskMemoBackupSettings } from '../../src/services/nodeBackup';
import { nodeToV2Value } from '../../src/sync/nodeV2Codec';
import { firestoreFields, canonicalJson } from './productionAdmin.mjs';
import { createRoutineCloudMigrationPlan, executeRoutineCloudMigration, type CloudSnapshot,
  type RoutineCloudMigrationAdapter, type TypedDocument, type RestWrite } from './routineCloudMigration.mjs';

const identity = { projectId: 'demo-taskmemo-migration', uid: 'synthetic-owner', migrationId: 'migration-test' };
const prefix = `projects/${identity.projectId}/databases/(default)/documents/users/${identity.uid}`;
const now = new Date('2026-12-29T12:00:00Z');
const timestamp = (n: number) => `2026-12-29T12:00:${String(Math.floor(n / 1000)).padStart(2, '0')}.${String(n % 1000).padStart(3, '0')}Z`;
function fixture(days = 3) {
  const base = { createdAt: now, updatedAt: now, deletedAt: null };
  const start = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  const nodes: Node[] = [
    { ...base, id: 'root', type: 'category', categoryKind: 'routineRoot', parentId: null, sortKey: 'a0', title: 'R' },
    { ...base, id: 'routine', type: 'memo', parentId: 'root', sortKey: 'a0', title: 'R', body: '', dueAt: now,
      duePreset: 'custom', status: 'active', completedAt: null, repeatRule: { frequency: 'day', interval: 1, startsOn: start } },
    { ...base, id: 'normal', type: 'memo', memoType: 'task', parentId: null, sortKey: 'a1', title: 'N', body: 'keep',
      duePreset: 'none', dueAt: null, status: 'active', completedAt: null },
  ];
  const doc = (name: string, value: unknown): TypedDocument => ({ name, fields: firestoreFields(value), updateTime: timestamp(0), createTime: timestamp(0) });
  const snapshot: CloudSnapshot = { ...identity,
    nodes: nodes.map(n => doc(`${prefix}/nodesV2/${n.id}`, { ownerUid: identity.uid, schemaVersion: 2, dataVersion: 3,
      record: { value: nodeToV2Value(n), revision: 7, lastOpId: `old:${n.id}`, lastDeviceId: 'old-device', lastLocalSeq: 7, operationType: 'update' } })),
    profiles: [], gate: doc(`${prefix}/syncMetadataV2/compatibility`, { schemaVersion: 1, minimumSyncProtocol: 3, v1WritesAllowed: false, v2Enabled: true }),
    receipts: [doc(`${prefix}/syncOperationsV2/old:normal`, { ownerUid: identity.uid })],
  };
  const plan = createRoutineCloudMigrationPlan({ identity, sourceRaw: serializeNodeBackup(nodes, now), asOf: now.toISOString(), timeZone: 'Asia/Tokyo', snapshot });
  return { plan, snapshot };
}

function memory(snapshot: CloudSnapshot) {
  const docs = new Map([...snapshot.nodes, ...snapshot.profiles, snapshot.gate, ...(snapshot.receipts ?? [])].map(d => [d.name, structuredClone(d)]));
  let tick = 1, commits = 0, backup = false;
  const state = { failBefore: 0, loseResponse: 0, failActivation: false, batches: [] as RestWrite[][] };
  const adapter: RoutineCloudMigrationAdapter = {
    saveBackupCreateOnly: async () => { backup = true; },
    readSnapshot: async ({ includeReceipts }) => ({ ...identity,
      nodes: [...docs.values()].filter(d => d.name.startsWith(`${prefix}/nodesV2/`)),
      profiles: [...docs.values()].filter(d => d.name.startsWith(`${prefix}/profileV2/`)),
      gate: docs.get(snapshot.gate.name)!,
      ...(includeReceipts ? { receipts: [...docs.values()].filter(d => d.name.startsWith(`${prefix}/syncOperationsV2/`)) } : {}),
    }),
    commit: async writes => {
      expect(backup).toBe(true); commits++;
      if (commits === state.failBefore || (state.failActivation && writes.some(w => w.update?.fields.minimumSyncProtocol?.integerValue === '4')))
        throw Error('synthetic commit failure');
      for (const write of writes) {
        const name = write.update?.name ?? write.delete!;
        const current = docs.get(name);
        if (write.currentDocument.exists === false ? !!current : current?.updateTime !== write.currentDocument.updateTime) throw Error('CAS');
      }
      state.batches.push(structuredClone(writes));
      for (const write of writes) {
        const name = write.update?.name ?? write.delete!;
        if (write.delete) docs.delete(name);
        else docs.set(name, { ...write.update!, updateTime: timestamp(tick++), createTime: docs.get(name)?.createTime ?? timestamp(tick) });
      }
      if (commits === state.loseResponse) throw Error('response lost');
    },
  };
  return { adapter, docs, state };
}

it('migrates 918+ children in fenced batches and preserves ordinary revisions and receipts', async () => {
  const { plan, snapshot } = fixture(920), f = memory(snapshot);
  const receipt = canonicalJson(snapshot.receipts);
  await executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' });
  const final = await f.adapter.readSnapshot({ includeReceipts: true });
  expect(final.nodes.length).toBeGreaterThan(918); expect(canonicalJson(final.receipts)).toBe(receipt);
  expect(f.state.batches.every(batch => batch.length <= 450)).toBe(true);
  expect(final.gate.fields.minimumSyncProtocol.integerValue).toBe('4');
  for (const document of final.nodes) {
    const id = document.fields.record.mapValue.fields.value.mapValue.fields.id.stringValue;
    expect(document.name.slice(`${prefix}/nodesV2/`.length)).toBe(id);
  }
  const ordinary = final.nodes.find(d => d.name.endsWith('/normal'))!;
  expect(ordinary.fields.record).toEqual(snapshot.nodes.find(d => d.name.endsWith('/normal'))!.fields.record);
  const parent = final.nodes.find(d => d.name.endsWith('/routine'))!;
  expect(parent.fields.record.mapValue.fields.revision.integerValue).toBe('8');
  expect(parent.fields.record.mapValue.fields.lastOpId.stringValue).toContain('migration:');
});

it('resumes an exact original/applied mixture after a failed batch and refuses an outside write', async () => {
  const { plan, snapshot } = fixture(920), f = memory(snapshot);
  f.state.failBefore = 3;
  await expect(executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' })).rejects.toThrow();
  f.state.failBefore = 0;
  await executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' });
  const other = memory(snapshot); other.state.failBefore = 2;
  await expect(executeRoutineCloudMigration(plan, other.adapter, { mode: 'apply' })).rejects.toThrow();
  other.state.failBefore = 0;
  const normal = other.docs.get(`${prefix}/nodesV2/normal`)!;
  normal.fields = { ...normal.fields, outsideWriter: { booleanValue: true } };
  await expect(executeRoutineCloudMigration(plan, other.adapter, { mode: 'apply' })).rejects.toThrow(/difference|unexpected|changed/i);
});

it('confirms a committed batch after response loss instead of duplicating its provenance', async () => {
  const { plan, snapshot } = fixture(), f = memory(snapshot); f.state.loseResponse = 2;
  await executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' });
  const final = await f.adapter.readSnapshot({ includeReceipts: true });
  expect(final.gate.fields.minimumSyncProtocol.integerValue).toBe('4');
  expect(final.nodes.find(d => d.name.endsWith('/routine'))!.fields.record.mapValue.fields.revision.integerValue).toBe('8');
});

it('restores original typed documents before activation and refuses ordinary rollback after activation', async () => {
  const { plan, snapshot } = fixture(), f = memory(snapshot); f.state.failActivation = true;
  await expect(executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' })).rejects.toThrow();
  f.state.failActivation = false;
  await executeRoutineCloudMigration(plan, f.adapter, { mode: 'rollback' });
  const restored = await f.adapter.readSnapshot({ includeReceipts: true });
  expect(restored.nodes.map(d => ({ name: d.name, fields: d.fields })).sort((a, b) => a.name.localeCompare(b.name)))
    .toEqual(snapshot.nodes.map(d => ({ name: d.name, fields: d.fields })).sort((a, b) => a.name.localeCompare(b.name)));
  expect(restored.gate.fields).toEqual(snapshot.gate.fields);
  const count = f.state.batches.length;
  expect((await executeRoutineCloudMigration(plan, f.adapter, { mode: 'rollback' })).state).toBe('rolled-back');
  expect(f.state.batches).toHaveLength(count);
  await expect(executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' })).rejects.toThrow(/updateTime/);
  const activated = memory(snapshot);
  await executeRoutineCloudMigration(plan, activated.adapter, { mode: 'apply' });
  await expect(executeRoutineCloudMigration(plan, activated.adapter, { mode: 'rollback' })).rejects.toThrow(/activation|activated/i);
});

it('rejects wrong scope, source mismatch and mutated plans before any commit', async () => {
  const { plan, snapshot } = fixture();
  expect(() => createRoutineCloudMigrationPlan({ identity: { ...identity, uid: 'other' }, sourceRaw: plan.sourceRaw,
    asOf: now.toISOString(), timeZone: 'Asia/Tokyo', snapshot })).toThrow();
  const f = memory(snapshot), changed = structuredClone(plan); changed.identity.uid = 'other';
  await expect(executeRoutineCloudMigration(changed, f.adapter, { mode: 'apply' })).rejects.toThrow();
  expect(f.state.batches).toEqual([]);
  const bad = structuredClone(snapshot); bad.nodes[0].fields.record.mapValue.fields.value.mapValue.fields.title = { stringValue: 'different' };
  expect(() => createRoutineCloudMigrationPlan({ identity, sourceRaw: plan.sourceRaw, asOf: now.toISOString(), timeZone: 'Asia/Tokyo', snapshot: bad })).toThrow();
});

it('stops a permanent commit failure even when snapshot readTime changes on every read', async () => {
  const { plan, snapshot } = fixture(), f = memory(snapshot);
  let reads = 0, commits = 0;
  const adapter: RoutineCloudMigrationAdapter = { ...f.adapter,
    readSnapshot: async options => ({ ...await f.adapter.readSnapshot(options), readTime: timestamp(++reads) }),
    commit: async () => { commits++; throw Error('permission-denied'); },
  };
  await expect(executeRoutineCloudMigration(plan, adapter, { mode: 'apply' })).rejects.toThrow('permission-denied');
  expect(commits).toBe(1); expect(reads).toBe(2);
});

it('preserves typed opaque envelope metadata and profile provenance while upgrading their data version', async () => {
  const { plan: old, snapshot } = fixture();
  const settings: TaskMemoBackupSettings = { listDisplay: { visibleGroupIds: ['overdue'], showPinnedNote: true, todayGranularity: 'today', pinnedNoteHeight: 180 },
    treeDisplay: { showCompletedMemos: true }, reminders: { enabled: false, sameDay: false, dayBefore: false }, theme: 'dark', features: { ideasEnabled: true } };
  // Preserve legacy absence of memoType; decoding and reserializing would add a default.
  const sourceRaw = serializeTaskMemoBackup(JSON.parse(old.sourceRaw).nodes as Node[], { body: 'pinned', updatedAt: now }, settings, now);
  snapshot.nodes[0].fields.opaqueInteger = { integerValue: '9007199254740993' };
  snapshot.nodes[1].fields.record.mapValue.fields.opaqueTimestamp = { timestampValue: '2026-12-29T12:00:00.123456789Z' };
  snapshot.profiles = ['pinnedNote', 'features'].map((id, i) => ({ name: `${prefix}/profileV2/${id}`, updateTime: timestamp(0),
    fields: firestoreFields({ ownerUid: identity.uid, schemaVersion: 2, dataVersion: 3,
      record: { value: i === 0 ? { body: 'pinned' } : { ideasEnabled: true }, revision: 12, lastOpId: `profile:${id}`, lastDeviceId: 'old', lastLocalSeq: 19 } }) }));
  const plan = createRoutineCloudMigrationPlan({ identity, sourceRaw, snapshot, asOf: now.toISOString(), timeZone: 'Asia/Tokyo' });
  const f = memory(snapshot); await executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' });
  expect(f.docs.get(snapshot.nodes[0].name)!.fields.opaqueInteger).toEqual(snapshot.nodes[0].fields.opaqueInteger);
  expect(f.docs.get(snapshot.nodes[1].name)!.fields.record.mapValue.fields.opaqueTimestamp)
    .toEqual(snapshot.nodes[1].fields.record.mapValue.fields.opaqueTimestamp);
  for (const doc of snapshot.profiles) {
    expect(f.docs.get(doc.name)!.fields).toEqual({ ...doc.fields, dataVersion: { integerValue: '4' } });
  }
});

it('preserves every receipt and refuses changed evidence or backup failure before fencing', async () => {
  const { plan, snapshot } = fixture(), f = memory(snapshot);
  f.docs.get(snapshot.receipts![0].name)!.updateTime = timestamp(999);
  await expect(executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' })).rejects.toThrow(/Receipt/);
  expect(f.state.batches).toEqual([]);
  const other = memory(snapshot);
  other.adapter.saveBackupCreateOnly = async () => { throw Error('backup is not durable'); };
  await expect(executeRoutineCloudMigration(plan, other.adapter, { mode: 'apply' })).rejects.toThrow(/backup/);
  expect(other.state.batches).toEqual([]);
});

it('binds the fence to the exact as-of plan even if source and migration ID are reused', async () => {
  const { plan, snapshot } = fixture(), f = memory(snapshot); f.state.failBefore = 2;
  await expect(executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' })).rejects.toThrow();
  const different = createRoutineCloudMigrationPlan({ identity, sourceRaw: plan.sourceRaw, snapshot,
    asOf: '2026-12-30T12:00:00Z', timeZone: 'Asia/Tokyo' });
  f.state.failBefore = 0;
  await expect(executeRoutineCloudMigration(different, f.adapter, { mode: 'apply' })).rejects.toThrow(/Gate|fence/);
});

it('accepts legacy omitted/Ver2 envelopes under the Ver3 gate and rejects newer node/profile versions', async () => {
  const { plan: old, snapshot } = fixture();
  delete snapshot.nodes[0].fields.dataVersion;
  snapshot.nodes[1].fields.dataVersion = { integerValue: '2' };
  const settings: TaskMemoBackupSettings = { listDisplay: { visibleGroupIds: ['overdue'], showPinnedNote: true, todayGranularity: 'today', pinnedNoteHeight: 180 },
    treeDisplay: { showCompletedMemos: true }, reminders: { enabled: false, sameDay: false, dayBefore: false }, theme: 'system', features: { ideasEnabled: false } };
  const sourceRaw = serializeTaskMemoBackup(JSON.parse(old.sourceRaw).nodes as Node[], { body: '', updatedAt: now }, settings, now);
  snapshot.profiles = ['pinnedNote', 'features'].map((id, index) => ({ name: `${prefix}/profileV2/${id}`, updateTime: timestamp(0),
    fields: firestoreFields({ ownerUid: identity.uid, schemaVersion: 2,
      record: { value: index === 0 ? { body: '' } : { ideasEnabled: false }, revision: 2, lastOpId: `old:${id}`, lastDeviceId: 'old', lastLocalSeq: 2 } }) }));
  const input = { identity, sourceRaw, snapshot, asOf: now.toISOString(), timeZone: 'Asia/Tokyo' as const };
  const plan = createRoutineCloudMigrationPlan(input), f = memory(snapshot);
  await executeRoutineCloudMigration(plan, f.adapter, { mode: 'apply' });
  const final = await f.adapter.readSnapshot({ includeReceipts: true });
  expect([...final.nodes, ...final.profiles].every(doc => doc.fields.dataVersion.integerValue === '4')).toBe(true);
  expect(plan.originals.nodes.find(doc => doc.name === snapshot.nodes[0].name)!.fields.dataVersion).toBeUndefined();
  const newerNode = structuredClone(snapshot); newerNode.nodes[0].fields.dataVersion = { integerValue: '4' };
  expect(() => createRoutineCloudMigrationPlan({ ...input, snapshot: newerNode })).toThrow();
  const newerProfile = structuredClone(snapshot); newerProfile.profiles[0].fields.dataVersion = { integerValue: '99' };
  expect(() => createRoutineCloudMigrationPlan({ ...input, snapshot: newerProfile })).toThrow();
});
