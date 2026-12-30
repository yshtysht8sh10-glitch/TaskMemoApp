import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runRoutineCloudMigrationCli } from './routine-cloud-migration.mjs';
import { serializeNodeBackup } from '../src/services/nodeBackup';
import { nodeToV2Value } from '../src/sync/nodeV2Codec';
import { firestoreFields } from './lib/productionAdmin.mjs';
import type { Node } from '../src/models/node';

const dirs: string[] = [];
afterEach(() => { vi.unstubAllGlobals(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const basic = ['--project', 'demo-taskmemo-v2', '--expected-project', 'demo-taskmemo-v2', '--uid', 'synthetic-user', '--migration-id', 'synthetic-migration'];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'taskmemo-routine-cli-')); dirs.push(dir);
  const time = new Date('2026-12-30T01:00:00Z');
  const nodes: Node[] = [{ id: 'root', type: 'category', categoryKind: 'routineRoot', parentId: null, title: 'R', sortKey: 'a0',
    createdAt: time, updatedAt: time, deletedAt: null }];
  const sourceRaw = serializeNodeBackup(nodes, time, 3);
  const source = join(dir, 'source.json'), snapshot = join(dir, 'snapshot.json');
  const root = 'projects/demo-taskmemo-v2/databases/(default)/documents/users/synthetic-user';
  writeFileSync(source, sourceRaw);
  writeFileSync(snapshot, JSON.stringify({ projectId: 'demo-taskmemo-v2', uid: 'synthetic-user',
    nodes: nodes.map(node => ({ name: `${root}/nodesV2/${node.id}`, updateTime: time.toISOString(),
      fields: firestoreFields({ ownerUid: 'synthetic-user', schemaVersion: 2, dataVersion: 3,
        record: { value: nodeToV2Value(node), revision: 1, lastOpId: 'old:1', lastDeviceId: 'old', lastLocalSeq: 1, operationType: 'create' } }) })),
    profiles: [], receipts: [], gate: { name: `${root}/syncMetadataV2/compatibility`, updateTime: time.toISOString(),
      fields: firestoreFields({ schemaVersion: 1, minimumSyncProtocol: 3, v1WritesAllowed: false, v2Enabled: true }) } }));
  const archive = join(dir, 'archive');
  const args = ['prepare', ...basic, '--source', source, '--snapshot', snapshot, '--as-of', time.toISOString(),
    '--time-zone', 'Asia/Tokyo', '--archive-dir', archive, '--expected-source-sha256', createHash('sha256').update(sourceRaw).digest('hex')];
  return { dir, source, sourceRaw, snapshot, archive, args };
}

it('prepares local files without credentials or network, and refuses overwriting an earlier plan', async () => {
  const f = fixture(), fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  const result = await runRoutineCloudMigrationCli(f.args);
  expect(result.prepared).toBe(true); expect(result.productionChanged).toBe(false);
  const before = readFileSync(join(f.archive, 'migration-plan.json'), 'utf8');
  expect(JSON.parse(before).sourceRaw).toBe(f.sourceRaw);
  await expect(runRoutineCloudMigrationCli(f.args)).rejects.toThrow();
  expect(readFileSync(join(f.archive, 'migration-plan.json'), 'utf8')).toBe(before);
  expect(fetcher).not.toHaveBeenCalled();
});

it('rejects an incorrect normal backup hash before creating output', async () => {
  const f = fixture(); f.args[f.args.length - 1] = 'wrong';
  await expect(runRoutineCloudMigrationCli(f.args)).rejects.toThrow('hash mismatch');
  expect(existsSync(f.archive)).toBe(false);
});

it.each([['prepare', '--write'], ['prepare', '--unknown', 'value'], ['prepare', '--project', 'a', '--project', 'b']])
  ('rejects incomplete/unknown/duplicated arguments without network', async (...args) => {
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    await expect(runRoutineCloudMigrationCli(args)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

it('requires frozen plan hash and exact write/maintenance approval before any Cloud access', async () => {
  const f = fixture(); await runRoutineCloudMigrationCli(f.args);
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  const args = ['apply', ...basic, '--archive-dir', f.archive, '--plan', join(f.archive, 'migration-plan.json'),
    '--emulator-host', 'localhost:8080', '--expected-plan-sha256', 'wrong'];
  await expect(runRoutineCloudMigrationCli(args)).rejects.toThrow('plan file hash mismatch');
  args[args.length - 1] = createHash('sha256').update(readFileSync(join(f.archive, 'migration-plan.json'))).digest('hex');
  await expect(runRoutineCloudMigrationCli(args)).rejects.toThrow('confirmations required');
  expect(fetcher).not.toHaveBeenCalled();
});
