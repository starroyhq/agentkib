import {
  parseRemoteErrorCode,
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  type RemoteErrorCode,
} from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";
import { snapshotField } from "./catalog-stream";
import { HttpError } from "./http-error";

type HttpErrorContract = {
  code: RemoteErrorCode;
  http: { status: number; reasonFor?: RemoteErrorCode };
};

const httpErrorContracts = new Map<RemoteErrorCode, HttpErrorContract>();
for (const contract of Object.values(REMOTE_ERROR_CONTRACT))
  if ("http" in contract) httpErrorContracts.set(contract.code, contract);

// Private host details that have a more specific existing public equivalent.
const privateReadRefusals = new Map<string, [HttpErrorContract, RemoteErrorCode?]>([
  ["session-not-adoptable", [REMOTE_ERROR_CONTRACT.sessionUnavailable]],
  [REMOTE_ERROR_CODES.sessionScopeChanged, [REMOTE_ERROR_CONTRACT.accessChanged]],
  [
    REMOTE_ERROR_CODES.nativeSessionWorkspaceMismatch,
    [REMOTE_ERROR_CONTRACT.sessionWorkspaceMismatch],
  ],
  [
    REMOTE_ERROR_CODES.codexHomeChanged,
    [REMOTE_ERROR_CONTRACT.staleState, REMOTE_ERROR_CODES.codexHomeChanged],
  ],
  [
    REMOTE_ERROR_CODES.codexHomeUnavailable,
    [REMOTE_ERROR_CONTRACT.staleState, REMOTE_ERROR_CODES.codexHomeUnavailable],
  ],
]);

// Compatibility: Read RPC faults from hosts without the refusal witness.
export function unwitnessedReadRefusal(error: unknown): HttpError | undefined {
  if (!(error instanceof RuntimeRequestError)) {
    // Local source checks signal these reasons directly, without an RPC envelope.
    const code = error instanceof Error ? error.message : undefined;
    if (code === REMOTE_ERROR_CODES.sessionUnavailable)
      return HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionUnavailable);
    const source = code && privateReadRefusals.get(code);
    return source ? HttpError.fromContract(...source) : undefined;
  }

  // The RPC wrapper also puts arbitrary exception text in detail. Only known
  // protocol codes and exact private host refusals can cross the public boundary.
  const detail = snapshotField(error.data, "detail");
  if (typeof detail !== "string") return;
  const privateRefusal = privateReadRefusals.get(detail);
  if (privateRefusal) return HttpError.fromContract(...privateRefusal);
  const code = parseRemoteErrorCode(detail);
  if (!code) return;
  const contract = httpErrorContracts.get(code);
  if (!contract) return HttpError.fromContract(REMOTE_ERROR_CONTRACT.sessionUnavailable);
  if (contract.http.reasonFor)
    return new HttpError(contract.http.status, contract.http.reasonFor, undefined, code);

  const reason = parseRemoteErrorCode(snapshotField(error.data, "reason"));
  const alias = reason && privateReadRefusals.get(reason);
  const reasonFor = reason && httpErrorContracts.get(reason)?.http.reasonFor;
  const publishedReason =
    alias?.[0].code === code ? alias[1] : reasonFor === code ? reason : undefined;
  return HttpError.fromContract(contract, publishedReason);
}
