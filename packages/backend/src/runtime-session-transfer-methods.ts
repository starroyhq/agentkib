import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { z } from "zod";
import { parameters } from "./rpc";
import { readMethod } from "./runtime-methods";
import { handoffFormat, sanitizeHandoffExport } from "./session-handoff";
import { listNativeImportsAt } from "./session-native-imports";
import type { SessionTransferReadWork } from "./session-transfer-read-work";
import type { BackendStore } from "./store";
import { isTaskCancellation, TaskAdmissionError } from "./task-executor";
import {
  assertContinuationWorkspaceIdentity,
  requireUniqueContinuationWorkspace,
} from "./workspace-identity";

const nativeImportsRequest = z.object({ workspaceId: z.string() });
const sanitizeRequest = z.object({ format: handoffFormat, editedContent: z.string() });

export function sessionTransferReadMethods({
  store,
  dataDir,
  work,
}: {
  store(): BackendStore;
  dataDir(): string;
  work(): SessionTransferReadWork | undefined;
}) {
  return {
    [RUNTIME_METHODS.listNativeImports]: readMethod((params) => {
      const { workspaceId } = parameters(nativeImportsRequest, params);
      const owner = store();
      const scope = requireUniqueContinuationWorkspace(owner, workspaceId);
      const input = [dataDir(), scope.archiveWorkspaceId] as const;
      const worker = work();
      if (!worker) return listNativeImportsAt(...input);
      const verifyScope = () => assertContinuationWorkspaceIdentity(owner, workspaceId, scope);
      return worker.read("native-import-list", [...input]).then(
        (result) => {
          verifyScope();
          return result;
        },
        (error: unknown) => {
          // Worker errors can carry a path from the old archive.
          if (!(error instanceof TaskAdmissionError) && !isTaskCancellation(error)) verifyScope();
          throw error;
        },
      );
    }),
    [RUNTIME_METHODS.sanitizeSessionHandoff]: readMethod((params) => {
      const { editedContent, format } = parameters(sanitizeRequest, params);
      const worker = work();
      return worker
        ? worker.read("sanitize-handoff", [editedContent, format])
        : sanitizeHandoffExport(editedContent, format);
    }),
  };
}
