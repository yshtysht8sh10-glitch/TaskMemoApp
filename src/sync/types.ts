export type SyncPhase =
  | "connecting"
  | "synced"
  | "pending"
  | "offline"
  | "retrying"
  | "error";

export type SyncOperationType =
  | "create"
  | "update"
  | "complete"
  | "uncomplete"
  | "softDelete"
  | "restore"
  | "purge"
  | "undo"
  | "redo"
  | "import";

export type SyncOperationStatus = "pending" | "retrying" | "failed";

export type SyncOperation = {
  /** Ownership adoption only; normal account synchronization never uses it. */
  ownership?: { reconcileId: string; expectedCurrent: VersionedNode | VersionedPinnedNote | VersionedFeatures | null };
  opId: string;
  deviceId: string;
  localSeq: number;
  targetNodeId: string;
  /** Missing means node for persisted V2 backward compatibility. */
  targetType?: "node" | "pinnedNote" | "features";
  type: SyncOperationType;
  baseRevision: number;
  payload: Record<string, unknown>;
  createdAt: string;
  status: SyncOperationStatus;
  attemptCount: number;
  nextRetryAt: string | null;
  lastError: string | null;
};

export type NewSyncOperation = Pick<
  SyncOperation,
  "targetNodeId" | "type" | "payload" | "createdAt"
> & { baseRevision?: number };

export type SyncNodeValue = Record<string, unknown> & {
  id: string;
  deletedAt?: string | null;
  purgedAt?: string | null;
};

export type VersionedNode = {
  value: SyncNodeValue;
  revision: number;
  lastOpId: string;
  lastDeviceId: string;
  lastLocalSeq: number;
  operationType: SyncOperationType;
};

export type PinnedNoteValue = { body: string };
export type VersionedPinnedNote = {
  value: PinnedNoteValue;
  revision: number;
  lastOpId: string;
  lastDeviceId: string;
  lastLocalSeq: number;
};

export type FeaturesValue = { ideasEnabled: boolean };
export type VersionedFeatures = {
  value: FeaturesValue;
  revision: number;
  lastOpId: string;
  lastDeviceId: string;
  lastLocalSeq: number;
};

export type SyncAcknowledgement = {
  opId: string;
  revision?: number;
  result?: "applied" | "superseded";
  record?: VersionedNode;
  pinnedNoteRecord?: VersionedPinnedNote;
  featuresRecord?: VersionedFeatures;
};

export type RecoveryConvergenceRequest = {
  identity: { deviceId: string; localSeq: number; createdAt: string };
  /** Diagnostic transaction reads only: never write a Node or Receipt. */
  diagnosticOnly?: boolean;
} & (
  | { targetType: "node"; targetNodeId: string; desired: SyncNodeValue; observed: VersionedNode | null }
  | { targetType: "pinnedNote"; desired: PinnedNoteValue; observed: VersionedPinnedNote | null }
  | { targetType: "features"; desired: FeaturesValue; observed: VersionedFeatures | null }
);

export type RecoveryConvergenceResult = {
  operation?: SyncOperation;
  acknowledgement?: SyncAcknowledgement;
};

export interface SyncAdapter {
  readonly dataVersion?: 2 | 3 | 4;
  readonly dataVersionValid?: boolean;
  connect(): Promise<void>;
  /** Server-backed exclusive lease. The callback must not start repair writes without it. */
  withExclusiveRepair?<T>(owner: string, task: () => Promise<T>): Promise<T>;
  assertExclusiveRepair?(): Promise<void>;
  /** Server-only snapshot for observation. Never starts a listener or writes. */
  readRecoverySnapshot?(): Promise<{ nodes: VersionedNode[]; pinnedNote?: VersionedPinnedNote; features?: VersionedFeatures; receiptDocumentCount: number }>;
  /** Transactionally rebase one desired value on the live server revision. */
  convergeRecoveryTarget?(request: RecoveryConvergenceRequest): Promise<RecoveryConvergenceResult>;
  /** Read-only receipt check. A failure must prevent recovery and uploading. */
  auditOutbox?(operations: SyncOperation[]): Promise<{ received: number; missing: number;
    /** Internal recovery identity audit; never emitted to diagnostic JSON. */
    receivedOperationIndexes?: number[] }>;
  /** Recovery may provide the exact preflight winner; a mismatch aborts before transaction writes. */
  upload(operation: SyncOperation, expected?: SyncAcknowledgement,
    /** Recovery-only optimistic precondition. null means the target must still be absent. */
    expectedCurrent?: VersionedNode | null, mayStart?: () => boolean): Promise<SyncAcknowledgement>;
  subscribe?(
    onRecord: (record: VersionedNode) => void | Promise<void>,
    onError: (reason: unknown) => void,
    onSnapshotApplied?: (source: 'cache' | 'server') => void,
    /** Optional durable snapshot receiver; legacy adapters may still deliver individual records. */
    onRecords?: (records: VersionedNode[]) => void | Promise<void>,
  ): () => void;
  readPinnedNote?(): Promise<VersionedPinnedNote | undefined>;
  subscribePinnedNote?(
    onRecord: (record: VersionedPinnedNote) => void | Promise<void>,
    onError: (reason: unknown) => void,
  ): () => void;
  readFeatures?(): Promise<VersionedFeatures | undefined>;
  subscribeFeatures?(
    onRecord: (record: VersionedFeatures) => void | Promise<void>,
    onError: (reason: unknown) => void,
  ): () => void;
}

export interface SyncPersistence {
  load(): Promise<string | null>;
  save(value: string): Promise<void>;
}

export type SyncState = {
  phase: SyncPhase;
  pendingCount: number;
  lastError: string | null;
};

export type SyncFailureKind = "offline" | "temporary" | "permanent";
