import { CodexAppServerError, codexThreadMissing, codexWriterBusy } from "./codex-app-server";
import { codexControlRefusal } from "./control-reasons";
import {
  acknowledgeDispatchedManagedCommand,
  annotateManagedCommand,
  dispatchManagedCommand,
  readUnknownManagedCommands,
} from "../../managed-ledger";

/** Only the exact native thread identified by the request can confirm a resume. */
export function codexAttachedThread(response: unknown, expected: string | null | undefined) {
  if (!isObject(response) || !isObject(response.thread))
    throw new Error("native-session-unconfirmed");
  const thread = response.thread;
  const id = thread.id;
  if (typeof id !== "string" || !id || (expected && expected !== id))
    throw new Error("native-session-unconfirmed");
  return { response, thread, id };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An implicit native write belongs to the same request as its following control. */
export class CodexNativeAttachment {
  #phase: "unwritten" | "awaiting-confirmation" | "refused" | "confirmed" = "unwritten";

  constructor(
    private readonly dataDir: string,
    private readonly requestId: string,
  ) {}

  get unconfirmed() {
    return this.#phase === "awaiting-confirmation";
  }

  get refused() {
    return this.#phase === "refused";
  }

  pendingReceipt(request: { sessionId: string; requestId: string }, bootId: string) {
    return codexControlRefusal(request, bootId, "control-outcome-unconfirmed", "unknown");
  }

  dispatched(evidence: Record<string, unknown>) {
    annotateManagedCommand(this.dataDir, this.requestId, { ...evidence, attachmentOnly: true });
    dispatchManagedCommand(this.dataDir, this.requestId);
    this.#phase = "awaiting-confirmation";
  }

  rejected(error: unknown, accountRestricted: boolean) {
    if (
      this.unconfirmed &&
      error instanceof CodexAppServerError &&
      (accountRestricted ||
        codexWriterBusy(error) ||
        codexThreadMissing(error) ||
        error.code === -32601 ||
        error.code === -32602)
    )
      this.#phase = "refused";
  }

  confirmed() {
    this.#phase = "confirmed";
  }

  businessDispatch(evidence: Record<string, unknown>) {
    if (this.#phase !== "unwritten")
      acknowledgeDispatchedManagedCommand(this.dataDir, this.requestId, evidence);
    else dispatchManagedCommand(this.dataDir, this.requestId);
  }

  unresolved(sessionId: string, ignoreOwn: boolean, onlyOwn = false) {
    return readUnknownManagedCommands(this.dataDir, sessionId).some(({ requestId, evidence }) =>
      requestId === this.requestId
        ? !ignoreOwn &&
          (evidence?.attachmentOnly !== true || (this.#phase !== "confirmed" && !this.refused))
        : !onlyOwn,
    );
  }
}
