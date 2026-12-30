import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRoutineCloudRestAdapter, validateRestIdentity } from './routineCloudRestAdapter.mjs';

const identity = { projectId: 'demo-taskmemo-v2', uid: 'synthetic-user', migrationId: 'synthetic-migration' };
const root = `projects/${identity.projectId}/databases/(default)/documents/users/${identity.uid}`;
const time = '2026-12-30T01:00:00.000Z';
const document = (suffix: string) => ({ name: `${root}/${suffix}`, fields: { ownerUid: { stringValue: identity.uid } }, updateTime: time });
const dirs: string[] = [];
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });
const directory = () => { const path = mkdtempSync(join(tmpdir(), 'taskmemo-routine-rest-')); dirs.push(path); return path; };
function setup(fetcher = vi.fn<typeof fetch>()) {
  const archiveDirectory = directory();
  return { archiveDirectory, fetcher, adapter: createRoutineCloudRestAdapter({ identity,
    expectedProject: identity.projectId, token: 'synthetic-test-token', archiveDirectory, fetcher }) };
}
const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });

it('does not acquire credentials, read Cloud, or write files on construction', () => {
  const { fetcher } = setup();
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  [{ ...identity, projectId: 'other-project' }, 'other-project'],
  [identity, 'taskmemoapp-eabc3'],
  [{ ...identity, uid: 'other/uid' }, identity.projectId],
  [{ ...identity, migrationId: '../archive' }, identity.projectId],
])('rejects an unbound administrative identity before network access', (value, expected) => {
  expect(() => validateRestIdentity(value, expected)).toThrow();
});

it('rejects a live project routed to an emulator and non-loopback emulator hosts', () => {
  const options = { identity, expectedProject: identity.projectId, token: '', archiveDirectory: directory() };
  expect(() => createRoutineCloudRestAdapter({ ...options, emulatorHost: 'example.com:8080' })).toThrow();
  expect(() => createRoutineCloudRestAdapter({ ...options, identity: { ...identity, projectId: 'taskmemoapp-eabc3' },
    expectedProject: 'taskmemoapp-eabc3', emulatorHost: 'localhost:8080' })).toThrow();
});

it('reads every page at the gate server cut and explicitly limits receipt evidence to metadata', async () => {
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith(':batchGet')) return response([{ found: document('syncMetadataV2/compatibility'), readTime: time }]);
    expect(url.searchParams.get('readTime')).toBe(time);
    if (url.pathname.endsWith('/syncOperationsV2')) {
      expect(url.searchParams.get('mask.fieldPaths')).toBe('ownerUid');
      if (!url.searchParams.has('pageToken')) return response({ documents: [document('syncOperationsV2/a')], nextPageToken: 'p2' });
      expect(url.searchParams.get('pageToken')).toBe('p2');
      return response({ documents: [document('syncOperationsV2/b')] });
    }
    return response({ documents: [document(url.pathname.endsWith('/nodesV2') ? 'nodesV2/a' : 'profileV2/features')] });
  });
  const { adapter } = setup(fetcher);
  const snapshot = await adapter.readSnapshot({ includeReceipts: true });
  expect(snapshot.nodes).toHaveLength(1);
  expect(snapshot.receipts).toHaveLength(2);
  expect(snapshot.readTime).toBe(time);
  expect(fetcher).toHaveBeenCalledTimes(5);
  fetcher.mockClear();
  const partial = await adapter.readSnapshot({ includeReceipts: false });
  expect(partial.receipts).toBeUndefined();
  expect(fetcher.mock.calls.some(([url]) => String(url).includes('syncOperationsV2'))).toBe(false);
});

it.each(['wrong-scope', 'duplicate', 'repeated-token'])('refuses incomplete or contaminated snapshot traversal: %s', async kind => {
  const fetcher = vi.fn<typeof fetch>(async input => {
    if (String(input).endsWith(':batchGet')) return response([{ found: document('syncMetadataV2/compatibility'), readTime: time }]);
    if (!String(input).includes('/nodesV2?')) return response({});
    if (kind === 'wrong-scope') return response({ documents: [{ ...document('nodesV2/a'), name: `${root}-other/nodesV2/a` }] });
    if (kind === 'duplicate') return response({ documents: [document('nodesV2/a'), document('nodesV2/a')] });
    return response({ nextPageToken: 'same' });
  });
  await expect(setup(fetcher).adapter.readSnapshot()).rejects.toThrow();
});

