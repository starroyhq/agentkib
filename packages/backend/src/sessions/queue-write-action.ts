import type { DatabaseSync } from "node:sqlite";
import {
  captureManagedWriteEffect,
  requireManagedWriteOnCommit,
} from "../managed/managed-write-epoch";

type ActionBoundary = {
  readonly savepoint: string;
  readonly survives: () => boolean;
  completed: boolean;
};

type PendingAction = {
  readonly boundary: ActionBoundary;
  readonly key: string;
  readonly requestId: string;
};
const pendingActions = new WeakMap<DatabaseSync, PendingAction>();
let nextAction = 0;

function beginAction(database: DatabaseSync): ActionBoundary {
  if (!database.isTransaction) throw new Error("transition-permit-mismatch");
  const savepoint = `managed_queue_action_${++nextAction}`;
  database.exec(`SAVEPOINT ${savepoint}`);
  try {
    const action = { savepoint, survives: captureManagedWriteEffect(database), completed: false };
    requireManagedWriteOnCommit(database, () => {
      if (!action.completed) throw new Error("control-outcome-unconfirmed");
    });
    return action;
  } catch (error) {
    undo(database, savepoint);
    throw error;
  }
}

function undo(database: DatabaseSync, savepoint: string): void {
  if (database.isTransaction) database.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
}

function releaseAction(database: DatabaseSync, action: ActionBoundary): void {
  if (!action.survives()) throw new Error("control-outcome-unconfirmed");
  database.exec(`RELEASE ${action.savepoint}`);
  action.completed = true;
}

/** Bound synchronous effects roll back together even if the parent catches the error. */
export function withQueueWriteAction<T>(database: DatabaseSync, write: () => T): T {
  const action = beginAction(database);
  try {
    const value = write();
    releaseAction(database, action);
    return value;
  } catch (error) {
    if (action.survives()) undo(database, action.savepoint);
    throw error;
  }
}

function pendingQueueWrite(database: DatabaseSync) {
  const pending = pendingActions.get(database);
  if (!pending) return;
  if (pending.boundary.survives()) return pending;
  pendingActions.delete(database);
}

/** The queue submitter must close this exact action before a surviving parent can commit. */
export function beginQueueWriteAction(
  database: DatabaseSync,
  key: string,
  requestId: string,
): void {
  if (pendingQueueWrite(database)) throw new Error("transition-permit-mismatch");
  pendingActions.set(database, { boundary: beginAction(database), key, requestId });
}

export function abortQueueWriteAction(database: DatabaseSync, key: string): void {
  const pending = pendingQueueWrite(database);
  if (!pending || pending.key !== key) return;
  undo(database, pending.boundary.savepoint);
  pendingActions.delete(database);
}

export function completeQueueWriteAction(
  database: DatabaseSync,
  key: string,
  requestId: string | undefined,
  write: () => boolean,
): boolean {
  const pending = pendingQueueWrite(database);
  if (!pending) return write();
  if (pending.key !== key) throw new Error("transition-permit-mismatch");
  try {
    if (pending.requestId !== requestId || !write()) throw new Error("control-outcome-unconfirmed");
    releaseAction(database, pending.boundary);
    pendingActions.delete(database);
    return true;
  } catch (error) {
    abortQueueWriteAction(database, key);
    throw error;
  }
}
