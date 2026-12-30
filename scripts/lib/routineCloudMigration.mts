import { createHash } from 'node:crypto';
import { prepareRoutineTaskMigration } from '../prepare-routine-task-migration.mjs';
import { decodeFirestoreFields } from './readOnlyFirestoreSnapshot.mjs';
import { canonicalJson, firestoreFields } from './productionAdmin.mjs';

// REST values remain typed JSON. Unknown timestamp/integer/bytes encodings are retained verbatim.
type Fields = Record<string, any>;
export type TypedDocument = { name: string; fields: Fields; updateTime: string; createTime?: string };
export type CloudSnapshot = { projectId: string; uid: string; nodes: TypedDocument[]; profiles: TypedDocument[];
  gate: TypedDocument; receipts?: TypedDocument[] };
export type RestWrite = { update?: { name: string; fields: Fields }; delete?: string;
  currentDocument: { updateTime?: string; exists?: false } };
export type RoutineCloudMigrationAdapter = {
  /** Server-consistent collection snapshot. Receipts are name/time/owner metadata only. */
  readSnapshot(options: { includeReceipts: boolean }): Promise<CloudSnapshot>;
  commit(writes: RestWrite[]): Promise<void>;
  /** Persist the exact immutable plan create-only, or verify an existing identical plan. */
  saveBackupCreateOnly(plan: RoutineCloudMigrationPlan): Promise<void>;
};
type Identity = { projectId: string; uid: string; migrationId: string };
type Entry = { before: TypedDocument | null; after: { name: string; fields: Fields } };
export type RoutineCloudMigrationPlan = {
  format: 'taskmemo-routine-cloud-migration-v1'; identity: Identity; sourceRaw: string; sourceSha256: string;
  asOf: string; timeZone: 'Asia/Tokyo'; originals: CloudSnapshot; entries: Entry[];
  fenceFields: Fields; rollbackFields: Fields; activeFields: Fields;
  mapping: ReturnType<typeof prepareRoutineTaskMigration>['mapping'];
  warnings: ReturnType<typeof prepareRoutineTaskMigration>['warnings'];
  assumptions: string[]; planSha256: string;
};
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
const fail = (message: string): never => { throw new Error(message); };
const valueOf = (document: { fields: Fields }) => decodeFirestoreFields(document.fields);
function nameOf(identity: Identity, collection: string, id: string) {
  if (typeof id !== 'string' || !id || id.includes('/') || id === '.' || id === '..' || Buffer.byteLength(id, 'utf8') > 1500)
    fail('Invalid document ID.');
  // JSON resource names contain literal IDs. URL percent encoding belongs to the REST transport only.
  return `projects/${identity.projectId}/databases/(default)/documents/users/${identity.uid}/${collection}/${id}`;
}
const ordered = (docs: TypedDocument[]) => [...docs].sort((a, b) => a.name.localeCompare(b.name));
const planHash = (plan: Omit<RoutineCloudMigrationPlan, 'planSha256'> | RoutineCloudMigrationPlan) =>
  hash(canonicalJson({ ...plan, planSha256: undefined }));

