import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertFails, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDocFromServer, setDoc, writeBatch } from 'firebase/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Node } from '../src/models/node';
import { serializeTaskMemoBackup, type TaskMemoBackupSettings } from '../src/services/nodeBackup';
import { nodeToV2Value } from '../src/sync/nodeV2Codec';
import { createRoutineCloudMigrationPlan, executeRoutineCloudMigration, type RoutineCloudMigrationAdapter } from './lib/routineCloudMigration.mjs';
import { createRoutineCloudRestAdapter } from './lib/routineCloudRestAdapter.mjs';

// No SDK/REST construction or credential discovery unless ALL isolation conditions hold.
const projectId = 'demo-taskmemo-v2';
const host = process.env.FIRESTORE_EMULATOR_HOST ?? '';
const enabled = process.env.TASKMEMO_ROUTINE_MIGRATION_EMULATOR === '1' &&
  /^(127\.0\.0\.1|localhost):\d{2,5}$/.test(host) &&
  (process.env.GCLOUD_PROJECT === projectId || process.env.GOOGLE_CLOUD_PROJECT === projectId) &&
  ![process.env.GCLOUD_PROJECT, process.env.GOOGLE_CLOUD_PROJECT].some(value => value && value !== projectId);
const at = new Date('2026-12-29T12:00:00Z');
const gate = { schemaVersion: 1, minimumSyncProtocol: 3, v1WritesAllowed: false, v2Enabled: true };
const settings: TaskMemoBackupSettings = { listDisplay: { visibleGroupIds: ['overdue', 'am'], showPinnedNote: true,
  todayGranularity: 'threePart', pinnedNoteHeight: 180 }, treeDisplay: { showCompletedMemos: false },
  reminders: { enabled: false, sameDay: false, dayBefore: false }, theme: 'light', features: { ideasEnabled: true } };

