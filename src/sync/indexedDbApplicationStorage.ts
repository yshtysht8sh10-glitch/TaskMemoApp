import type { ApplicationJournalPersistence } from "./applicationStore";
import { assertVersion3Baseline, dataVersion, prepareVersion3Copy, versionedScope } from './dataVersion';
import { TaskMemoV2ApplicationJournal } from "./applicationStorage";
import { planRecoverySortKeyRepair } from "./recoverySortKeyRepair";
import { applyRevisionOperation } from "./revisionModel";
import type { SyncOperation, VersionedNode } from "./types";

const DATABASE_NAME = "taskmemo-v2-local-application";
const STORE_NAME = "scopes";
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);

type StoredScope = {
  scope: string;
  committed: string | null;
  journal: string | null;
  legacyFingerprint: string;
  recoveryCompleted?: boolean;
  /** Crash-safe, immutable execution plan. The original journal remains untouched. */
  authoritativeRecoveryPlan?: string;
  /** Exact pre-recovery WAL, retained after active state is normalized. */
  preservedRecoveryJournal?: string;
  preservedRecoveryCommitted?: string;
  /** Local-only generation. Never connect this scope to Firebase automatically. */
  localRecoveryMode?: boolean;
  localRecoveryAt?: string;
  localRecoveryNodeCount?: number;
  localRecoveryOldOutboxCount?: number;
  /** Exact local generation immediately before successful cloud convergence. */
  preservedSelfRepairCommitted?: string;
  selfRepairCompletedAt?: string;
};

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDBの読み取りに失敗しました。"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDBの保存が中断されました。"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDBへの保存に失敗しました。"));
  });
}

async function openDatabase(factory: IDBFactory, allowLegacyCopy: boolean): Promise<IDBDatabase> {
  if (!allowLegacyCopy) {
    if (typeof factory.databases !== "function" || !(await factory.databases()).some((item) => item.name === DATABASE_NAME))
      throw new Error("観測専用モードでは存在しないIndexedDBを作成しません。");
  }
  const request = allowLegacyCopy ? factory.open(DATABASE_NAME, 1) : factory.open(DATABASE_NAME);
  request.onupgradeneeded = () => {
    if (!allowLegacyCopy) { request.transaction?.abort(); return; }
    if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME, { keyPath: "scope" });
  };
  const database = await requestResult(request);
  if (!database.objectStoreNames.contains(STORE_NAME)) { database.close(); throw new Error("IndexedDBのV2保存領域が見つかりません。"); }
  return database;
}

async function fingerprint(committed: string | null, journal: string | null): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error("安全なストレージ検証機能を利用できません。");
  const bytes = new TextEncoder().encode(JSON.stringify([committed, journal]));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validateEnvelope(raw: string | null) {
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as Record<string, unknown> | null;
  const history = parsed?.history as Record<string, unknown> | undefined;
  const sync = parsed?.sync as Record<string, unknown> | undefined;
  if (parsed?.version !== 2 || typeof parsed.deviceId !== "string" || !parsed.deviceId ||
      !parsed.domain || typeof parsed.domain !== "object" || Array.isArray(parsed.domain) ||
      !Array.isArray(history?.past) || !Array.isArray(history?.future) ||
      !Array.isArray(sync?.outbox) || !Array.isArray(sync?.seenOpIds))
    throw new Error("既存V2データを検証できません。移行を中止しました。");
  return parsed;
}

/** A completed recovery archive is retained evidence, never a queue to resume. */
function isCompletedRecoveryArchive(source: StoredScope, legacyCommitted: string | null, legacyJournal: string | null) {
  if (source.recoveryCompleted !== true || source.localRecoveryMode !== false || source.journal !== null ||
      !legacyCommitted || !legacyJournal || source.preservedRecoveryCommitted !== legacyCommitted ||
      source.preservedRecoveryJournal !== legacyJournal || !source.preservedSelfRepairCommitted ||
      !source.selfRepairCompletedAt || !Number.isFinite(Date.parse(source.selfRepairCompletedAt)) ||
      !source.authoritativeRecoveryPlan) return false;
  const plan = JSON.parse(source.authoritativeRecoveryPlan);
  const beforeRepair = validateEnvelope(source.preservedSelfRepairCommitted);
  const current = validateEnvelope(source.committed);
  const archived = [beforeRepair, validateEnvelope(legacyCommitted), validateEnvelope(legacyJournal)];
  if (archived.some(record => !record || dataVersion(record.dataVersion) !== 2)) return false;
  return plan?.version === 1 && plan.sourceFingerprint === source.legacyFingerprint &&
    !!current && beforeRepair?.deviceId === current.deviceId;
}

