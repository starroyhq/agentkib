import type { CodexAppServerSession } from "./codex-app-server";

export type ModelAccountEvidence =
  | "identified-chatgpt"
  | "unscoped-chatgpt"
  | "other-account"
  | "invalid"
  | "signed-out";

export type ModelLogin = {
  readonly id: number;
  readonly fingerprint: string;
  readonly evidence: ModelAccountEvidence;
  readonly denied: Set<string>;
  retired: boolean;
  transferable: boolean;
  transferEpoch: number;
  latestVerifiedSample: number;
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
  #sampleSequence = 0;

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
    const sequence = ++this.#sampleSequence;
    const sample = { source, login: source.login };
    this.#sampling.set(session, sample);
    const canRevoke = (login: ModelLogin) => login.latestVerifiedSample <= sequence;
    const finish = () => {
      if (this.#sampling.get(session) === sample) this.#sampling.delete(session);
    };
    const commit = (fingerprint: string, evidence: ModelAccountEvidence) => {
      finish();
      const binding = this.#bindings.get(session);
      const prior = source.login;
      const sameBinding =
        binding &&
        binding.source === source &&
        !binding.login.retired &&
        binding.login.fingerprint === fingerprint;
      const oldLogin = binding?.login;
      // Losing the subject or routing cannot prove the known ChatGPT account changed.
      const losesIdentity = (login: ModelLogin | undefined) =>
        !!login &&
        login.fingerprint !== fingerprint &&
        (login.evidence === "identified-chatgpt" || login.evidence === "unscoped-chatgpt");
      const lostChatgptIdentity =
        evidence === "unscoped-chatgpt" &&
        (losesIdentity(oldLogin) || (!sameBinding && losesIdentity(prior)));
      const verified = evidence !== "invalid" && evidence !== "signed-out" && !lostChatgptIdentity;
      if (
        source.revision !== revision &&
        (!prior || prior.retired || prior.fingerprint !== fingerprint || !verified) &&
        !(verified && sameBinding)
      )
        throw new Error("session-retiring");
      if (!verified) {
        if (!resident && evidence !== "signed-out" && prior && !canRevoke(prior))
          throw new Error("session-retiring");
        const alreadyUncertain = binding?.uncertain;
        this.invalidate(session);
        // A failed sample revokes cross-connection use; the last known login and its
        // denials remain the comparison point until a confirmed identity change.
        if (prior && (!oldLogin || oldLogin === prior)) {
          if (evidence === "signed-out" && (oldLogin === prior || !this.#hasResident(prior))) {
            this.#retire(prior);
            source.login = undefined;
            source.revision++;
          } else this.#suspendTransfers(prior, oldLogin !== prior || alreadyUncertain === true);
        }
        return {
          id: ++this.#epoch,
          fingerprint,
          evidence,
          denied: new Set<string>(),
          retired: true,
          transferable: false,
          transferEpoch: 0,
          latestVerifiedSample: 0,
        };
      }
      if (sameBinding) {
        binding.uncertain = false;
        binding.login.latestVerifiedSample = Math.max(binding.login.latestVerifiedSample, sequence);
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
          evidence,
          denied: new Set(),
          retired: false,
          transferable: true,
          transferEpoch: 0,
          latestVerifiedSample: sequence,
        };
        source.login = login;
        source.revision++;
      }
      login.transferable = true;
      login.latestVerifiedSample = Math.max(login.latestVerifiedSample, sequence);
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
    // A failed read from an older source must not invalidate a newer observation.
    return {
      commit,
      finish,
      confirmed: (login: ModelLogin) => {
        finish();
        if (this.current(session, login))
          login.latestVerifiedSample = Math.max(login.latestVerifiedSample, sequence);
      },
      fail: () => {
        if (this.#sampling.get(session) !== sample) return;
        const binding = this.#bindings.get(session);
        const login = binding?.login ?? sample.login;
        finish();
        if (binding?.resident) this.invalidate(session);
        else if (source.revision === revision && login && canRevoke(login))
          this.#suspendTransfers(login);
      },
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
