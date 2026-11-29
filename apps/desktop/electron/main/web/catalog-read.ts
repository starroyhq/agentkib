import {
  REMOTE_ERROR_CONTRACT,
  REMOTE_ERROR_CODES,
  type ScopeRegistry,
  type CatalogScopeProof,
} from "@agentkib/runtime-protocol";
import { HttpError } from "./http-error";
import { runtimeRequestDeadline } from "./read-request-errors";

const RUNTIME_TIMEOUT_MS = 20_000;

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
  return async <T>(read: () => Promise<T>): Promise<T> => {
    const timeout = HttpError.fromContract(REMOTE_ERROR_CONTRACT.catalogReadTimeout);
    try {
      const remaining = expiresAt - performance.now();
      if (remaining <= 0) throw timeout;
      const value = await waitForRuntime(read(), timeout, remaining);
      if (performance.now() >= expiresAt) throw timeout;
      return value;
    } catch (error) {
      verifyReadAccess();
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
};

/** Share only unsettled reads for this device and its current access. */
export class CatalogHttpReads {
  #pending = new Map<string, { stamp: string; read: Promise<unknown> }>();

  constructor(
    private readonly request: (params: Record<string, unknown>) => Promise<unknown>,
    private readonly grantStamp: (hash: string) => string,
  ) {}

  async read(
    hash: string,
    display: boolean,
    trustedLocal: boolean,
    registry?: ReadCatalogRegistry,
  ): Promise<CatalogHttpProjection> {
    const key = display ? `${hash}:display` : hash;
    const stamp = this.grantStamp(hash);
    const canShare = trustedLocal || !!registry;
    const prior = canShare ? this.#pending.get(key) : undefined;
    const shared = prior?.stamp === stamp;
    const read = shared
      ? prior.read
      : this.request({
          operation: "catalog",
          ...(display && { catalogDisplay: true }),
          ...(registry && { catalogProof: true }),
        });
    if (canShare && !shared) {
      const flight = { stamp, read };
      this.#pending.set(key, flight);
      const release = () => {
        if (this.#pending.get(key) === flight) this.#pending.delete(key);
      };
      void read.then(release, release);
    }
    const value = await read;
    return registry
      ? { ...readCatalogProjection(value, registry), shared }
      : { result: value, shared };
  }
}

function readCatalogProjection(value: unknown, readRegistry: ReadCatalogRegistry) {
  const reply = value as Partial<CatalogScopeProof> | null;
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