/** Prior-generation data remains evidence; it must never become a Ver4 upload queue. */
function assertQuiescentPriorEnvelope(raw: string | null, expectedVersion: 2 | 3) {
  const envelope = validateEnvelope(raw);
  if (!envelope) return;
  const sync = envelope.sync as { outbox: unknown[] };
  const profile = envelope.profile as {
    pinnedNote?: { dirtySince: unknown; migrationPending: unknown; localBody: unknown; synced?: { value?: { body?: unknown } } | null };
    features?: { migrationPending: unknown; localIdeasEnabled: unknown; synced?: { value?: { ideasEnabled?: unknown } } | null };
    legacyPinnedNoteCandidates?: unknown[];
  } | undefined;
  const pinned = profile?.pinnedNote, features = profile?.features;
  if (dataVersion(envelope.dataVersion) !== expectedVersion ||
      !Number.isSafeInteger(envelope.nextLocalSeq) || (envelope.nextLocalSeq as number) < 1 || sync.outbox.length ||
      envelope.ownership || envelope.ownershipTransaction || envelope.ownershipRecoverySeed ||
      !pinned || pinned.dirtySince !== null || pinned.migrationPending !== false ||
      typeof pinned.localBody !== 'string' || pinned.localBody !== (pinned.synced?.value?.body ?? '') ||
      !features || features.migrationPending !== false || typeof features.localIdeasEnabled !== 'boolean' ||
      features.localIdeasEnabled !== (features.synced?.value?.ideasEnabled ?? false) ||
      !Array.isArray(profile?.legacyPinnedNoteCandidates) || profile.legacyPinnedNoteCandidates.length)
    throw new Error('旧保存領域に未同期・未確認データがあります。原本を保持してVer4を停止しました。');
}

/** Web-only adapter. The legacy source is never written, deleted, or silently re-imported. */
export class IndexedDbTaskMemoApplicationJournal implements ApplicationJournalPersistence {
  private constructor(private readonly database: IDBDatabase, private readonly scope: string) {}

