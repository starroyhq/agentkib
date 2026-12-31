const TURN_HISTORY_LIMIT = 32;

export type CodexOccupancyPage = {
  turns: unknown;
  status?: unknown;
  complete?: boolean;
  resident?: boolean;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const OPEN = 1;
const CLOSED = 2;

function collectPageTurns(turns: unknown) {
  const rows = new Map<string, number>();
  let incomplete = !Array.isArray(turns);
  for (const row of Array.isArray(turns) ? turns : []) {
    if (!isObject(row) || typeof row.id !== "string" || !row.id) {
      incomplete = true;
      continue;
    }
    const reported =
      row.status === "inProgress"
        ? OPEN
        : ["completed", "failed", "interrupted"].includes(String(row.status))
          ? CLOSED
          : 0;
    const facts = (rows.get(row.id) ?? 0) | reported;
    if (!reported || facts === (OPEN | CLOSED)) incomplete = true;
    rows.set(row.id, facts);
  }
  return { rows, incomplete };
}

/** Tracks native activity independently of any command receipt or account authority. */
export class CodexTurnOccupancy {
  #open = new Set<string>();
  #starts = new Map<string, number>();
  #closed = new Set<string>();
  #gap = false;
  #overlap = false;
  #truncated = false;
  #clock = 0;
  #lastEvidence = 0;
  #lastCompletePage = 0;
  #revision = 0;

  get revision() {
    return this.#revision;
  }
  get settled() {
    return !this.#gap && !this.#overlap;
  }
  get truncated() {
    return this.#truncated;
  }
  get openIds(): ReadonlySet<string> {
    return this.#open;
  }
  get closedIds(): ReadonlySet<string> {
    return this.#closed;
  }

  isOpen(turnId: string) {
    return this.#open.has(turnId);
  }
  isClosed(turnId: string) {
    return this.#closed.has(turnId);
  }

  beginPage() {
    return ++this.#clock;
  }

  #setGap(gap: boolean) {
    if (this.#gap === gap) return;
    this.#gap = gap;
    this.#revision++;
  }

  fence() {
    this.#lastEvidence = ++this.#clock;
    this.#setGap(true);
  }

  start(turnId: string) {
    if (this.#closed.has(turnId) || this.#open.has(turnId)) return false;
    this.#lastEvidence = ++this.#clock;
    if (this.#open.size >= TURN_HISTORY_LIMIT) {
      this.#setGap(true);
      return false;
    }
    if (this.#open.size) this.#overlap = true;
    this.#open.add(turnId);
    this.#starts.set(turnId, this.#lastEvidence);
    this.#revision++;
    return true;
  }

  complete(turnId: string) {
    if (this.#closed.has(turnId)) return;
    this.#lastEvidence = ++this.#clock;
    this.#open.delete(turnId);
    this.#starts.delete(turnId);
    if (!this.#open.size) this.#overlap = false;
    this.#closed.add(turnId);
    if (this.#closed.size > TURN_HISTORY_LIMIT) {
      const first = this.#closed.values().next().value;
      if (first !== undefined) this.#closed.delete(first);
      this.#truncated = true;
    }
  }

  observe(page: CodexOccupancyPage, watermark = this.beginPage()) {
    const { rows, incomplete } = collectPageTurns(page.turns);
    const status = isObject(page.status) ? page.status.type : undefined;
    const idle = status === "idle" || status === "systemError";
    const fresh = watermark >= this.#lastEvidence;
    const superseded = watermark < this.#lastCompletePage;
    if (superseded) return { closedTurns: [] as string[] };
    if (page.complete === false || incomplete) this.#truncated = true;

    const closedTurns: string[] = [];
    const pageClosed = new Set<string>();
    let sawOpen = false;
    let pageTurn: string | undefined;
    for (const [id, facts] of rows) {
      if (this.isClosed(id)) pageClosed.add(id);
      if (facts === CLOSED && (this.#starts.get(id) ?? 0) <= watermark) {
        this.complete(id);
        closedTurns.push(id);
      }
    }
    for (const [id, facts] of rows) {
      if (facts & OPEN) {
        if (!pageClosed.has(id) && !this.isClosed(id)) {
          sawOpen = true;
          this.start(id);
          if (this.isOpen(id) && (pageTurn === undefined || id < pageTurn)) pageTurn = id;
        }
      }
    }
    if (fresh) {
      // A resident runtime's idle status describes the whole thread, including turns
      // omitted by backward pagination. An active status does not count or identify turns.
      const residentIdle = page.resident === true && idle && !sawOpen;
      const covered = page.complete === true || residentIdle;
      const unclear = incomplete || !covered || (status === "active" && !sawOpen);
      if (unclear) this.fence();
      else if (idle || status === "active") {
        this.#lastCompletePage = watermark;
        if (idle && !sawOpen && this.#open.size === 0) this.#setGap(false);
      }
    } else if (incomplete || (page.complete === false && !idle)) this.fence();
    return {
      currentTurn: fresh && this.settled ? pageTurn : undefined,
      closedTurns,
    };
  }
}
