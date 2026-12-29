import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Node } from '../src/models/node';
import { parseTaskMemoBackup, serializeNodeBackup, serializeTaskMemoBackup, type TaskMemoBackupSettings } from '../src/services/nodeBackup';
import { prepareRoutineTaskMigration, recoverRoutineTaskSource, runRoutineTaskMigration } from './prepare-routine-task-migration.mjs';

const now = new Date('2026-12-29T12:00:00Z');
const base = { createdAt: now, updatedAt: now, deletedAt: null };
const nodes: Node[] = [
  { ...base, id: 'root', type: 'category', categoryKind: 'routineRoot', parentId: null, sortKey: 'a0', title: 'R' },
  { ...base, id: 'routine', type: 'memo', parentId: 'root', sortKey: 'a0', title: 'R', body: '', dueAt: now,
    duePreset: 'custom', status: 'active', completedAt: null, repeatRule: { frequency: 'day', interval: 1, startsOn: '2026-12-29' } },
  { ...base, id: 'normal', type: 'memo', parentId: null, sortKey: 'a1', title: 'N', body: 'keep',
    duePreset: 'none', dueAt: null, status: 'active', completedAt: null },
];
const options = { now, migrationId: 'test-migration', timeZone: 'Asia/Tokyo' as const };

it('converts a synthetic normal backup and preserves ordinary raw fields plus the exact recovery source', () => {
  const raw = serializeNodeBackup(nodes, now);
  const prepared = prepareRoutineTaskMigration(raw, options);
  expect(prepared.issues).toEqual([]); expect(prepared.mapping).toHaveLength(1);
  const restored = parseTaskMemoBackup(prepared.candidateBackup!);
  expect(restored.nodes.find(n => n.id === 'normal')).toEqual(parseTaskMemoBackup(raw).nodes[2]);
  expect(JSON.parse(prepared.candidateBackup!).nodes.find((n: Node) => n.id === 'normal')).toEqual(JSON.parse(raw).nodes[2]);
  expect(JSON.parse(prepared.candidateBackup!)).toMatchObject({ schemaVersion: 6, dataVersion: 4 });
  expect(recoverRoutineTaskSource(JSON.stringify(prepared))).toBe(raw);
});

it('preserves settings, pinned note and recovery candidates through the normal full-backup serializer', () => {
  const settings: TaskMemoBackupSettings = { listDisplay: { visibleGroupIds: ['overdue', 'am'], showPinnedNote: false,
    todayGranularity: 'threePart', pinnedNoteHeight: 180 }, treeDisplay: { showCompletedMemos: true },
    reminders: { enabled: true, sameDay: false, dayBefore: true }, theme: 'dark', features: { ideasEnabled: true } };
  const raw = serializeTaskMemoBackup(nodes, { body: 'pinned', updatedAt: now }, settings, now, [{ body: 'candidate', updatedAt: now.toISOString() }]);
  const candidateRaw = prepareRoutineTaskMigration(raw, options).candidateBackup!;
  const before = parseTaskMemoBackup(raw), after = parseTaskMemoBackup(candidateRaw);
  expect(after.pinnedNote).toEqual(before.pinnedNote); expect(after.settings).toEqual(before.settings);
  expect(after.legacyPinnedNoteCandidates).toEqual(before.legacyPinnedNoteCandidates);
  expect(JSON.parse(candidateRaw).settings).toEqual(JSON.parse(raw).settings);
  expect(JSON.parse(candidateRaw).content.pinnedNote).toEqual(JSON.parse(raw).content.pinnedNote);
  expect(JSON.parse(candidateRaw).content.legacyPinnedNoteCandidates).toEqual(JSON.parse(raw).content.legacyPinnedNoteCandidates);
});

it('rejects broken raw and wrong source versions, and produces no candidate on a blocking migration issue', () => {
  expect(() => prepareRoutineTaskMigration('{broken', options)).toThrow();
  const wrong = JSON.parse(serializeNodeBackup(nodes, now)); wrong.dataVersion = 4;
  expect(() => prepareRoutineTaskMigration(JSON.stringify(wrong), options)).toThrow();
  const source = structuredClone(nodes);
  if (source[1].type === 'memo') source[1].routineDueOverrides = { '2027-01-01': now.toISOString() };
  const prepared = prepareRoutineTaskMigration(serializeNodeBackup(source, now), options);
  expect(prepared.issues.length).toBeGreaterThan(0); expect(prepared.candidateBackup).toBeNull();
});

it('refuses recovery if the archived raw or expected hash changed', () => {
  const prepared = prepareRoutineTaskMigration(serializeNodeBackup(nodes, now), options);
  expect(() => recoverRoutineTaskSource(JSON.stringify({ ...prepared, originalRaw: prepared.originalRaw + ' ' }))).toThrow(/hash/i);
  expect(() => recoverRoutineTaskSource(JSON.stringify({ ...prepared, inputSha256: '0'.repeat(64) }))).toThrow(/hash/i);
});

it('CLI creates separate files once, refuses overwrite, and exports only hash-verified recovery raw', () => {
  const temp = mkdtempSync(join(tmpdir(), 'taskmemo-routine-migration-'));
  const input = join(temp, 'source.json'), output = join(temp, 'prepared');
  const raw = serializeNodeBackup(nodes, now); writeFileSync(input, raw, { flag: 'wx' });
  const args = ['--input', input, '--output-dir', output, '--migration-id', 'test-migration', '--as-of', now.toISOString(), '--time-zone', 'Asia/Tokyo'];
  runRoutineTaskMigration(args); expect(readFileSync(input, 'utf8')).toBe(raw);
  expect(readdirSync(output).sort()).toEqual(['migrated-backup.json', 'migration-package.json']);
  expect(() => runRoutineTaskMigration(args)).toThrow();
  const recoverDir = join(temp, 'recovered');
  runRoutineTaskMigration(['--recover', '--input', join(output, 'migration-package.json'), '--output-dir', recoverDir]);
  expect(readFileSync(join(recoverDir, 'original-backup.json'), 'utf8')).toBe(raw);
  expect(() => runRoutineTaskMigration(args.filter((_, i) => i !== 6 && i !== 7))).toThrow();
});