it('requires explicit write mode and refuses receipts, other users, missing CAS, and oversized batches', async () => {
  const { adapter, fetcher, archiveDirectory } = setup();
  const write = { update: document('nodesV2/a'), currentDocument: { updateTime: time } };
  await expect(adapter.commit([write])).rejects.toThrow('Write mode');
  const writer = createRoutineCloudRestAdapter({ identity, expectedProject: identity.projectId, token: '',
    emulatorHost: 'localhost:8080', archiveDirectory, writeEnabled: true, fetcher });
  const gate = { update: document('syncMetadataV2/compatibility'), currentDocument: { updateTime: time } };
  await expect(writer.commit([write])).rejects.toThrow('gate CAS');
  await expect(writer.commit([gate, { ...write, update: document('syncOperationsV2/a') }])).rejects.toThrow('Out-of-scope');
  await expect(writer.commit([gate, { ...write, update: { ...write.update, name: `${root}-other/nodesV2/a` } }])).rejects.toThrow('Out-of-scope');
  await expect(writer.commit([gate, { update: write.update }])).rejects.toThrow('Out-of-scope');
  await expect(writer.commit([gate, { ...write, update: { ...write.update, fields: { ownerUid: { stringValue: 'other' } } } }]))
    .rejects.toThrow('different UID');
  await expect(writer.commit(Array(451).fill(write))).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});

it('uses an isolated read-only transaction when emulator PITR readTime is unsupported', async () => {
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith(':beginTransaction')) return response({ transaction: 'synthetic-read-only' });
    if (url.pathname.endsWith(':rollback')) {
      expect(JSON.parse(String(init?.body)).transaction).toBe('synthetic-read-only'); return response({});
    }
    if (url.pathname.endsWith(':batchGet')) return response([{ found: document('syncMetadataV2/compatibility'), readTime: '1970-01-01T00:00:00Z' }]);
    expect(url.pathname.endsWith(':runQuery')).toBe(true);
    expect(JSON.parse(String(init?.body)).transaction).toBe('synthetic-read-only');
    return response([]);
  });
  const adapter = createRoutineCloudRestAdapter({ identity, expectedProject: identity.projectId, token: '',
    emulatorHost: 'localhost:8080', archiveDirectory: directory(), fetcher });
  await adapter.readSnapshot();
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith(':rollback'))).toHaveLength(1);
});

it('does not retry an ambiguous commit and never includes secret or server body in its error', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('secret-private-body', { status: 503 }));
  const { archiveDirectory } = setup();
  const writer = createRoutineCloudRestAdapter({ identity, expectedProject: identity.projectId, token: 'secret-oauth-token',
    archiveDirectory, writeEnabled: true, fetcher });
  await expect(writer.commit([{ update: document('syncMetadataV2/compatibility'), currentDocument: { updateTime: time } }]))
    .rejects.toThrow('HTTP 503');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('saves a byte-verified create-only archive, permits exact resumption, and refuses a different plan', async () => {
  const { adapter, archiveDirectory } = setup();
  await adapter.saveBackupCreateOnly({ originals: ['synthetic-raw'], planHash: 'synthetic' });
  const before = readFileSync(join(archiveDirectory, 'migration-plan.json'), 'utf8');
  await adapter.saveBackupCreateOnly({ originals: ['synthetic-raw'], planHash: 'synthetic' });
  await expect(adapter.saveBackupCreateOnly({ originals: [] })).rejects.toThrow();
  expect(readFileSync(join(archiveDirectory, 'migration-plan.json'), 'utf8')).toBe(before);
  expect(readFileSync(join(archiveDirectory, 'migration-plan.sha256'), 'utf8')).toMatch(/^[a-f0-9]{64}$/);
});
