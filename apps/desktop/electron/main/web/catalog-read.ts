import {
  REMOTE_ERROR_CONTRACT,
  REMOTE_ERROR_CODES,
  RUNTIME_HTTP_REQUEST_TIMEOUT_MS as RUNTIME_TIMEOUT_MS,
  type ScopeRegistry,
  type CatalogScopeProof,
} from "@agentkib/runtime-protocol";
import type { CatalogLeadSummaries } from "@agentkib/backend/catalog-link-scope";
import type { CatalogReadCaller } from "@agentkib/backend/local-runtime-trace";
import { catalogReadRequest } from "./catalog-stream";
import { HttpError } from "./http-error";
import { runtimeRequestDeadline } from "./read-request-errors";

// The HTTP deadline does not cancel execution or settle the raw request.
async function waitForRuntime<T>(
  read: Promise<T>,
  timeout: HttpError,
  ms = RUNTIME_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout), Math.ceil(ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function waitForSessionRequest(read: Promise<unknown>, operation: unknown) {
  const { status, error, reason } = runtimeRequestDeadline(
    operation,
    REMOTE_ERROR_CODES.outcomeUnknown,
  );
  return waitForRuntime(read, new HttpError(status, error, undefined, reason));
}

export function catalogDeadline(verifyReadAccess: () => void) {
  const expiresAt = performance.now() + RUNTIME_TIMEOUT_MS;
  return async <T>(read: () => Promise<T>, onTimeout?: () => void): Promise<T> => {
    const timeout = HttpError.fromContract(REMOTE_ERROR_CONTRACT.catalogReadTimeout);
    try {
      const remaining = expiresAt - performance.now();
      if (remaining <= 0) throw timeout;
      const value = await waitForRuntime(read(), timeout, remaining);
      if (performance.now() >= expiresAt) throw timeout;
      return value;
    } catch (error) {
      verifyReadAccess();
      if (error === timeout) onTimeout?.();
      throw error;
    }
  };
}

export type ReadCatalogRegistry = () => Promise<ScopeRegistry>;
export type ReadCatalogWorkspaces = () => Promise<ScopeRegistry["workspaces"]>;
export type CatalogHttpProjection = {
  result: unknown;
  shared: boolean;
  workspaces?: ReadCatalogWorkspaces;
  leadSummaries?: CatalogLeadSummaries;
};

interface CatalogFlight {
  stamp: string;
  read: Promise<unknown>;
  pending: boolean;
}

/** A new reader only joins a flight whose previous waiter timed out. */
export class CatalogHttpReads {
  #abandoned = new Map<string, CatalogFlight>();

  constructor(
    private readonly request: (params: Record<string, unknown>) => Promise<unknown>,
    private readonly grantStamp: (hash: string) => string,
  ) {}

  read(
    hash: string,
    display: boolean,
    trustedLocal: boolean,
    registry: ReadCatalogRegistry | undefined,
    deadline: ReturnType<typeof catalogDeadline>,
    caller: CatalogReadCaller,
  ): Promise<CatalogHttpProjection> {
    const key = `${hash}:${display ? "display" : "summary"}:${registry ? "proof" : "legacy"}`;
    let flight: CatalogFlight | undefined;
    return deadline(
      async () => {
        const stamp = this.grantStamp(hash);
        const canShare = trustedLocal || !!registry;
        const prior = canShare ? this.#abandoned.get(key) : undefined;
        const shared = prior?.stamp === stamp;
        if (prior) this.#abandoned.delete(key);
        const read = shared
          ? prior.read
          : this.request({
              ...catalogReadRequest(caller),
              ...(display && { catalogDisplay: true }),
              ...(registry && { catalogProof: true }),
            });
        if (canShare) flight = shared ? prior : this.#watchFlight(key, stamp, read);
        const value = await read;
        return registry
          ? { ...readCatalogProjection(value, registry), shared }
          : { result: value, shared };
      },
      () => {
        if (flight?.pending) this.#abandoned.set(key, flight);
      },
    );
  }

  #watchFlight(key: string, stamp: string, read: Promise<unknown>): CatalogFlight {
    const flight = { stamp, read, pending: true };
    const release = () => {
      flight.pending = false;
      if (this.#abandoned.get(key) === flight) this.#abandoned.delete(key);
    };
    void read.then(release, release);
    return flight;
  }
}

function readCatalogProjection(value: unknown, readRegistry: ReadCatalogRegistry) {
  const reply = value as
    | (Partial<CatalogScopeProof> & { leadSummaries?: CatalogLeadSummaries })
    | null;
  const scope = reply?.scope;
  if (
    !reply ||
    typeof reply !== "object" ||
    !("result" in reply) ||
    !scope ||
    typeof scope.boot !== "string" ||
    !Number.isSafeInteger(scope.registry) ||
    !Number.isSafeInteger(scope.attribution)
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.catalogStale);
  return {
    result: reply.result,
    leadSummaries: reply.leadSummaries,
    async workspaces() {
      const current = await readRegistry();
      if (
        current.boot !== scope.boot ||
        current.registry !== scope.registry ||
        current.attribution !== scope.attribution
      )
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.catalogStale);
      return current.workspaces;
    },
  };
}
