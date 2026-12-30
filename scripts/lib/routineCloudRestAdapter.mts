/** Administrative REST transport for the explicit, maintenance-window Routine migration.
 * No credentials are acquired automatically; no network request occurs on import. */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type CloudIdentity = { projectId: string; uid: string; migrationId: string };
type TypedDocument = { name: string; fields: Record<string, unknown>; updateTime: string; createTime?: string };
type RestWrite = { update?: { name: string; fields: Record<string, unknown> }; delete?: string;
  currentDocument?: { updateTime?: string; exists?: boolean } };
type Fetcher = typeof fetch;
export const allowedRoutineMigrationProjects = ['taskmemoapp-dev', 'taskmemoapp-eabc3', 'demo-taskmemo-v2'] as const;

export function validateRestIdentity(identity: CloudIdentity, expectedProject: string) {
  if (!allowedRoutineMigrationProjects.includes(identity.projectId as never) || expectedProject !== identity.projectId ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(identity.uid) || !/^[A-Za-z0-9_-]{1,100}$/.test(identity.migrationId))
    throw new Error('Explicit allowed project, matching expected project, UID and migration ID are required.');
}

export function createRoutineCloudRestAdapter(options: {
  identity: CloudIdentity; expectedProject: string; token: string; archiveDirectory: string;
  writeEnabled?: boolean; emulatorHost?: string; fetcher?: Fetcher;
}) {
  const { identity, expectedProject, archiveDirectory } = options;
  validateRestIdentity(identity, expectedProject);
  const emulator = options.emulatorHost;
  if (emulator && (identity.projectId !== 'demo-taskmemo-v2' || !/^(?:127\.0\.0\.1|localhost):\d{2,5}$/.test(emulator)))
    throw new Error('Only the isolated demo project on an explicit loopback emulator is allowed.');
  if (!emulator && !options.token) throw new Error('An explicit OAuth access token is required; credentials are never acquired automatically.');
  const origin = emulator ? `http://${emulator}` : 'https://firestore.googleapis.com';
  const root = `projects/${identity.projectId}/databases/(default)/documents`;
  const userRoot = `${root}/users/${identity.uid}`;
  const gateName = `${userRoot}/syncMetadataV2/compatibility`;
  const endpoint = `${origin}/v1/${root}`;
  const fetcher = options.fetcher ?? fetch;
  const headers = { Authorization: `Bearer ${options.token || 'owner'}`, 'Content-Type': 'application/json' };
  async function request(url: string, init: RequestInit = {}) {
    const response = await fetcher(url, { ...init, headers, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Administrative Firestore request failed (HTTP ${response.status}); originals must be retained.`);
    return await response.json();
  }
  function assertDocument(document: TypedDocument, prefix: string) {
    const suffix = document?.name?.slice(prefix.length);
    if (!document?.name?.startsWith(prefix) || !suffix || suffix.includes('/') || !document.fields ||
        !Number.isFinite(Date.parse(document.updateTime))) throw new Error('Invalid or out-of-scope snapshot document.');
  }
  async function list(collection: string, consistency: { readTime?: string; transaction?: string }, metadataOnly = false) {
    const documents: TypedDocument[] = [], names = new Set<string>(), tokens = new Set<string>();
    let pageToken = '';
    for (let page = 0; ; page++) {
      if (page >= 5000) throw new Error('Snapshot page limit reached before complete traversal.');
      if (consistency.transaction) {
        // The emulator's ListDocuments transaction query parameter is not
        // implemented. Its RunQuery body supports the same read-only transaction.
        const result = await request(`${origin}/v1/${userRoot}:runQuery`, { method: 'POST', body: JSON.stringify({
          transaction: consistency.transaction, structuredQuery: {
            from: [{ collectionId: collection }], orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }], limit: 300,
            ...(metadataOnly ? { select: { fields: [{ fieldPath: 'ownerUid' }] } } : {}),
            ...(pageToken ? { startAt: { values: [{ referenceValue: pageToken }], before: false } } : {}),
          },
        }) });
        if (!Array.isArray(result)) throw new Error('Invalid isolated query snapshot.');
        const pageDocuments = result.filter(row => row.document).map(row => row.document);
        for (const document of pageDocuments) {
          const normalized = { ...document, fields: document.fields ?? {} } as TypedDocument;
          assertDocument(normalized, `${userRoot}/${collection}/`);
          if (names.has(normalized.name)) throw new Error('Duplicate snapshot document.');
          names.add(normalized.name); documents.push(normalized);
        }
        if (pageDocuments.length < 300) break;
        pageToken = pageDocuments[pageDocuments.length - 1].name;
        continue;
      }
      const query = new URLSearchParams({ pageSize: '300', ...consistency });
      if (pageToken) query.set('pageToken', pageToken);
      if (metadataOnly) query.append('mask.fieldPaths', 'ownerUid');
      const result = await request(`${origin}/v1/${userRoot}/${collection}?${query}`);
      if (result.documents !== undefined && !Array.isArray(result.documents)) throw new Error('Invalid snapshot page.');
      for (const document of result.documents ?? []) {
        // Firestore omits fields when the masked field is absent; keep that fact.
        const normalized = { ...document, fields: document.fields ?? {} } as TypedDocument;
        assertDocument(normalized, `${userRoot}/${collection}/`);
        if (names.has(normalized.name)) throw new Error('Duplicate snapshot document.');
        names.add(normalized.name); documents.push(normalized);
      }
      if (!result.nextPageToken) break;
      if (typeof result.nextPageToken !== 'string' || tokens.has(result.nextPageToken)) throw new Error('Invalid or repeated pagination token.');
      tokens.add(result.nextPageToken); pageToken = result.nextPageToken;
    }
    return documents.sort((a, b) => a.name.localeCompare(b.name));
  }
  return {
    async readSnapshot({ includeReceipts = true }: { includeReceipts?: boolean } = {}) {
      // The emulator emits epoch readTimes and cannot use PITR reads. Use a real
      // read-only transaction there, never a client-clock substitute or live fallback.
      let transaction: string | undefined;
      if (emulator) {
        const begun = await request(`${endpoint}:beginTransaction`, { method: 'POST', body: JSON.stringify({ options: { readOnly: {} } }) });
        if (typeof begun.transaction !== 'string' || !begun.transaction) throw new Error('Missing isolated snapshot transaction.');
        transaction = begun.transaction;
      }
      try {
      // Live batchGet supplies a server readTime. Every list page uses that same cut.
      const gateResult = await request(`${endpoint}:batchGet`, { method: 'POST', body: JSON.stringify({ documents: [gateName], ...(transaction ? { transaction } : {}) }) });
      if (!Array.isArray(gateResult) || gateResult.length !== 1 || !gateResult[0].found ||
          !Number.isFinite(Date.parse(gateResult[0].readTime))) throw new Error('Missing gate or authenticated snapshot readTime.');
      const gate = gateResult[0].found as TypedDocument;
      assertDocument(gate, `${userRoot}/syncMetadataV2/`);
      if (gate.name !== gateName) throw new Error('Wrong gate document.');
      const readTime = gateResult[0].readTime as string;
      const consistency = transaction ? { transaction } : { readTime };
      const [nodes, profiles, receipts] = await Promise.all([
        list('nodesV2', consistency), list('profileV2', consistency),
        includeReceipts ? list('syncOperationsV2', consistency, true) : Promise.resolve(undefined),
      ]);
      return { projectId: identity.projectId, uid: identity.uid, gate, nodes, profiles,
        ...(receipts ? { receipts } : {}), readTime };
      } finally {
        if (transaction) await request(`${endpoint}:rollback`, { method: 'POST', body: JSON.stringify({ transaction }) });
      }
    },
    async commit(writes: RestWrite[]) {
      if (!options.writeEnabled) throw new Error('Write mode was not explicitly enabled.');
      if (!Array.isArray(writes) || !writes.length || writes.length > 450) throw new Error('Invalid administrative batch size.');
      if (writes.filter(write => write.update?.name === gateName && !!write.currentDocument?.updateTime).length !== 1)
        throw new Error('Every administrative batch must include exactly one gate CAS.');
      for (const write of writes) {
        const name = write.update?.name ?? write.delete;
        const domain = typeof name === 'string' && ['nodesV2/', 'profileV2/'].some(collection => {
          const prefix = `${userRoot}/${collection}`;
          return name.startsWith(prefix) && !!name.slice(prefix.length) && !name.slice(prefix.length).includes('/');
        });
        if (!name || (!domain && name !== gateName) || (!!write.update === !!write.delete) ||
            Object.keys(write).some(key => !['update', 'delete', 'currentDocument'].includes(key)) ||
            !write.currentDocument ||
            !((typeof write.currentDocument.updateTime === 'string' && Number.isFinite(Date.parse(write.currentDocument.updateTime)) && write.currentDocument.exists === undefined) ||
              (write.currentDocument.exists === false && write.currentDocument.updateTime === undefined)))
          throw new Error('Out-of-scope or unconditioned administrative write refused.');
        if (domain && write.update &&
            (write.update.fields.ownerUid as { stringValue?: string } | undefined)?.stringValue !== identity.uid)
          throw new Error('Administrative domain payload belongs to a different UID.');
      }
      await request(`${endpoint}:commit`, { method: 'POST', body: JSON.stringify({ writes }) });
    },
    async saveBackupCreateOnly(plan: unknown) {
      mkdirSync(archiveDirectory, { recursive: true });
      const raw = JSON.stringify(plan, null, 2), path = join(archiveDirectory, 'migration-plan.json');
      try { writeFileSync(path, raw, { flag: 'wx', mode: 0o600 }); }
      catch (reason) {
        if ((reason as NodeJS.ErrnoException).code !== 'EEXIST' || readFileSync(path, 'utf8') !== raw) throw reason;
      }
      if (readFileSync(path, 'utf8') !== raw) throw new Error('Migration archive read-back mismatch.');
      const digest = createHash('sha256').update(raw).digest('hex');
      const digestPath = join(archiveDirectory, 'migration-plan.sha256');
      try { writeFileSync(digestPath, digest, { flag: 'wx', mode: 0o600 }); }
      catch (reason) {
        if ((reason as NodeJS.ErrnoException).code !== 'EEXIST' || readFileSync(digestPath, 'utf8') !== digest) throw reason;
      }
    },
  };
}
