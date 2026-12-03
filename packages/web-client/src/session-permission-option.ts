/** One permission choice reported by the host for the current provider. */
export interface SessionPermissionOption {
  id: string;
  name: string;
  description?: string;
  risky?: boolean;
  fullAccessOnly?: boolean;
  /** The host can disable a mode for the device, model or policy. */
  available?: boolean;
}