describe.runIf(enabled)('isolated Routine administrative migration REST → authenticated SDK', () => {
  let environment: RulesTestEnvironment;
  const archives: string[] = [];
  beforeAll(async () => {
    const [hostname, port] = host.split(':');
    environment = await initializeTestEnvironment({ projectId, firestore: { host: hostname, port: Number(port),
      rules: readFileSync('firestore.rules', 'utf8') } });
  });
  afterAll(async () => {
    await environment?.cleanup();
    for (const archive of archives) rmSync(archive, { recursive: true }); // Only paths returned by mkdtemp below.
  });
  async function fixture(uid: string) {
    const identity = { projectId, uid, migrationId: `synthetic-${uid}` };
    const base = { createdAt: at, updatedAt: at, deletedAt: null };
    const nodes: Node[] = [
      { ...base, id: 'root', type: 'category', categoryKind: 'routineRoot', parentId: null, sortKey: 'a0', title: 'Synthetic' },
      { ...base, id: 'routine:100%日本語', type: 'memo', parentId: 'root', sortKey: 'a0', title: 'Synthetic Routine', body: '',
        dueAt: at, duePreset: 'custom', status: 'active', completedAt: null, repeatRule: { frequency: 'day', interval: 1, startsOn: '2026-12-28' } },
      { ...base, id: 'normal', type: 'memo', parentId: null, sortKey: 'a1', title: 'Synthetic normal', body: 'preserve',
        dueAt: null, duePreset: 'none', status: 'active', completedAt: null },
    ];
    const wrapper = (value: unknown, id: string) => ({ ownerUid: uid, schemaVersion: 2, dataVersion: 3,
      record: { value, revision: 7, lastOpId: `original:${id}`, lastDeviceId: 'synthetic-old', lastLocalSeq: 7, operationType: 'update' } });
    const oldReceipt = { ownerUid: uid, schemaVersion: 2, dataVersion: 3, originalSyntheticEvidence: 'unchanged' };
    await environment.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await setDoc(doc(db, 'syncControl/current'), { schemaVersion: 1, writesEnabled: true });
      await setDoc(doc(db, `users/${uid}/syncMetadataV2/compatibility`), gate);
      for (const node of nodes) await setDoc(doc(db, `users/${uid}/nodesV2`, node.id), wrapper(nodeToV2Value(node), node.id));
      await setDoc(doc(db, `users/${uid}/profileV2/pinnedNote`), wrapper({ body: 'synthetic pinned' }, 'pinnedNote'));
      await setDoc(doc(db, `users/${uid}/profileV2/features`), wrapper({ ideasEnabled: true }, 'features'));
      await setDoc(doc(db, `users/${uid}/syncOperationsV2/original`), oldReceipt);
    });
    const archiveDirectory = mkdtempSync(join(tmpdir(), 'taskmemo-synthetic-migration-')); archives.push(archiveDirectory);
    const adapter = createRoutineCloudRestAdapter({ identity, expectedProject: projectId, token: '', archiveDirectory,
      writeEnabled: true, emulatorHost: host }) as RoutineCloudMigrationAdapter;
    const snapshot = await adapter.readSnapshot({ includeReceipts: true });
    const plan = createRoutineCloudMigrationPlan({ identity, snapshot, asOf: at.toISOString(), timeZone: 'Asia/Tokyo',
      sourceRaw: serializeTaskMemoBackup(nodes, { body: 'synthetic pinned', updatedAt: at }, settings, at) });
    return { identity, adapter, plan, snapshot, oldReceipt };
  }

  it('preserves originals, fences old writers, and exposes literal child IDs to two authenticated SDK clients', async () => {
    const f = await fixture('migration-sdk-apply');
    const uid = f.identity.uid;
    const db = environment.authenticatedContext(uid, { syntheticClient: 'A' }).firestore();
    const peer = environment.authenticatedContext(uid, { syntheticClient: 'B' }).firestore();
    const originalNormal = (await getDocFromServer(doc(db, `users/${uid}/nodesV2/normal`))).data()!;
    let observedFence = false;
    const adapter: RoutineCloudMigrationAdapter = { ...f.adapter, commit: async writes => {
      await f.adapter.commit(writes);
      if (writes.some(w => w.update?.fields.v2Enabled?.booleanValue === false)) {
        observedFence = true;
        await assertFails(setDoc(doc(db, `users/${uid}/nodesV2/normal`), originalNormal));
      }
    } };
    await executeRoutineCloudMigration(f.plan, adapter, { mode: 'apply' });
    expect(observedFence).toBe(true);
    const final = await f.adapter.readSnapshot({ includeReceipts: true });
    const original = f.snapshot.nodes.find(d => d.name.endsWith('/normal'))!;
    expect(final.nodes.find(d => d.name.endsWith('/normal'))!.fields.record).toEqual(original.fields.record);
    const parent = (await getDocFromServer(doc(db, `users/${uid}/nodesV2`, 'routine:100%日本語'))).data()!;
    expect(parent.record.revision).toBe(8); expect(parent.record.lastOpId).toContain('migration:');
    expect(parent.record.value.nodeRole).toBe('routineDefinition');
    for (const id of ['pinnedNote', 'features']) expect((await getDocFromServer(doc(peer, `users/${uid}/profileV2/${id}`))).data()?.dataVersion).toBe(4);
    expect((await getDocFromServer(doc(peer, `users/${uid}/syncOperationsV2/original`))).data()).toEqual(f.oldReceipt);
    await assertFails(setDoc(doc(db, `users/${uid}/nodesV2/normal`), originalNormal));
    const childDocument = final.nodes.find(d => !!d.fields.record.mapValue.fields.value.mapValue.fields.routineOriginalDate)!;
    const childId = childDocument.fields.record.mapValue.fields.value.mapValue.fields.id.stringValue;
    expect(childDocument.name.endsWith(`/${childId}`)).toBe(true);
    expect(childId).toContain(':'); expect(childId).toContain(encodeURIComponent('routine:100%日本語'));
    const childRef = doc(db, `users/${uid}/nodesV2`, childId);
    let child = (await getDocFromServer(childRef)).data()!;
    expect(child.record.value.id).toBe(childId);
    const origin = { routineId: child.record.value.routineId, routineOriginalDate: child.record.value.routineOriginalDate };
    for (const [index, status] of ['completed', 'active'].entries()) {
      const opId = `synthetic-sdk:${index + 1}`;
      const value = { ...child.record.value, body: 'SDK edited', status, completedAt: status === 'completed' ? at.toISOString() : null };
      if (status === 'completed') value.routineResult = 'completed'; else delete value.routineResult;
      const record = { ...child.record, value, revision: child.record.revision + 1, lastOpId: opId, lastDeviceId: 'synthetic-sdk', lastLocalSeq: index + 1 };
      const operation = { opId, deviceId: 'synthetic-sdk', localSeq: index + 1, targetNodeId: childId, type: 'update', baseRevision: child.record.revision,
        payload: { node: value }, createdAt: at.toISOString(), status: 'pending', attemptCount: 0 };
      const batch = writeBatch(db);
      batch.set(childRef, { ...child, record });
      batch.set(doc(db, `users/${uid}/syncOperationsV2`, opId), { ownerUid: uid, schemaVersion: 2, dataVersion: 4, operation, acknowledgement: { opId } });
      await batch.commit();
      child = (await getDocFromServer(doc(peer, `users/${uid}/nodesV2`, childId))).data()!;
      expect(child.record.value).toMatchObject({ ...origin, status, body: 'SDK edited' });
      expect((await getDocFromServer(doc(peer, `users/${uid}/syncOperationsV2`, opId))).exists()).toBe(true);
    }
  }, 30000);

  it('restores exact original fields and removes generated children after failure before activation', async () => {
    const f = await fixture('migration-sdk-rollback');
    const failing: RoutineCloudMigrationAdapter = { ...f.adapter, commit: async writes => {
      if (writes.some(w => w.update?.fields.minimumSyncProtocol?.integerValue === '4')) throw Error('synthetic activation failure');
      await f.adapter.commit(writes);
    } };
    await expect(executeRoutineCloudMigration(f.plan, failing, { mode: 'apply' })).rejects.toThrow('synthetic activation failure');
    await executeRoutineCloudMigration(f.plan, f.adapter, { mode: 'rollback' });
    const restored = await f.adapter.readSnapshot({ includeReceipts: true });
    const fields = (docs: typeof restored.nodes) => docs.map(d => ({ name: d.name, fields: d.fields })).sort((a, b) => a.name.localeCompare(b.name));
    expect(fields(restored.nodes)).toEqual(fields(f.snapshot.nodes));
    expect(fields(restored.profiles)).toEqual(fields(f.snapshot.profiles));
    expect(restored.gate.fields).toEqual(f.snapshot.gate.fields);
    expect(restored.receipts).toEqual(f.snapshot.receipts);
    const db = environment.authenticatedContext(f.identity.uid).firestore();
    expect((await getDocFromServer(doc(db, `users/${f.identity.uid}/nodesV2/normal`))).data()?.dataVersion).toBe(3);
  }, 30000);
});


