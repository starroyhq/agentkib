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
  readonly refusals: Map<string, Map<object, "pending" | "denied">>;
  retired: boolean;
  transferable: boolean;
  transferEpoch: number;
  latestEvidence: number;
};

export function modelRefusal(login: ModelLogin | undefined, model: string) {
  const sources = login?.refusals.get(model);
  if (!sources?.size) return;
  for (const state of sources.values()) if (state === "denied") return "denied";
  return "pending";
}

type Source = {
  login?: ModelLogin;
  latestEvidence?: number;
  latestLoss?: number;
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
  #evidenceSequence = 0;

  invalidate(session: CodexAppServerSession) {
    const binding = this.#bindings.get(session);
    if (binding) {
      binding.login.latestEvidence = ++this.#evidenceSequence;
      if (binding.source.login === binding.login)
        binding.source.latestLoss = binding.login.latestEvidence;
      this.#invalidateBinding(binding);
      return;
    }
    const sample = this.#sampling.get(session);
    if (sample?.login && sample.source.login === sample.login) {
      sample.login.latestEvidence = ++this.#evidenceSequence;
      sample.source.latestLoss = sample.login.latestEvidence;
      this.#suspendTransfers(sample.login);
    }
  }

  begin(home: string, session: CodexAppServerSession, resident: boolean) {
    const source = this.#sources.get(home) ?? {};
    this.#sources.set(home, source);
    const sequence = ++this.#evidenceSequence;
    const sample = { source, login: source.login };
    this.#sampling.set(session, sample);
    const latest = (binding?: Binding) =>
      Math.max(
        binding?.login.latestEvidence ?? 0,
        source.login?.latestEvidence ?? 0,
        source.latestEvidence ?? 0,
      );
    const publish = (login: ModelLogin) => {
      login.latestEvidence = Math.max(login.latestEvidence, sequence);
      if (source.login === login)
        source.latestEvidence = Math.max(source.latestEvidence ?? 0, sequence);
    };
    const lose = (login: ModelLogin) => {
      publish(login);
      if (source.login === login) source.latestLoss = Math.max(source.latestLoss ?? 0, sequence);
    };
    const finish = () => {
      if (this.#sampling.get(session) === sample) this.#sampling.delete(session);
    };
    const evaluate = (fingerprint: string, evidence: ModelAccountEvidence) => {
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
      const sameSource = !!prior && prior.fingerprint === fingerprint;
      if (
        latest(binding) > sequence &&
        !(
          verified &&
          ((sameSource && (source.latestLoss ?? 0) <= sequence) ||
            (binding?.resident && sameBinding && !binding.uncertain && !sameSource))
        )
      )
        throw new Error("session-retiring");
      return { binding, prior, sameBinding, oldLogin, verified, sameSource };
    };
    const commit = (fingerprint: string, evidence: ModelAccountEvidence) => {
      finish();
      const { binding, prior, sameBinding, oldLogin, verified } = evaluate(fingerprint, evidence);
      if (!verified) {
        const alreadyUncertain = binding?.uncertain;
        this.#invalidateBinding(binding);
        // A failed sample revokes cross-connection use; the last known login and its
        // denials remain the comparison point until a confirmed identity change.
        if (prior && (!oldLogin || oldLogin === prior)) {
          lose(prior);
          if (evidence === "signed-out" && (oldLogin === prior || !this.#hasResident(prior))) {
            this.#retire(prior);
            source.login = undefined;
          } else this.#suspendTransfers(prior, oldLogin !== prior || alreadyUncertain === true);
        }
        return {
          id: ++this.#epoch,
          fingerprint,
          evidence,
          refusals: new Map(),
          retired: true,
          transferable: false,
          transferEpoch: 0,
          latestEvidence: sequence,
        };
      }
      if (binding && sameBinding) {
        binding.uncertain = false;
        publish(binding.login);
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
          refusals: new Map(),
          retired: false,
          transferable: true,
          transferEpoch: 0,
          latestEvidence: sequence,
        };
        source.login = login;
      }
      login.transferable = true;
      publish(login);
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
      needsConfirmation: (fingerprint: string, evidence: ModelAccountEvidence) => {
        try {
          const { prior, sameBinding, sameSource, verified } = evaluate(fingerprint, evidence);
          if (!verified || !prior || sameBinding || sameSource) return false;
          // A changed first sample revokes transferable authorization, but cannot choose the
          // new public login or discard its predecessor's denials until the account agrees.
          lose(prior);
          this.#suspendTransfers(prior);
          return true;
        } catch (error) {
          finish();
          throw error;
        }
      },
      commit,
      finish,
      confirmed: (login: ModelLogin) => {
        finish();
        if (this.current(session, login)) publish(login);
      },
      fail: () => {
        if (this.#sampling.get(session) !== sample) return;
        const binding = this.#bindings.get(session);
        const login = binding?.login ?? sample.login;
        finish();
        if (binding?.resident) {
          if (source.login === login) lose(binding.login);
          this.#invalidateBinding(binding);
        } else if (login && source.login === login && latest(binding) <= sequence) {
          lose(login);
          this.#suspendTransfers(login);
        }
      },
    };
  }

  #invalidateBinding(binding: Binding | undefined) {
    if (!binding || binding.uncertain) return;
    binding.uncertain = true;
    binding.connectionEpoch++;
    binding.login.transferEpoch++;
  }

  recordDenial(login: ModelLogin) {
    login.latestEvidence = ++this.#evidenceSequence;
  }

  connectionEpoch(session: CodexAppServerSession) {
    return this.#bindings.get(session)?.connectionEpoch;
  }

  matchesResident(session: CodexAppServerSession, login: ModelLogin, epoch: number | undefined) {
    const binding = this.#bindings.get(session);
    return (
      !!binding &&
      binding.connectionEpoch === epoch &&
      binding.source.login === login &&
      this.current(session, login)
    );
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
