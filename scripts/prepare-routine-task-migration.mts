/** Local files only. Run with npx tsx scripts/prepare-routine-task-migration.mts. */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrateRoutineTasks } from '../src/domain/routineTaskMigration';
import { parseTaskMemoBackup, serializeNodeBackup, serializeTaskMemoBackup } from '../src/services/nodeBackup';

type Options = Parameters<typeof migrateRoutineTasks>[1];
const sha256 = (raw: string) => createHash('sha256').update(raw, 'utf8').digest('hex');
const FORMAT = 'taskmemo-routine-task-migration-v1';

export function prepareRoutineTaskMigration(originalRaw: string, options: Options) {
  const source = JSON.parse(originalRaw);
  if (source?.schemaVersion !== 5 || source.dataVersion !== 3) throw new Error('Migration requires a schema5/dataVer3 normal backup.');
  const backup = parseTaskMemoBackup(originalRaw);
  const result = migrateRoutineTasks(backup.nodes, options);
  let candidateBackup: string | null = null;
  if (!result.issues.length) {
    const serialized = backup.pinnedNote && backup.settings
      ? serializeTaskMemoBackup(result.nodes, backup.pinnedNote, backup.settings, options.now, backup.legacyPinnedNoteCandidates, 4)
      : serializeNodeBackup(result.nodes, options.now, 4);
    const candidate = JSON.parse(serialized);
    const sourceContent = source.content ?? source;
    const candidateContent = candidate.content ?? candidate;
    if (source.content) {
      candidate.settings = source.settings;
      candidateContent.pinnedNote = sourceContent.pinnedNote;
      candidateContent.legacyPinnedNoteCandidates = sourceContent.legacyPinnedNoteCandidates;
    }
    const changedIds = new Set(result.mapping.map(item => item.routineId));
    // A definition with no current children is still a changed parent.
    for (const node of result.nodes) if (node.type === 'memo' && node.nodeRole === 'routineDefinition') changedIds.add(node.id);
    const originals = new Map<string, unknown>(sourceContent.nodes.map((node: { id: string }) => [node.id, node]));
    candidateContent.nodes = candidateContent.nodes.map((node: { id: string }) =>
      originals.has(node.id) && !changedIds.has(node.id) ? originals.get(node.id) : node);
    candidateBackup = JSON.stringify(candidate, null, 2);
    parseTaskMemoBackup(candidateBackup);
  }
  return {
    format: FORMAT, migrationId: options.migrationId, asOf: options.now.toISOString(), timeZone: options.timeZone,
    inputSha256: sha256(originalRaw), originalRaw, candidateBackup,
    mapping: result.mapping, issues: result.issues, warnings: result.warnings,
    recovery: { kind: 'original-normal-backup', databaseRestorePerformed: false },
  };
}

/** Returns the archived source bytes as text after integrity validation. */
export function recoverRoutineTaskSource(packageRaw: string): string {
  const saved = JSON.parse(packageRaw);
  if (saved?.format !== FORMAT || typeof saved.originalRaw !== 'string' ||
      typeof saved.inputSha256 !== 'string' || sha256(saved.originalRaw) !== saved.inputSha256)
    throw new Error('Recovery source hash does not match the archived original.');
  const source = JSON.parse(saved.originalRaw);
  if (source?.schemaVersion !== 5 || source.dataVersion !== 3) throw new Error('Recovery source version is unsupported.');
  parseTaskMemoBackup(saved.originalRaw);
  return saved.originalRaw;
}

export function runRoutineTaskMigration(args: string[]) {
  const values = new Map<string, string>();
  let recover = false;
  const known = new Set(['--input', '--output-dir', '--migration-id', '--as-of', '--time-zone']);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--recover' && !recover) { recover = true; continue; }
    if (!known.has(args[i]) || values.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--'))
      throw new Error('Invalid or duplicate CLI option.');
    values.set(args[i], args[++i]);
  }
  const input = values.get('--input'), outputDir = values.get('--output-dir');
  if (!input || !outputDir) throw new Error('--input and a new --output-dir are required.');
  const raw = readFileSync(resolve(input), 'utf8');
  if (recover) {
    const original = recoverRoutineTaskSource(raw);
    mkdirSync(resolve(outputDir));
    writeFileSync(join(outputDir, 'original-backup.json'), original, { flag: 'wx' });
    return { recovered: true };
  }
  const asOf = values.get('--as-of'), migrationId = values.get('--migration-id');
  if (!migrationId || values.get('--time-zone') !== 'Asia/Tokyo' || !asOf ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(asOf) || !Number.isFinite(Date.parse(asOf)))
    throw new Error('Explicit --migration-id, --as-of timestamp and --time-zone Asia/Tokyo are required.');
  const prepared = prepareRoutineTaskMigration(raw, { now: new Date(asOf), migrationId, timeZone: 'Asia/Tokyo' });
  mkdirSync(resolve(outputDir));
  writeFileSync(join(outputDir, 'migration-package.json'), JSON.stringify(prepared, null, 2), { flag: 'wx' });
  if (prepared.candidateBackup !== null)
    writeFileSync(join(outputDir, 'migrated-backup.json'), prepared.candidateBackup, { flag: 'wx' });
  return { recovered: false, inputSha256: prepared.inputSha256, candidates: prepared.candidateBackup === null ? 0 : 1,
    issues: prepared.issues.length, warnings: prepared.warnings.length, mappings: prepared.mapping.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = runRoutineTaskMigration(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if ('issues' in result && result.issues) process.exitCode = 1;
  } catch {
    console.error('Preparation failed. Check the input format, explicit options, integrity hash and a new output directory.');
    process.exitCode = 1;
  }
}
