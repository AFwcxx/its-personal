import { Dexie, type Table } from "dexie";
import type { useSessionStore } from "../stores/session.js";

export type PendingState = "pending" | "failed";

export interface PendingOperation {
  operationId: string;
  entityType: "task" | "subtask" | "subtask-order" | "tag" | "link" | "note" | "tracker" | "tracker-mark";
  entityId: string;
  method: "POST" | "PATCH" | "DELETE";
  path: string;
  body: Record<string, unknown>;
  base?: Record<string, unknown>;
  // Missing on older rows, which may already have been sent.
  sent?: boolean;
  state: PendingState;
  retryable?: boolean;
  createdAt: string;
  updatedAt: string;
}

class OfflineDb extends Dexie {
  operations!: Table<PendingOperation, string>;

  constructor() {
    super("its-personal-offline");
    this.version(1).stores({
      operations: "operationId, entityId, entityType, state, updatedAt"
    });
    this.version(2).stores({
      operations: "operationId, entityId, entityType, state, createdAt, updatedAt"
    });
  }
}

export const offlineDb = new OfflineDb();
const memoryOperations = new Map<string, PendingOperation>();

export function hasDurableOutbox() {
  if (typeof window !== "undefined" && (window as unknown as { __forceMemoryOutbox?: boolean }).__forceMemoryOutbox) return false;
  return typeof indexedDB !== "undefined";
}

const sessionStorageKey = "its-personal-offline-dialog-shown";

export function generateLocalId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const value = Array.from(bytes, (byte) => byte.toString(36).padStart(2, "0")).join("");
  return `${prefix}_${value}`;
}

export function shouldShowOfflineDialog(): boolean {
  if (sessionStorage.getItem(sessionStorageKey) === "true") return false;
  sessionStorage.setItem(sessionStorageKey, "true");
  return true;
}

