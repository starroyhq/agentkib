import type { AcpId } from "./antigravity-frame-value";

type ResumeReceipt = { session: string; settle: (code: bigint) => boolean };

export class AcpLateResumeRefusals {
  #receipts = new Map<AcpId, ResumeReceipt>();

  add(id: AcpId, session: string, settle: ResumeReceipt["settle"]) {
    if (this.#receipts.size === 128) {
      const first = this.#receipts.keys().next();
      if (!first.done) this.#receipts.delete(first.value);
    }
    this.#receipts.set(id, { session, settle });
  }

  take(id: AcpId, code: bigint | undefined) {
    const receipt = this.#receipts.get(id);
    this.#receipts.delete(id);
    if (!receipt || code === undefined) return;
    return { session: receipt.session, accept: () => receipt.settle(code) };
  }

  delete(id: AcpId) {
    this.#receipts.delete(id);
  }

  clear() {
    this.#receipts.clear();
  }
}