  /** A separate scope protects Ver3 from cached old PWA writers. Source stays intact. */
  static async openVersion3(baseScope: string, baseline: Parameters<typeof assertVersion3Baseline>[1], factory = globalThis.indexedDB) {
    if (!factory) throw new Error('IndexedDBがありません。');
    const database = await openDatabase(factory, true), scope = versionedScope(baseScope, 3);
    const legacy = new TaskMemoV2ApplicationJournal(baseScope);
    const legacyCommitted = await legacy.loadCommitted(), legacyJournal = await legacy.loadJournal();
    const emptyFingerprint = await fingerprint(null, null), sourceFingerprint = await fingerprint(legacyCommitted, legacyJournal);
    const tx = database.transaction(STORE_NAME, 'readwrite'), done = transactionDone(tx), store = tx.objectStore(STORE_NAME);
    try {
      const destination = await requestResult(store.get(scope)) as StoredScope | undefined;
      if (await requestResult(store.get(versionedScope(baseScope, 4))))
        throw new Error('Ver4切替済みです。旧scopeへ戻さず対応版を使用してください。');
      if (!destination) {
        const source = await requestResult(store.get(baseScope)) as StoredScope | undefined;
        if (source && source.scope !== baseScope) throw new Error('保存元のscopeが一致しません。');
        if (source && source.legacyFingerprint !== sourceFingerprint) throw new Error('旧保存元が変更されています。');
        const completedArchive = source && isCompletedRecoveryArchive(source, legacyCommitted, legacyJournal);
        if (source?.localRecoveryMode || source?.journal != null ||
            ((source?.authoritativeRecoveryPlan || legacyJournal !== null) && !completedArchive))
          throw new Error('復旧/保存待ちの原本があります。切替を停止しました。');
        if (!source && legacyCommitted === null && legacyJournal === null) {
          // Fresh authenticated Ver3 device, not a V2 migration. The normal
          // receive path hydrates Cloud data; no local defaults become operations.
          store.add({ scope, legacyFingerprint: emptyFingerprint, committed: null, journal: null });
        } else {
          const raw = source?.committed ?? legacyCommitted;
          if (!raw) throw new Error('切替元の保存済みデータがありません。空初期化せず停止しました。');
          assertVersion3Baseline(raw, baseline);
          // null on the active IDB source must not fall back to an archived legacy WAL.
          const copied = prepareVersion3Copy(raw, source ? source.journal : legacyJournal);
          store.add({ ...source, scope, legacyFingerprint: emptyFingerprint, committed: copied, journal: null });
        }
      }
      await done;
      return new IndexedDbTaskMemoApplicationJournal(database, scope);
    } catch (error) { try { tx.abort(); } catch { /* transaction already ended */ } await done.catch(() => {}); database.close(); throw error; }
  }
  /** Authenticated Cloud Ver4 is the source. Old scopes are checked and retained, never converted. */
  static async openVersion4(baseScope: string, factory = globalThis.indexedDB) {
    if (!factory) throw new Error('IndexedDBがありません。');
    const database = await openDatabase(factory, true);
    const scope3 = versionedScope(baseScope, 3), scope4 = versionedScope(baseScope, 4);
    const legacy = new TaskMemoV2ApplicationJournal(baseScope), legacy3 = new TaskMemoV2ApplicationJournal(scope3);
    const legacy4 = new TaskMemoV2ApplicationJournal(scope4);
    try {
      const originals = await Promise.all([legacy.loadCommitted(), legacy.loadJournal(), legacy3.loadCommitted(), legacy3.loadJournal(), legacy4.loadCommitted(), legacy4.loadJournal()]);
      if (originals[4] !== null || originals[5] !== null)
        throw new Error('Ver4の未確認localStorage原本があります。原本を保持して停止しました。');
      const [legacyCommitted, legacyJournal, legacy3Committed, legacy3Journal] = originals;
      const [baseFingerprint, priorFingerprint, emptyFingerprint] = await Promise.all([
        fingerprint(legacyCommitted, legacyJournal), fingerprint(legacy3Committed, legacy3Journal), fingerprint(null, null),
      ]);
      const read = database.transaction(STORE_NAME, 'readonly'), readDone = transactionDone(read);
      const scopes = [baseScope, scope3, scope4];
      const [records] = await Promise.all([
        Promise.all(scopes.map(scope => requestResult(read.objectStore(STORE_NAME).get(scope)) as Promise<StoredScope | undefined>)),
        readDone,
      ]);
      const [base, prior, current] = records;
      if (records.some((record, index) => record && record.scope !== scopes[index])) throw new Error('保存領域のscopeが一致しません。');
      const completedArchive = !!base && isCompletedRecoveryArchive(base, legacyCommitted, legacyJournal);
      if (base && base.legacyFingerprint !== baseFingerprint || prior && prior.legacyFingerprint !== priorFingerprint ||
          base?.localRecoveryMode || base?.journal != null || prior?.localRecoveryMode || prior?.journal != null ||
          legacy3Journal !== null || ((legacyJournal !== null || base?.authoritativeRecoveryPlan) && !completedArchive))
        throw new Error('旧Journal・復旧状態が未確定です。原本を保持してVer4を停止しました。');
      assertQuiescentPriorEnvelope(base?.committed ?? legacyCommitted, 2);
      assertQuiescentPriorEnvelope(prior?.committed ?? legacy3Committed, 3);
      if (prior?.authoritativeRecoveryPlan) {
        const evidence = ['authoritativeRecoveryPlan', 'preservedRecoveryCommitted', 'preservedRecoveryJournal',
          'preservedSelfRepairCommitted', 'selfRepairCompletedAt', 'recoveryCompleted', 'localRecoveryMode'] as const;
        if (!completedArchive || evidence.some(key => canonical(prior[key]) !== canonical(base?.[key])))
          throw new Error('Ver3の復旧原本を照合できません。原本を保持して停止しました。');
      }
      const latest = await Promise.all([legacy.loadCommitted(), legacy.loadJournal(), legacy3.loadCommitted(), legacy3.loadJournal(), legacy4.loadCommitted(), legacy4.loadJournal()]);
      if (latest.some((value, index) => value !== originals[index])) throw new Error('確認中に旧保存領域が変更されました。');
      if (!current) {
        // Check every observed scope again inside the same atomic creation transaction.
        const tx = database.transaction(STORE_NAME, 'readwrite'), done = transactionDone(tx), store = tx.objectStore(STORE_NAME);
        let remaining = scopes.length, failure: unknown;
        for (const [index, key] of scopes.entries()) {
          const request = store.get(key);
          request.onsuccess = () => {
            try {
              if (canonical(request.result ?? null) !== canonical(records[index] ?? null)) throw new Error('保存領域が並行更新されました。');
              if (--remaining === 0) store.add({ scope: scope4, committed: null, journal: null, legacyFingerprint: emptyFingerprint });
            } catch (error) { failure = error; tx.abort(); }
          };
        }
        try { await done; } catch (error) { throw failure ?? error; }
      }
      return new IndexedDbTaskMemoApplicationJournal(database, scope4);
    } catch (error) { database.close(); throw error; }
  }

