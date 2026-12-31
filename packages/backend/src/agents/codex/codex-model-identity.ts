import type { CodexAppServerSession } from "./codex-app-server";

export type ModelLogin = {
  readonly id: number;
  readonly fingerprint: string;
  readonly denied: Set<string>;
  retired: boolean;
  transferable: boolean;
  transferEpoch: number;
};

type Source = {
  login?: ModelLogin;
  revision: number;
};

type Binding = {
  source: Source;
  login: ModelLogin;
  uncertain: boolean;
  resident: boolean;
  connectionEpoch: number;
};

/** One time line per authentication source; resident owners can coexist with a cold reader. */
export class CodexModelIdentity {
  #sources = new Map<string, Source>();
  #bindings = new WeakMap<CodexAppServerSession, Binding>();
  #sampling = new WeakMap<
    CodexAppServerSession,
    { source: Source; login: ModelLogin | undefined }
  >();
  #residents = new Map<ModelLogin, Set<CodexAppServerSession>>();
  #epoch = 0;

  invalidate(session: CodexAppServerSession) {
    const binding = this.#bindings.get(session);
    if (binding) {
      if (!binding.uncertain) {
        binding.uncertain = true;
        binding.connectionEpoch++;
        binding.login.transferEpoch++;
      }
      return;
    }
    const sample = this.#sampling.get(session);
    if (sample?.login && sample.source.login === sample.login) this.#suspendTransfers(sample.login);
  }

  begin(home: string, session: CodexAppServerSession, resident: boolean) {
    const source = this.#sources.get(home) ?? { revision: 0 };
    this.#sources.set(home, source);
    const revision = source.revision;
    const sample = { source, login: source.login };
    this.#sampling.set(session, sample);
    return (fingerprint: string, verified: boolean, signedOut: boolean) => {
      if (this.#sampling.get(session) === sample) this.#sampling.delete(session);
      const binding = this.#bindings.get(session);
      const prior = source.login;
      const sameBinding =
        binding &&
        binding.source === source &&
        !binding.login.retired &&
        binding.login.fingerprint === fingerprint;
      if (
        source.revision !== revision &&
        (!prior || prior.retired || prior.fingerprint !== fingerprint || !verified) &&
        !(verified && sameBinding)
      )
        throw new Error("session-retiring");
      const oldLogin = binding?.login;
      if (!verified) {
        const alreadyUncertain = binding?.uncertain;
        this.invalidate(session);
        // A failed sample revokes cross-connection use; the last known login and its
        // denials remain the comparison point until a confirmed identity change.
        if (prior && (!oldLogin || oldLogin === prior)) {
          if (signedOut && (oldLogin === prior || !this.#hasResident(prior))) {
            this.#retire(prior);
            source.login = undefined;
            source.revision++;
          } else this.#suspendTransfers(prior, oldLogin !== prior || alreadyUncertain === true);
        }
        return {
          id: ++this.#epoch,
          fingerprint,
          denied: new Set<string>(),
          retired: true,
          transferable: false,
          transferEpoch: 0,
        };
      }
      if (sameBinding) {
        binding.uncertain = false;
        if (binding.login === prior) prior.transferable = true;
        return binding.login;
      }
      if (oldLogin) {
        this.#residents.get(oldLogin)?.delete(session);
        if (oldLogin !== prior && !this.#hasResident(oldLogin)) this.#retire(oldLogin);
      }
      let login = prior;
      if (!login || login.retired || login.fingerprint !== fingerprint) {
        if (prior) {
          prior.transferable = false;
          if (!this.#hasResident(prior)) this.#retire(prior);
        }
        login = {
          id: ++this.#epoch,
          fingerprint,
          denied: new Set(),
          retired: false,
          transferable: true,
          transferEpoch: 0,
        };
        source.login = login;
        source.revision++;
      }
      login.transferable = true;
      this.#bindings.set(session, {
        source,
        login,
        uncertain: false,
        resident,
        connectionEpoch: 0,
      });
      if (resident) {
        const owners = this.#residents.get(login) ?? new Set();
        this.#residents.set(login, owners);
        owners.add(session);
      }
      return login;
    };
  }

  connectionEpoch(session: CodexAppServerSession) {
    return this.#bindings.get(session)?.connectionEpoch;
  }

  recognizes(session: CodexAppServerSession, login: ModelLogin) {
    const binding = this.#bindings.get(session);
    return !login.retired && binding?.login === login && binding.source.login === login;
  }

  current(session: CodexAppServerSession, login: ModelLogin) {
    const binding = this.#bindings.get(session);
    return !login.retired && binding?.login === login && !binding.uncertain;
  }

  disconnect(session: CodexAppServerSession) {
    const binding = this.#bindings.get(session);
    if (!binding?.resident) return;
    const { login } = binding;
    const owners = this.#residents.get(login);
    owners?.delete(session);
    if (owners?.size === 0) {
      this.#residents.delete(login);
      if (binding.source.login !== login) this.#retire(login);
    }
  }

  #suspendTransfers(login: ModelLogin, bumpEpoch = true) {
    if (!login.transferable) return;
    login.transferable = false;
    if (bumpEpoch) login.transferEpoch++;
  }

  #hasResident(login: ModelLogin) {
    return [...(this.#residents.get(login) ?? [])].some((owner) => owner.connected);
  }

  #retire(login: ModelLogin) {
    login.retired = true;
    this.#residents.delete(login);
  }
}