export async function pendingOperations(): Promise<PendingOperation[]> {
  if (!hasDurableOutbox()) return [...memoryOperations.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const operations = await offlineDb.operations.toArray();
  return operations.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function pendingEntityState(entityId: string): Promise<PendingState | null> {
  if (!hasDurableOutbox()) {
    const operations = [...memoryOperations.values()].filter((operation) => operation.entityId === entityId);
    if (operations.some((operation) => operation.state === "failed")) return "failed";
    return operations.length > 0 ? "pending" : null;
  }
  const operations = await offlineDb.operations.where("entityId").equals(entityId).toArray();
  if (operations.some((operation) => operation.state === "failed")) return "failed";
  return operations.length > 0 ? "pending" : null;
}

export async function savePendingOperation(operation: PendingOperation): Promise<void> {
  const storable = plainOperation(operation);
  if (!hasDurableOutbox()) {
    memoryOperations.set(storable.operationId, storable);
    return;
  }
  await offlineDb.operations.put(storable);
}

function plainOperation(operation: PendingOperation): PendingOperation {
  function plainFields({ notes, ...rest }: Record<string, unknown>): Record<string, unknown> {
    if (typeof notes === "string") return { ...JSON.parse(JSON.stringify(rest)), notes };
    return JSON.parse(JSON.stringify(notes === undefined ? rest : { ...rest, notes }));
  }
  return { ...operation, body: plainFields(operation.body), ...(operation.base && { base: plainFields(operation.base) }) };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "string" || typeof b === "string") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameBody(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(bodyWithoutOperationId(a));
  return keys.length === Object.keys(bodyWithoutOperationId(b)).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}

async function entityOperations(operation: Pick<PendingOperation, "entityId" | "entityType">): Promise<PendingOperation[]> {
  const rows = hasDurableOutbox()
    ? await offlineDb.operations.where("entityId").equals(operation.entityId).sortBy("createdAt")
    : (await pendingOperations()).filter((row) => row.entityId === operation.entityId);
  return rows.filter((row) => row.entityType === operation.entityType);
}

export async function hasPendingTaskCreate(taskId: string): Promise<boolean> {
  const operations = await entityOperations({ entityType: "task", entityId: taskId });
  return operations.some((operation) => operation.method === "POST" && operation.path === "/api/planner/tasks");
}

let memoryTransaction = Promise.resolve();

async function outboxTransaction<T>(run: () => Promise<T>): Promise<T> {
  if (hasDurableOutbox()) return await offlineDb.transaction("rw", offlineDb.operations, run);
  const result = memoryTransaction.then(run);
  memoryTransaction = result.then(() => undefined, () => undefined);
  return await result;
}

export async function saveCompactedPendingOperation(operation: PendingOperation): Promise<PendingOperation | null> {
  return (await enqueuePendingOperation(operation)).operation;
}

export async function enqueuePendingOperation(operation: PendingOperation) {
  return await outboxTransaction(async () => {
    const existing = await entityOperations(operation);
    const latest = existing.at(-1);
    const isTask = operation.entityType === "task";
    const queued = await compactOperation(isTask ? { ...operation, sent: false } : operation, existing);
    return {
      operation: queued,
      statusChanged: !queued || !latest || latest.state !== queued.state ||
        (isTask && queued.createdAt !== latest.createdAt)
    };
  });
}

export async function claimTaskOperation(entityId: string, expectedId?: string): Promise<PendingOperation | undefined> {
  return await outboxTransaction(async () => {
    const [next] = await entityOperations({ entityType: "task", entityId });
    if (!next || next.retryable === false || (expectedId && next.operationId !== expectedId)) return undefined;
    if (next.sent !== true) {
      if (hasDurableOutbox()) await offlineDb.operations.update(next.operationId, { sent: true });
      else memoryOperations.set(next.operationId, { ...next, sent: true });
    }
    return next;
  });
}

async function compactOperation(operation: PendingOperation, existing: PendingOperation[]): Promise<PendingOperation | null> {
  if (operation.entityType === "task") {
    const latest = existing.at(-1);
    // A sent operation or a different action is a barrier to compaction.
    existing = latest?.sent === false ? [latest] : [];
    if (latest && operation.createdAt <= latest.createdAt) {
      operation = { ...operation, createdAt: new Date(Date.parse(latest.createdAt) + 1).toISOString() };
    }
  }
  const pendingCreate = existing.find((candidate) => candidate.method === "POST" && !candidate.path.endsWith("/complete"));

  if (pendingCreate && operation.method === "PATCH") {
    const compacted = {
      ...pendingCreate,
      body: { ...pendingCreate.body, ...operation.body, operationId: pendingCreate.operationId },
      updatedAt: operation.updatedAt,
      state: "pending" as const,
      retryable: true
    };
    await savePendingOperation(compacted);
    return compacted;
  }

  if (pendingCreate && operation.method === "DELETE") {
    await removePendingOperation(pendingCreate.operationId);
    return null;
  }

  const sameMethod = existing.find((candidate) => candidate.method === operation.method && candidate.path === operation.path);
  if (sameMethod && sameBody(sameMethod.body, operation.body)) return sameMethod;
  if (sameMethod && operation.method === "PATCH") {
    // An unsent task PATCH can be replaced by a single put; the send claim makes it immutable.
    const reuseId = operation.entityType === "task";
    const compacted = compactPatch(sameMethod, reuseId ? { ...operation, operationId: sameMethod.operationId, createdAt: sameMethod.createdAt } : operation);
    if (!reuseId || !compacted) await removePendingOperation(sameMethod.operationId);
    if (!compacted) return null;
    await savePendingOperation(compacted);
    return compacted;
  }

  if (operation.method === "PATCH") {
    const compacted = compactPatch(null, operation);
    if (!compacted) return null;
    await savePendingOperation(compacted);
    return compacted;
  }

  await savePendingOperation(operation);
  return operation;
}

function compactPatch(existing: PendingOperation | null, operation: PendingOperation): PendingOperation | null {
  const operationBody = bodyWithoutOperationId(operation.body);
  const base = { ...(operation.base ?? {}), ...(existing?.base ?? {}) };
  const merged = { ...(existing ? bodyWithoutOperationId(existing.body) : {}), ...operationBody };

  for (const key of Object.keys(merged)) {
    if (Object.prototype.hasOwnProperty.call(base, key) && sameValue(merged[key], base[key])) {
      delete merged[key];
    }
  }

  if (Object.keys(merged).length === 0) return null;

  return {
    ...operation,
    body: { ...merged, operationId: operation.operationId },
    base,
    state: "pending",
    retryable: true
  };
}

function bodyWithoutOperationId(body: Record<string, unknown>): Record<string, unknown> {
  const { operationId: _operationId, ...rest } = body;
  return rest;
}

export async function removePendingOperation(operationId: string): Promise<void> {
  if (!hasDurableOutbox()) {
    memoryOperations.delete(operationId);
    return;
  }
  await offlineDb.operations.delete(operationId);
}

export async function removeFailedPendingOperations(): Promise<void> {
  if (!hasDurableOutbox()) {
    for (const [operationId, operation] of memoryOperations) {
      if (operation.state === "failed") memoryOperations.delete(operationId);
    }
    return;
  }
  await offlineDb.operations.where("state").equals("failed").delete();
}

export async function markPendingOperationFailed(operationId: string, retryable = true): Promise<void> {
  if (!hasDurableOutbox()) {
    const operation = memoryOperations.get(operationId);
    if (operation) memoryOperations.set(operationId, { ...operation, state: "failed", retryable, updatedAt: new Date().toISOString() });
    return;
  }
  await offlineDb.operations.update(operationId, { state: "failed", retryable, updatedAt: new Date().toISOString() });
}

export async function clearPendingOperations(): Promise<void> {
  memoryOperations.clear();
  if (hasDurableOutbox()) await offlineDb.operations.clear();
}

export async function sendPendingOperation(operation: PendingOperation, session: ReturnType<typeof useSessionStore>): Promise<Response> {
  return fetch(operation.path, {
    method: operation.method,
    headers: {
      "content-type": "application/json",
      ...session.authHeaders()
    },
    body: JSON.stringify(operation.body)
  });
}
