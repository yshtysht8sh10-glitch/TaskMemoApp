/** Explicit administrative CLI. Local preparation by default; never used by the app. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRoutineCloudMigrationPlan, executeRoutineCloudMigration } from './lib/routineCloudMigration.mjs';
import { createRoutineCloudRestAdapter, validateRestIdentity } from './lib/routineCloudRestAdapter.mjs';

const digest = (raw: string) => createHash('sha256').update(raw).digest('hex');
export async function runRoutineCloudMigrationCli(tokens: string[]) {
  const [command, ...args] = tokens;
  if (!['capture', 'prepare', 'apply', 'rollback'].includes(command)) throw new Error('Explicit capture, prepare, apply or rollback command required.');
  const allowed = new Set(['--project', '--expected-project', '--uid', '--migration-id', '--source', '--snapshot',
    '--as-of', '--time-zone', '--archive-dir', '--plan', '--expected-source-sha256', '--expected-plan-sha256',
    '--confirm', '--maintenance-confirm', '--write', '--approval-record', '--emulator-host']);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (!allowed.has(key) || values.has(key)) throw new Error('Unknown or duplicate CLI argument.');
    if (key === '--write') { values.set(key, 'true'); continue; }
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error('Missing CLI argument value.');
    values.set(key, value);
  }
  const required = (name: string) => { const value = values.get(name); if (!value) throw new Error(`Explicit ${name} required.`); return value; };
  const identity = { projectId: required('--project'), uid: required('--uid'), migrationId: required('--migration-id') };
  const expectedProject = required('--expected-project');
  validateRestIdentity(identity, expectedProject);
  const archiveDirectory = resolve(required('--archive-dir'));
  if (command === 'prepare') {
    if (values.has('--write')) throw new Error('Local preparation cannot enable write mode.');
    const sourceRaw = readFileSync(resolve(required('--source')), 'utf8');
    if (digest(sourceRaw) !== required('--expected-source-sha256')) throw new Error('Normal backup source hash mismatch.');
    const snapshot = JSON.parse(readFileSync(resolve(required('--snapshot')), 'utf8'));
    const plan = createRoutineCloudMigrationPlan({ identity, sourceRaw, snapshot,
      asOf: required('--as-of'), timeZone: required('--time-zone') as 'Asia/Tokyo' });
    // Never overwrite an earlier source/plan; a new preparation needs a new directory.
    mkdirSync(archiveDirectory);
    const raw = JSON.stringify(plan, null, 2);
    writeFileSync(join(archiveDirectory, 'migration-plan.json'), raw, { flag: 'wx', mode: 0o600 });
    writeFileSync(join(archiveDirectory, 'migration-plan.sha256'), digest(raw), { flag: 'wx', mode: 0o600 });
    return { command, prepared: true, planFileSha256: digest(raw), productionChanged: false };
  }
  const emulatorHost = values.get('--emulator-host');
  const writeEnabled = values.get('--write') === 'true';
  const adapter = createRoutineCloudRestAdapter({ identity, expectedProject, archiveDirectory,
    token: process.env.GOOGLE_OAUTH_ACCESS_TOKEN ?? '', emulatorHost, writeEnabled });
  if (command === 'capture') {
    if (writeEnabled || required('--confirm') !== `read-only:${identity.projectId}:${identity.uid}`)
      throw new Error('Exact read-only capture confirmation required.');
    const snapshot = await adapter.readSnapshot({ includeReceipts: true });
    mkdirSync(archiveDirectory);
    const raw = JSON.stringify(snapshot, null, 2);
    writeFileSync(join(archiveDirectory, 'cloud-snapshot.json'), raw, { flag: 'wx', mode: 0o600 });
    return { command, snapshotFileSha256: digest(raw), nodeCount: snapshot.nodes.length,
      profileCount: snapshot.profiles.length, receiptMetadataCount: snapshot.receipts?.length ?? 0,
      readTime: snapshot.readTime, productionChanged: false };
  }
  const raw = readFileSync(resolve(required('--plan')), 'utf8'), planFileSha256 = digest(raw);
  if (planFileSha256 !== required('--expected-plan-sha256')) throw new Error('Frozen migration plan file hash mismatch.');
  const plan = JSON.parse(raw);
  if (JSON.stringify(plan.identity) !== JSON.stringify(identity)) throw new Error('Plan administrative binding mismatch.');
  if (!writeEnabled || required('--confirm') !== `${command}:${identity.projectId}:${identity.uid}:${planFileSha256}` ||
      required('--maintenance-confirm') !== `all-writers-stopped:${planFileSha256}`)
    throw new Error('Exact write, maintenance-window, project/UID and plan hash confirmations required.');
  const approvalRecord = required('--approval-record');
  if (!/^https:\/\/github\.com\/yshtysht8sh10-glitch\/TaskMemoApp\/(?:pull|issues)\/\d+#issuecomment-\d+$/.test(approvalRecord))
    throw new Error('Explicit recorded approval reference required; this is not an authorization substitute.');
  mkdirSync(archiveDirectory, { recursive: true });
  const auditPath = join(archiveDirectory, `${command}-${Date.now()}-${randomUUID()}.json`);
  try {
    const result = await executeRoutineCloudMigration(plan, adapter, { mode: command as 'apply' | 'rollback' });
    writeFileSync(auditPath, JSON.stringify({ command, planFileSha256, approvalRecord, completedAt: new Date().toISOString(), result }, null, 2), { flag: 'wx', mode: 0o600 });
    return { command, completed: true, planFileSha256, result };
  } catch (reason) {
    writeFileSync(auditPath, JSON.stringify({ command, planFileSha256, approvalRecord,
      stoppedAt: new Date().toISOString(), stopped: true, originalsRetained: true }, null, 2), { flag: 'wx', mode: 0o600 });
    throw reason;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runRoutineCloudMigrationCli(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(() => {
    console.error('Routine Cloud migration stopped. Retain originals and inspect private evidence; no automatic retry or rollback is performed.');
    process.exitCode = 1;
  });
}
