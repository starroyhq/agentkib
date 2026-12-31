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

type Binding = { login: ModelLogin; uncertain: boolean; resident: boolean };

/** One time line per authentication source; resident owners can coexist with a cold reader. */
export class CodexModelIdentity {
  #sources = new Map<string, Source>();
  #bindings = new WeakMap<CodexAppServerSession, Binding>();
  #residents = new Map<ModelLogin, Set<CodexAppServerSession>>();
  #epoch = 0;

  invalidate(session: CodexAppServerSession) {
    const binding = this.#bindings.get(session);
    if (binding && !binding.uncertain) {
      binding.uncertain = true;
      binding.login.transferEpoch++;
    }
  }

  begin(home: string, session: CodexAppServerSession, resident: boolean) {
    const source = this.#sources.get(home) ?? { revision: 0 };
    this.#sources.set(home, source);
    const revision = source.revision;
    return (fingerprint: string, verified: boolean, signedOut: boolean) => {
      const binding = this.#bindings.get(session);
      if (binding && !binding.login.retired && binding.login.fingerprint === fingerprint) {
        binding.uncertain = !verified;
        return binding.login;
      }
      const prior = source.login;
      if (
        source.revision !== revision &&
        (!prior || prior.retired || prior.fingerprint !== fingerprint || !verified)
      )
        throw new Error("session-retiring");
      const oldLogin = binding?.login;
      if (oldLogin) this.#residents.get(oldLogin)?.delete(session);
      if (
        oldLogin &&
        oldLogin !== prior &&
        ![...(this.#residents.get(oldLogin) ?? [])].some((owner) => owner.connected)
      )
        this.#retire(oldLogin);
      if (!verified) {
        this.invalidate(session);
        if (prior) prior.transferable = false;
        if (signedOut && prior) {
          if (
            oldLogin === prior ||
            ![...(this.#residents.get(prior) ?? [])].some((owner) => owner.connected)
          ) {
            this.#retire(prior);
            source.login = undefined;
            source.revision++;
          }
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

      if (oldLogin && oldLogin === prior && oldLogin.fingerprint !== fingerprint) {
        oldLogin.transferable = false;
        if (![...(this.#residents.get(oldLogin) ?? [])].some((owner) => owner.connected))
          this.#retire(oldLogin);
      }
      let login = prior;
      if (!login || login.retired || login.fingerprint !== fingerprint) {
        if (prior) {
          prior.transferable = false;
          if (![...(this.#residents.get(prior) ?? [])].some((owner) => owner.connected))
            this.#retire(prior);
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
      this.#bindings.set(session, { login, uncertain: false, resident });
      if (resident) {
        const owners = this.#residents.get(login) ?? new Set();
        this.#residents.set(login, owners);
        owners.add(session);
      }
      return login;
    };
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
      if (!login.transferable) this.#retire(login);
    }
  }

  #retire(login: ModelLogin) {
    login.retired = true;
    this.#residents.delete(login);
  }
}