function assertIdentity(identity: Identity) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(identity.projectId) ||
      !identity.uid || identity.uid.length > 128 || /[/\\\s\u0000-\u001f]/.test(identity.uid) ||
      !identity.migrationId || identity.migrationId.length > 128 || /[/\\\s\u0000-\u001f]/.test(identity.migrationId))
    fail('Invalid single project/UID/migration identity.');
}
function assertSnapshot(snapshot: CloudSnapshot, identity: Identity, requireReceipts: boolean) {
  assertIdentity(identity);
  if (snapshot.projectId !== identity.projectId || snapshot.uid !== identity.uid || !Array.isArray(snapshot.nodes) ||
      !Array.isArray(snapshot.profiles) || (requireReceipts && !Array.isArray(snapshot.receipts))) fail('Snapshot scope or collections mismatch.');
  const expectedGate = nameOf(identity, 'syncMetadataV2', 'compatibility');
  if (snapshot.gate?.name !== expectedGate) fail('Gate scope mismatch.');
  const all = [...snapshot.nodes, ...snapshot.profiles, snapshot.gate, ...(snapshot.receipts ?? [])];
  if (new Set(all.map(doc => doc.name)).size !== all.length) fail('Duplicate document names.');
  for (const document of all) {
    if (!document.fields || !Number.isFinite(Date.parse(document.updateTime)) ||
        (document.createTime !== undefined && !Number.isFinite(Date.parse(document.createTime)))) fail('Document evidence is incomplete.');
  }
  for (const [collection, docs] of [['nodesV2', snapshot.nodes], ['profileV2', snapshot.profiles],
    ['syncOperationsV2', snapshot.receipts ?? []]] as const) {
    const prefix = nameOf(identity, collection, 'placeholder').replace(/placeholder$/, '');
    for (const document of docs) {
      if (!document.name.startsWith(prefix) || !document.name.slice(prefix.length) || document.name.slice(prefix.length).includes('/'))
        fail('Document scope mismatch.');
      if (valueOf(document).ownerUid !== identity.uid) fail('Document owner mismatch.');
    }
  }
}
function assertRecord(record: any, node: boolean) {
  if (!record || !record.value || !Number.isSafeInteger(record.revision) || record.revision < 0 ||
      typeof record.lastOpId !== 'string' || !record.lastOpId || typeof record.lastDeviceId !== 'string' || !record.lastDeviceId ||
      !Number.isSafeInteger(record.lastLocalSeq) || record.lastLocalSeq < 0 ||
      (node && !['create', 'update', 'complete', 'uncomplete', 'softDelete', 'restore', 'purge', 'undo', 'redo', 'import'].includes(record.operationType)))
    fail('Invalid VersionedRecord provenance.');
}
function patchValue(originalFields: Fields, target: Record<string, unknown>): Fields {
  const decoded = decodeFirestoreFields(originalFields);
  return Object.fromEntries(Object.entries(target).map(([key, value]) =>
    [key, key in originalFields && same(decoded[key], value) ? originalFields[key] : firestoreFields({ [key]: value })[key]]));
}

