import { lstatSync, mkdirSync, mkdtempSync, rmdirSync } from "node:fs";
import path from "node:path";
import { acquirePortableFileLease, existingFileLeaseBusy } from "../managed-session-lock";
import { userHome } from "../mcp-config-read";
import { canonicalize } from "../paths";
import { tmpdir } from "node:os";

type Client = {
  closed: Promise<void>;
  retire?: () => (() => void) | undefined;
};

// A shared lease tracks each ACP child through process exit. The terminal takes
// the exclusive lease before consuming its one-use launcher reservation.
type LoginLease = {
  busy(): boolean;
  hasClients?(): boolean;
  reserve(): () => void;
};

const HANDOFF_TIMEOUT_MS = 5_000;
const RESERVATION_MS = 30_000;

function removeReservation(folder: string, pending: string) {
  for (const directory of [pending, folder]) {
    try {
      rmdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn("Could not remove Antigravity login reservation");
    }
  }
}

export class AntigravityLoginHandoff {
  #clients = new Set<Client>();
  #handoff = false;
  #pending?: string;

  track(client: Client) {
    this.#clients.add(client);
    void client.closed.then(() => this.#clients.delete(client));
  }

  available(lease: Omit<LoginLease, "reserve">) {
    try {
      return this.blockingReason(lease) === undefined;
    } catch {
      return false;
    }
  }

  blockingReason(
    lease: Omit<LoginLease, "reserve">,
  ): "login-in-progress" | "active-lease" | undefined {
    try {
      if (this.#handoff || this.#isPending() || lease.busy()) return "login-in-progress";
      if (
        (!this.#clients.size && lease.hasClients?.()) ||
        [...this.#clients].some(({ retire }) => retire?.() === undefined)
      )
        return "active-lease";
    } catch {
      throw new Error("account_unavailable");
    }
  }

  assertCanStart() {
    if (this.#handoff || this.#isPending()) throw new Error("session-unavailable");
  }

  #isPending() {
    if (!this.#pending) return false;
    try {
      lstatSync(this.#pending);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
      this.#pending = undefined;
      return false;
    }
  }

  async launch(lease: LoginLease, launch: (pending: string) => Promise<unknown>) {
    if (!this.available(lease)) throw new Error("account_unavailable");
    this.#handoff = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let release: (() => void) | undefined;
    let folder: string | undefined;
    let pending: string | undefined;
    try {
      const clients = [...this.#clients];
      const probes = clients.map((client) => client.retire?.());
      if (probes.some((stop) => !stop)) throw new Error("account_unavailable");
      for (const stop of probes) stop!();
      await Promise.race([
        Promise.all(clients.map(({ closed }) => closed)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("account_unavailable")), HANDOFF_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
      try {
        release = lease.reserve();
      } catch (error) {
        if (error instanceof Error && error.message === "session-managed-by-another-runtime")
          throw new Error("account_unavailable");
        throw error;
      }
      folder = mkdtempSync(path.join(tmpdir(), "agentkib-agy-login-"));
      pending = path.join(folder, "pending");
      mkdirSync(pending, { mode: 0o700 });
      await launch(pending);
      const reservation = { folder, pending };
      this.#pending = pending;
      setTimeout(() => {
        removeReservation(reservation.folder, reservation.pending);
      }, RESERVATION_MS).unref();
      folder = undefined;
    } finally {
      if (folder) removeReservation(folder, pending ?? path.join(folder, "pending"));
      release?.();
      clearTimeout(timer);
      this.#handoff = false;
    }
  }
}

const gates = new Map<string, AntigravityLoginHandoff>();

export function antigravityLoginGate(environment: NodeJS.ProcessEnv) {
  const home = canonicalize(userHome(environment));
  const directory = path.join(home, ".agentkib", "antigravity-launch");
  const file = path.join(directory, "account.lock");
  let gate = gates.get(file);
  if (!gate) {
    gate = new AntigravityLoginHandoff();
    gates.set(file, gate);
  }
  const parent = path.dirname(directory);
  const verify = (target: string) => {
    const stat = lstatSync(target);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o022) !== 0
    )
      throw new Error("session-unavailable");
  };
  const create = () => {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    verify(parent);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    verify(directory);
  };
  // The login shell and all host workers use this same empty lock file. Never
  // replace it on handoff, even when the file has no current lock holder.
  const busy = (shared = true) => {
    try {
      verify(parent);
      verify(directory);
      return existingFileLeaseBusy(file, shared);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new Error("session-unavailable");
    }
  };
  return {
    gate,
    file,
    busy,
    hasClients: () => busy(false),
    reserve: () => {
      create();
      return acquirePortableFileLease(file);
    },
    acquireClient: () => {
      gate.assertCanStart();
      create();
      return acquirePortableFileLease(file, true);
    },
  };
}