  async assertNoVersion3Sibling() {
    const tx = this.database.transaction(STORE_NAME, 'readonly');
    const found = await Promise.all([3, 4].map(version =>
      requestResult(tx.objectStore(STORE_NAME).get(versionedScope(this.scope, version as 3 | 4)))));
    if (found.some(Boolean)) throw new Error('Ver3以降へ切替済みです。Ver2へ戻さず対応版を使用してください。');
  }

  static async open(scope: string, factory?: IDBFactory, options: { allowLegacyCopy?: boolean } = {}) {
    const selectedFactory = factory ?? globalThis.indexedDB;
    if (!selectedFactory) throw new Error("IndexedDBを利用できません。V2データの移行を中止しました。");
    const legacy = new TaskMemoV2ApplicationJournal(scope);
    const [committed, journal] = await Promise.all([legacy.loadCommitted(), legacy.loadJournal()]);
    const committedEnvelope = validateEnvelope(committed);
    const journalEnvelope = validateEnvelope(journal);
    if (committedEnvelope && journalEnvelope && committedEnvelope.deviceId !== journalEnvelope.deviceId)
      throw new Error("applicationとjournalの端末識別が一致しません。移行を中止しました。");
    const legacyFingerprint = await fingerprint(committed, journal);
    const database = await openDatabase(selectedFactory, options.allowLegacyCopy !== false);
    try {
      const adapter = new IndexedDbTaskMemoApplicationJournal(database, scope);
      const existing = await adapter.read();
      if (existing) {
        if (existing.scope !== scope || typeof existing.legacyFingerprint !== "string" ||
            (existing.committed !== null && typeof existing.committed !== "string") ||
            (existing.journal !== null && typeof existing.journal !== "string"))
          throw new Error("IndexedDBの既存V2データを検証できません。自動復旧を停止しました。");
        const existingCommitted = validateEnvelope(existing.committed);
        const existingJournal = validateEnvelope(existing.journal);
        if (existingCommitted && existingJournal && existingCommitted.deviceId !== existingJournal.deviceId)
          throw new Error("IndexedDBのapplicationとjournalの端末識別が一致しません。自動復旧を停止しました。");
        if (existing.legacyFingerprint !== legacyFingerprint)
          throw new Error("移行後に旧localStorageが変更されています。自動復旧を停止しました。");
        return adapter;
      }
      if (options.allowLegacyCopy === false)
        throw new Error("観測専用モードではIndexedDBへ新規コピーを作成しません。");
      // Preserve both exact snapshots. A single transaction either installs all of them or none.
      const stored: StoredScope = { scope, committed, journal, legacyFingerprint };
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const done = transactionDone(transaction);
      transaction.objectStore(STORE_NAME).add(stored);
      await done;
      const verified = await adapter.read();
      if (!verified || verified.committed !== committed || verified.journal !== journal || verified.legacyFingerprint !== legacyFingerprint)
        throw new Error("IndexedDB移行後の再読み取り検証に失敗しました。");
      const [latestCommitted, latestJournal] = await Promise.all([legacy.loadCommitted(), legacy.loadJournal()]);
      if (latestCommitted !== committed || latestJournal !== journal)
        throw new Error("移行中に旧localStorageが変更されました。同期を開始しません。");
      return adapter;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  private async read(): Promise<StoredScope | undefined> {
    const transaction = this.database.transaction(STORE_NAME, "readonly");
    const done = transactionDone(transaction);
    const result = await requestResult(transaction.objectStore(STORE_NAME).get(this.scope) as IDBRequest<StoredScope | undefined>);
    await done;
    return result;
  }

  private async update(transform: (current: StoredScope) => StoredScope) {
    const transaction = this.database.transaction(STORE_NAME, "readwrite");
    const done = transactionDone(transaction);
    const objectStore = transaction.objectStore(STORE_NAME);
    let failure: unknown;
    // Stay inside the IDB request callback: no Promise/network/crypto gap between
    // CAS read and put, including Safari's transaction activity boundaries.
    const request = objectStore.get(this.scope) as IDBRequest<StoredScope | undefined>;
    request.onsuccess = () => {
      try {
        if (!request.result) throw new Error("IndexedDBのV2データが見つかりません。");
        objectStore.put(transform(request.result));
      } catch (reason) {
        failure = reason;
        try { transaction.abort(); } catch { /* Request failure may have already aborted. */ }
      }
    };
    try { await done; }
    catch (reason) { throw failure ?? reason; }
  }

  async writeAtomic(expectedCommitted: string | null, value: string) {
    validateEnvelope(value);
    await this.update(current => {
      if (current.committed !== expectedCommitted || current.journal !== null)
        throw new Error('保存先が別の操作で更新されました。再読込して確認してください。');
      return { ...current, committed: value, journal: null };
    });
  }

  async loadCommitted() { return (await this.read())?.committed ?? null; }
  /** Startup-only cleanup. All asynchronous verification happens before the CAS transaction. */
  async clearRedundantJournal(expectedScope: string, verify: (raw: string) => Promise<void>, isCurrent: () => boolean = () => true) {
    const before = await this.read();
    if (!before || before.scope !== expectedScope || this.scope !== expectedScope)
      throw new Error('Journalのscopeが一致しません。保護停止しました。');
    if (before.journal === null) return false;
    if (!before.committed || before.committed !== before.journal || before.localRecoveryMode === true)
      throw new Error('JournalがCommittedとraw完全一致しません。保護停止しました。');
    const legacy = new TaskMemoV2ApplicationJournal(this.scope);
    const checkLegacy = async () => {
      const [committed, journal] = await Promise.all([legacy.loadCommitted(), legacy.loadJournal()]);
      if ((journal !== null && !before.recoveryCompleted) || await fingerprint(committed, journal) !== before.legacyFingerprint)
        throw new Error('旧保存領域が変更されています。保護停止しました。');
    };
    await checkLegacy();
    await verify(before.committed);
    await checkLegacy();
    await this.update(current => {
      // Include archived evidence and unknown fields in the compare, preserve every field.
      if (!isCurrent() || canonical(current) !== canonical(before)) throw new Error('Journal確認中に保存領域が変化しました。保護停止しました。');
      return { ...current, journal: null };
    });
    return true;
  }
  async loadJournal() { return (await this.read())?.journal ?? null; }
  async isRecoveryCompleted() { return (await this.read())?.recoveryCompleted === true; }
  async isLocalRecoveryMode() { return (await this.read())?.localRecoveryMode === true; }
  async loadLocalRecoveryEvidence() {
    const stored = await this.read();
    return { committed: stored?.preservedRecoveryCommitted ?? null,
      journal: stored?.preservedRecoveryJournal ?? null,
      recoveredAt: stored?.localRecoveryAt ?? null,
      nodeCount: stored?.localRecoveryNodeCount ?? null,
      archivedOutboxCount: stored?.localRecoveryOldOutboxCount ?? null,
      selfRepairSourceCommitted: stored?.preservedSelfRepairCommitted ?? null,
      selfRepairCompletedAt: stored?.selfRepairCompletedAt ?? null };
  }
  async completeLocalSelfRepair(expectedCommitted: string, convergedCommitted: string, completedAt: string) {
    const before = validateEnvelope(expectedCommitted)!;
    const after = validateEnvelope(convergedCommitted)!;
    const oldOutbox = (before.sync as { outbox: SyncOperation[] }).outbox;
    if (!Number.isFinite(Date.parse(completedAt)) || before.deviceId !== after.deviceId ||
        (after.sync as { outbox: SyncOperation[] }).outbox.length !== 0 ||
        Object.keys(after.domain as object).length < Object.keys(before.domain as object).length)
      throw new Error("同期自己修復のローカル確定データが不正です。");
    const transaction = this.database.transaction(STORE_NAME, "readwrite");
    const done = transactionDone(transaction);
    try {
      const store = transaction.objectStore(STORE_NAME);
      const current = await requestResult(store.get(this.scope) as IDBRequest<StoredScope | undefined>);
      if (!current?.localRecoveryMode || current.committed !== expectedCommitted || current.journal !== null ||
          !current.preservedRecoveryJournal || !current.preservedRecoveryCommitted ||
          (current.preservedSelfRepairCommitted && current.preservedSelfRepairCommitted !== expectedCommitted))
        throw new Error("同期自己修復中にローカルデータが変更されました。");
      store.put({ ...current, committed: convergedCommitted, journal: null,
        preservedSelfRepairCommitted: expectedCommitted, selfRepairCompletedAt: completedAt,
        localRecoveryMode: false, recoveryCompleted: true,
        localRecoveryOldOutboxCount: current.localRecoveryOldOutboxCount ?? oldOutbox.length });
      await done;
    } catch (reason) {
      try { transaction.abort(); } catch { /* Already settled. */ }
      await done.catch(() => undefined);
      throw reason;
    }
    const verified = await this.read();
    if (!verified || verified.localRecoveryMode || verified.committed !== convergedCommitted ||
        verified.preservedSelfRepairCommitted !== expectedCommitted || !verified.recoveryCompleted)
      throw new Error("同期自己修復の確定後検証に失敗しました。");
  }
  /** A single IDB transaction installs the local-only generation and archives the exact WAL. */
  async restoreJournalLocally(expectedCommitted: string, expectedJournal: string, recoveredAt: string) {
    const committed = validateEnvelope(expectedCommitted)!;
    const journal = validateEnvelope(expectedJournal)!;
    if (committed.deviceId !== journal.deviceId || !Number.isFinite(Date.parse(recoveredAt)))
      throw new Error("ローカル復旧元を検証できません。");
    const applicationNodes = Object.keys(committed.domain as object);
    const journalNodes = journal.domain as Record<string, unknown>;
    const applicationOutbox = (committed.sync as { outbox: SyncOperation[] }).outbox;
    const oldOutbox = (journal.sync as { outbox: SyncOperation[] }).outbox;
    const oldIds = new Set(oldOutbox.map((operation) => operation.opId));
    if (oldIds.size !== oldOutbox.length ||
        applicationNodes.some((id) => !Object.hasOwn(journalNodes, id)) ||
        applicationOutbox.some((operation) => !oldIds.has(operation.opId)) ||
        [...(journal.history as { past: unknown[]; future: unknown[] }).past,
          ...(journal.history as { past: unknown[]; future: unknown[] }).future].some((entry) =>
          !entry || typeof entry !== "object" || !Array.isArray((entry as { targets?: unknown }).targets)))
      throw new Error("JournalがApplicationまたは履歴を完全に保持していません。");
    const newDeviceId = `local-recovery-${globalThis.crypto.randomUUID()}`;
    const recovered = JSON.stringify({ ...journal, deviceId: newDeviceId, nextLocalSeq: 1,
      sync: { ...journal.sync as object, outbox: [], seenOpIds: [] } });
    validateEnvelope(recovered);
    const nodeCount = Object.keys(journal.domain as object).length;
    const archivedOutboxCount = oldOutbox.length;
    const transaction = this.database.transaction(STORE_NAME, "readwrite");
    const done = transactionDone(transaction);
    try {
      const objectStore = transaction.objectStore(STORE_NAME);
      const current = await requestResult(objectStore.get(this.scope) as IDBRequest<StoredScope | undefined>);
      if (!current || current.localRecoveryMode || current.recoveryCompleted ||
          current.committed !== expectedCommitted || current.journal !== expectedJournal ||
          (current.preservedRecoveryJournal && current.preservedRecoveryJournal !== expectedJournal) ||
          (current.preservedRecoveryCommitted && current.preservedRecoveryCommitted !== expectedCommitted))
        throw new Error("ローカル復旧元が変更済み、または復旧済みです。");
      objectStore.put({ ...current, committed: recovered, journal: null,
        preservedRecoveryCommitted: expectedCommitted, preservedRecoveryJournal: expectedJournal,
        localRecoveryMode: true, localRecoveryAt: recoveredAt,
        localRecoveryNodeCount: nodeCount, localRecoveryOldOutboxCount: archivedOutboxCount });
      await done;
    } catch (reason) {
      try { transaction.abort(); } catch { /* Transaction may already have settled. */ }
      await done.catch(() => undefined);
      throw reason;
    }
    const verified = await this.read();
    if (!verified?.localRecoveryMode || verified.committed !== recovered ||
        verified.preservedRecoveryJournal !== expectedJournal ||
        verified.preservedRecoveryCommitted !== expectedCommitted)
      throw new Error("ローカル復旧後の再読み取り検証に失敗しました。");
    return { nodeCount, archivedOutboxCount };
  }
  async loadAuthoritativeRecoveryPlan() { return (await this.read())?.authoritativeRecoveryPlan ?? null; }
  async loadPreservedRecoveryEvidence() {
    const stored = await this.read();
    return { journal: stored?.preservedRecoveryJournal ?? null,
      committed: stored?.preservedRecoveryCommitted ?? null,
      plan: stored?.authoritativeRecoveryPlan ?? null };
  }
  async saveAuthoritativeRecoveryPlan(expectedCommitted: string, expectedJournal: string, planRaw: string) {
    JSON.parse(planRaw);
    await this.update((current) => {
      if (current.committed !== expectedCommitted || current.journal !== expectedJournal || current.recoveryCompleted ||
          (current.authoritativeRecoveryPlan && current.authoritativeRecoveryPlan !== planRaw))
        throw new Error("復旧計画の保存前にローカル状態が変化しました。");
      return { ...current, authoritativeRecoveryPlan: planRaw };
    });
    if (await this.loadAuthoritativeRecoveryPlan() !== planRaw)
      throw new Error("復旧計画の再読み取り検証に失敗しました。");
  }
  async finalizeAuthoritativeRecovery(expectedCommitted: string, expectedJournal: string,
    expectedPlanRaw: string, recoveredCommitted: string) {
    const pending = validateEnvelope(expectedJournal)!;
    const recovered = validateEnvelope(recoveredCommitted)!;
    const plan = JSON.parse(expectedPlanRaw) as { operations: SyncOperation[]; finalNodes: VersionedNode[] };
    const sync = pending.sync as { outbox: SyncOperation[]; seenOpIds: string[] };
    const expected = { ...pending,
      nextLocalSeq: Number(pending.nextLocalSeq) + plan.operations.length,
      domain: Object.fromEntries(plan.finalNodes.map((record) => [record.value.id, record])),
      sync: { ...sync, outbox: [], seenOpIds: [...new Set([...sync.seenOpIds,
        ...plan.operations.map((operation) => operation.opId)])].slice(-500) },
    };
    if (canonical(recovered) !== canonical(expected) || recoveredCommitted !== JSON.stringify(expected))
      throw new Error("復旧確定データが保全済み計画と一致しません。");
    const transaction = this.database.transaction(STORE_NAME, "readwrite");
    const done = transactionDone(transaction);
    try {
      const objectStore = transaction.objectStore(STORE_NAME);
      const current = await requestResult(objectStore.get(this.scope) as IDBRequest<StoredScope | undefined>);
      if (!current || current.committed !== expectedCommitted || current.journal !== expectedJournal ||
          current.authoritativeRecoveryPlan !== expectedPlanRaw || current.recoveryCompleted)
        throw new Error("復旧確定前にローカル状態が変化しました。");
      objectStore.put({ ...current, committed: recoveredCommitted, journal: null,
        preservedRecoveryJournal: expectedJournal, preservedRecoveryCommitted: expectedCommitted,
        recoveryCompleted: true });
      await done;
    } catch (reason) {
      try { transaction.abort(); } catch { /* Transaction may have settled. */ }
      await done.catch(() => undefined);
      throw reason;
    }
  }
  /** One IndexedDB transaction: old WAL survives every failed precondition or failed write. */
  async finalizeRecovery(expectedCommitted: string, expectedJournal: string, recoveredCommitted: string,
    repairOperations: SyncOperation[] = [], candidateBeforeRepair?: Map<string, VersionedNode>) {
    const pending = validateEnvelope(expectedJournal)!;
    validateEnvelope(recoveredCommitted);
    const sync = pending.sync as { outbox: SyncOperation[]; seenOpIds: string[] };
    let expected: Record<string, unknown> = { ...pending, sync: { ...sync, outbox: [] } };
    if (repairOperations.length) {
      const deviceId = pending.deviceId;
      const nextLocalSeq = pending.nextLocalSeq;
      if (typeof deviceId !== "string" || !Number.isSafeInteger(nextLocalSeq) ||
          typeof nextLocalSeq !== "number") throw new Error("復旧修復operationの識別情報が不正です。");
      const journalDomain = pending.domain as Record<string, VersionedNode>;
      if (!candidateBeforeRepair || candidateBeforeRepair.size !== Object.keys(journalDomain).length ||
          [...candidateBeforeRepair].some(([id, record]) => !journalDomain[id] ||
            canonical({ ...record, value: { ...record.value, sortKey: null } }) !==
            canonical({ ...journalDomain[id], value: { ...journalDomain[id].value, sortKey: null } })))
        throw new Error("復旧修復前candidateがjournalのsortKey以外と一致しません。");
      const domain = Object.fromEntries(candidateBeforeRepair);
      const outboxIds = new Set([...sync.outbox.map((operation) => operation.opId), ...sync.seenOpIds]);
      const seenRepairIds = new Set<string>();
      const withoutSortKey = (record: VersionedNode["value"]) => canonical({ ...record, sortKey: null });
      for (const [index, operation] of repairOperations.entries()) {
        const current = domain[operation.targetNodeId];
        if (!current || operation.type !== "update" || operation.deviceId !== deviceId ||
            operation.localSeq !== nextLocalSeq + index || operation.opId !== `${deviceId}:${operation.localSeq}` ||
            outboxIds.has(operation.opId) || seenRepairIds.has(operation.opId) ||
            operation.baseRevision !== current.revision ||
            (operation.payload.node as VersionedNode["value"] | undefined)?.id !== operation.targetNodeId ||
            withoutSortKey(operation.payload.node as VersionedNode["value"]) !== withoutSortKey(current.value))
          throw new Error("復旧修復operationがjournalのsortKey以外を変更します。");
        seenRepairIds.add(operation.opId);
        const acknowledgement = applyRevisionOperation(current, operation);
        if (acknowledgement.result !== "applied" || !acknowledgement.record)
          throw new Error("復旧修復operationのrevisionが不正です。");
        domain[operation.targetNodeId] = acknowledgement.record;
      }
      if (planRecoverySortKeyRepair(new Map(Object.entries(domain))).changedNodeCount !== 0)
        throw new Error("復旧修復後のsortKeyが一意ではありません。");
      expected = { ...pending, nextLocalSeq: nextLocalSeq + repairOperations.length,
        domain, sync: { ...sync, outbox: [] } };
    }
    if (recoveredCommitted !== JSON.stringify(expected))
      throw new Error("復旧確定データがjournalと一致しません。");
    const transaction = this.database.transaction(STORE_NAME, "readwrite");
    const done = transactionDone(transaction);
    const objectStore = transaction.objectStore(STORE_NAME);
    try {
      const current = await requestResult(objectStore.get(this.scope) as IDBRequest<StoredScope | undefined>);
      if (!current || current.committed !== expectedCommitted || current.journal !== expectedJournal ||
          current.recoveryCompleted) throw new Error("復旧中にローカル状態が変更されました。確定を停止しました。");
      objectStore.put({ ...current, committed: recoveredCommitted, journal: null, recoveryCompleted: true });
      await done;
    } catch (error) {
      try { transaction.abort(); } catch { /* The transaction may already be finished. */ }
      await done.catch(() => undefined);
      throw error;
    }
  }
  writeJournal(value: string) { return this.update((current) => ({ ...current, journal: value })); }
  writeCommitted(value: string) { return this.update((current) => ({ ...current, committed: value })); }
  clearJournal() { return this.update((current) => ({ ...current, journal: null })); }
}