export function createRoutineCloudMigrationPlan(input: { identity: Identity; sourceRaw: string; asOf: string;
  timeZone: 'Asia/Tokyo'; snapshot: CloudSnapshot }): RoutineCloudMigrationPlan {
  const { identity, sourceRaw, snapshot, asOf, timeZone } = input;
  assertSnapshot(snapshot, identity, true);
  if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(asOf) || !Number.isFinite(Date.parse(asOf))) fail('An explicit migration timestamp is required.');
  const gate = valueOf(snapshot.gate);
  if (gate.schemaVersion !== 1 || gate.minimumSyncProtocol !== 3 || gate.v1WritesAllowed !== false || gate.v2Enabled !== true)
    fail('Expected an active Ver3 compatibility gate.');
  if (gate.routineTaskMigration !== undefined) fail('Another migration marker is present.');
  const prepared = prepareRoutineTaskMigration(sourceRaw, { now: new Date(asOf), migrationId: identity.migrationId, timeZone });
  if (prepared.issues.length || !prepared.candidateBackup) fail('Source migration has blocking issues.');
  const source = JSON.parse(sourceRaw), candidate = JSON.parse(prepared.candidateBackup!);
  const sourceContent = source.content ?? source, candidateContent = candidate.content ?? candidate;
  const sourceNodes = new Map<string, Record<string, unknown>>(sourceContent.nodes.map((node: { id: string }) => [node.id, node]));
  const byId = new Map<string, TypedDocument>();
  for (const document of snapshot.nodes) {
    const data = valueOf(document), record = data.record;
    assertRecord(record, true);
    if (data.schemaVersion !== 2 || ![undefined, 2, 3].includes(data.dataVersion) || document.name !== nameOf(identity, 'nodesV2', record.value.id) ||
        !sourceNodes.has(record.value.id) || !same(sourceNodes.get(record.value.id), record.value)) fail('Source/Cloud Node full-field difference.');
    if (byId.has(record.value.id)) fail('Duplicate Cloud Node identity.');
    byId.set(record.value.id, document);
  }
  if (byId.size !== sourceNodes.size) fail('Source/Cloud Node set difference.');
  const profiles = new Map(snapshot.profiles.map(doc => [doc.name, doc]));
  const expectedProfiles: [string, unknown][] = [
    ['pinnedNote', source.content ? { body: sourceContent.pinnedNote.body } : undefined],
    ['features', source.content ? { ideasEnabled: source.settings.features.ideasEnabled } : undefined],
  ];
  for (const [id, expected] of expectedProfiles) {
    const document = profiles.get(nameOf(identity, 'profileV2', id));
    if (document) {
      const data = valueOf(document); assertRecord(data.record, false);
      if (data.schemaVersion !== 2 || ![undefined, 2, 3].includes(data.dataVersion) || expected === undefined || !same(data.record.value, expected))
        fail('Source/Cloud profile full-field difference or missing source profile.');
    } else if (expected !== undefined && !same(expected, id === 'pinnedNote' ? { body: '' } : { ideasEnabled: false }))
      fail('Source/Cloud profile presence difference.');
    profiles.delete(nameOf(identity, 'profileV2', id));
  }
  if (profiles.size) fail('Unexpected profile documents.');
  const entries: Entry[] = [];
  let localSeq = 0;
  for (const node of candidateContent.nodes as { id: string; [key: string]: unknown }[]) {
    const before = byId.get(node.id) ?? null;
    let fields: Fields;
    if (before) {
      fields = { ...before.fields, dataVersion: { integerValue: '4' } };
      const old = valueOf(before).record;
      if (!same(old.value, node)) {
        if (!Number.isSafeInteger(old.revision + 1)) fail('Revision overflow.');
        const oldFields = before.fields.record.mapValue.fields as Fields;
        const provenance = firestoreFields({ revision: old.revision + 1,
          lastOpId: `migration:${identity.migrationId}:${encodeURIComponent(node.id)}`,
          lastDeviceId: `migration:${identity.migrationId}`, lastLocalSeq: ++localSeq, operationType: 'import' });
        fields.record = { mapValue: { fields: { ...oldFields, ...provenance,
          value: { mapValue: { fields: patchValue(oldFields.value.mapValue.fields, node) } } } } };
      }
    } else fields = firestoreFields({ ownerUid: identity.uid, schemaVersion: 2, dataVersion: 4,
      record: { value: node, revision: 1, lastOpId: `migration:${identity.migrationId}:${encodeURIComponent(node.id)}`,
        lastDeviceId: `migration:${identity.migrationId}`, lastLocalSeq: ++localSeq, operationType: 'import' } });
    entries.push({ before, after: { name: nameOf(identity, 'nodesV2', node.id), fields } });
  }
  for (const before of snapshot.profiles)
    entries.push({ before, after: { name: before.name, fields: { ...before.fields, dataVersion: { integerValue: '4' } } } });
  entries.sort((a, b) => a.after.name.localeCompare(b.after.name));
  const originals = { ...snapshot, nodes: ordered(snapshot.nodes), profiles: ordered(snapshot.profiles), receipts: ordered(snapshot.receipts!) };
  const bindingSha256 = hash(canonicalJson({ identity, sourceSha256: prepared.inputSha256, asOf, timeZone, originals, entries }));
  const binding = { migrationId: identity.migrationId, sourceSha256: prepared.inputSha256, bindingSha256 };
  const marker = firestoreFields({ routineTaskMigration: binding });
  const fenceFields = { ...snapshot.gate.fields, ...marker, v2Enabled: { booleanValue: false } };
  const body = {
    format: 'taskmemo-routine-cloud-migration-v1' as const, identity: { ...identity }, sourceRaw,
    sourceSha256: prepared.inputSha256, asOf, timeZone, originals, entries, fenceFields,
    rollbackFields: { ...fenceFields, ...firestoreFields({ routineTaskMigration: { ...binding, phase: 'rollback' } }) },
    activeFields: { ...snapshot.gate.fields, minimumSyncProtocol: { integerValue: '4' }, v2Enabled: { booleanValue: true } },
    mapping: prepared.mapping, warnings: prepared.warnings,
    assumptions: ['All Admin, Functions and external AI writers are quiescent throughout the cutover.',
      'Receipts are compared by name, owner and timestamps, not by payload audit.',
      'Migration import provenance is not a server-accepted user operation receipt.'],
  };
  return JSON.parse(JSON.stringify({ ...body, planSha256: planHash(body) })) as RoutineCloudMigrationPlan;
}

