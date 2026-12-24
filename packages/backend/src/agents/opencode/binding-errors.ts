export type OpenCodeBindingReason =
  | "unsupported-service-version"
  | "unverified-artifact"
  | "physical-target-unverified"
  | "environment-changed"
  | "configuration-unverified"
  | "preview-required";

export class OpenCodeBindingError extends Error {
  constructor(readonly reason: OpenCodeBindingReason) {
    super(reason);
    this.name = "OpenCodeBindingError";
  }
}