function verifyPlan(plan: RoutineCloudMigrationPlan) {
  if (plan.format !== 'taskmemo-routine-cloud-migration-v1' || planHash(plan) !== plan.planSha256 ||
      hash(plan.sourceRaw) !== plan.sourceSha256) fail('Migration plan integrity mismatch.');
  assertIdentity(plan.identity);
  const rebuilt = createRoutineCloudMigrationPlan({ identity: plan.identity, sourceRaw: plan.sourceRaw,
    asOf: plan.asOf, timeZone: plan.timeZone, snapshot: plan.originals });
  if (rebuilt.planSha256 !== plan.planSha256) fail('Migration plan differs from source reconstruction.');
}
function classify(plan: RoutineCloudMigrationPlan, snapshot: CloudSnapshot, rollback: boolean) {
  assertSnapshot(snapshot, plan.identity, false);
  if (snapshot.receipts !== undefined && !same(ordered(snapshot.receipts), plan.originals.receipts)) fail('Receipt evidence changed.');
  const docs = new Map([...snapshot.nodes, ...snapshot.profiles].map(doc => [doc.name, doc]));
  if ([...docs.keys()].some(name => !plan.entries.some(entry => entry.after.name === name))) fail('Unexpected document difference.');
  const states = plan.entries.map(entry => {
    const actual = docs.get(entry.after.name);
    if (!actual && !entry.before) return 'original';
    if (actual && same(actual.fields, entry.after.fields)) return 'applied';
    if (actual && entry.before && same(actual.fields, entry.before.fields) &&
        (rollback || actual.updateTime === entry.before.updateTime)) return 'original';
    return fail('Unexpected document difference or changed original updateTime.');
  });
  return { docs, states };
}
const updateGate = (document: TypedDocument, fields: Fields): RestWrite => ({ update: { name: document.name, fields }, currentDocument: { updateTime: document.updateTime } });
const writeEntry = (name: string, fields: Fields | null, current?: TypedDocument): RestWrite => ({
  ...(fields === null ? { delete: name } : { update: { name, fields } }),
  currentDocument: current ? { updateTime: current.updateTime } : { exists: false },
});
async function checkedCommit(adapter: RoutineCloudMigrationAdapter, writes: RestWrite[], before: CloudSnapshot) {
  let commitError: unknown;
  try { await adapter.commit(writes); }
  catch (error) { commitError = error; }
  const reread = await adapter.readSnapshot({ includeReceipts: false });
  if (reread.projectId !== before.projectId || reread.uid !== before.uid) fail('Commit confirmation scope mismatch.');
  const docs = new Map([...reread.nodes, ...reread.profiles, reread.gate].map(doc => [doc.name, doc]));
  // readTime and receipt enumeration are irrelevant to the outcome of these exact writes.
  const confirmed = writes.every(write => write.delete ? !docs.has(write.delete)
    : same(docs.get(write.update!.name)?.fields, write.update!.fields));
  if (!confirmed) throw commitError ?? new Error('Commit outcome is unconfirmed; migration stopped.');
  return reread;
}

/** Reentrant execution. Fence + target CAS protect ordinary clients. The declared
 * cutover requires administrative writers to stay stopped until activation completes. */
export async function executeRoutineCloudMigration(plan: RoutineCloudMigrationPlan, adapter: RoutineCloudMigrationAdapter,
  options: { mode: 'apply' | 'rollback' }) {
  verifyPlan(plan);
  if (!['apply', 'rollback'].includes(options.mode)) fail('Unknown execution mode.');
  await adapter.saveBackupCreateOnly(plan);
  let snapshot = await adapter.readSnapshot({ includeReceipts: true });
  const rollback = options.mode === 'rollback';
  let phase = same(snapshot.gate.fields, plan.activeFields) ? 'activated'
    : same(snapshot.gate.fields, plan.fenceFields) ? 'fenced'
      : same(snapshot.gate.fields, plan.rollbackFields) ? 'rollback'
        : same(snapshot.gate.fields, plan.originals.gate.fields) ? 'original' : 'unknown';
  let state = classify(plan, snapshot, rollback && (phase === 'rollback' || phase === 'original'));
  if (phase === 'activated') {
    if (rollback) fail('Ordinary rollback is forbidden after activation. Use reviewed forward repair.');
    if (state.states.some(s => s !== 'applied')) fail('Activated candidate changed.');
    return { state: 'activated' as const, planSha256: plan.planSha256 };
  }
  if (phase === 'unknown' || (!rollback && phase === 'rollback')) fail('Gate changed or rollback is already in progress.');
  if (phase === 'original') {
    if (state.states.some(s => s !== 'original')) fail('Original gate with partial migrated documents.');
    if (rollback) return { state: 'rolled-back' as const, planSha256: plan.planSha256 };
    if (snapshot.gate.updateTime !== plan.originals.gate.updateTime) fail('Original gate updateTime changed.');
    snapshot = await checkedCommit(adapter, [updateGate(snapshot.gate, plan.fenceFields)], snapshot);
    phase = 'fenced';
  }
  if (rollback && phase === 'fenced') {
    snapshot = await checkedCommit(adapter, [updateGate(snapshot.gate, plan.rollbackFields)], snapshot);
  }
  const expectedGate = rollback ? plan.rollbackFields : plan.fenceFields;
  for (;;) {
    if (!same(snapshot.gate.fields, expectedGate)) fail('Migration fence changed.');
    state = classify(plan, snapshot, rollback);
    const targets = plan.entries.filter((_, index) => state.states[index] !== (rollback ? 'original' : 'applied')).slice(0, 449);
    if (!targets.length) break;
    const writes = targets.map(entry => rollback
      ? writeEntry(entry.after.name, entry.before?.fields ?? null, state.docs.get(entry.after.name))
      : writeEntry(entry.after.name, entry.after.fields, state.docs.get(entry.after.name)));
    writes.push(updateGate(snapshot.gate, expectedGate));
    snapshot = await checkedCommit(adapter, writes, snapshot);
  }
  snapshot = await adapter.readSnapshot({ includeReceipts: true });
  if (!same(snapshot.gate.fields, expectedGate)) fail('Fence changed before final verification.');
  state = classify(plan, snapshot, rollback);
  if (state.states.some(s => s !== (rollback ? 'original' : 'applied'))) fail('Final candidate verification difference.');
  const finalFields = rollback ? plan.originals.gate.fields : plan.activeFields;
  snapshot = await checkedCommit(adapter, [updateGate(snapshot.gate, finalFields)], snapshot);
  const final = await adapter.readSnapshot({ includeReceipts: true });
  if (!same(final.gate.fields, finalFields)) fail('Activation/rollback response is unconfirmed.');
  const verified = classify(plan, final, rollback);
  if (verified.states.some(s => s !== (rollback ? 'original' : 'applied'))) fail('Final state changed.');
  return { state: rollback ? 'rolled-back' as const : 'activated' as const, planSha256: plan.planSha256 };
}
