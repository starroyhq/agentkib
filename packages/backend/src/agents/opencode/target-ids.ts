import { OpenCodeBindingError } from "./binding-errors";

export type OpenCodeTargetIds = Readonly<{
  session: string;
  messages: readonly string[];
  parts: readonly string[];
}>;

const maxIds = 50_000;

function invalid(): never {
  throw new OpenCodeBindingError("physical-target-unverified");
}

function checkedList(values: readonly string[], pattern: RegExp): readonly string[] {
  if (!Array.isArray(values) || values.length > maxIds) return invalid();
  const copy = Array.from(values);
  if (
    !copy.every((value) => typeof value === "string" && pattern.test(value)) ||
    new Set(copy).size !== copy.length
  ) {
    return invalid();
  }
  return Object.freeze(copy);
}

export function checkedOpenCodeTargetIds(
  ids: OpenCodeTargetIds,
  expectedSession?: string,
): OpenCodeTargetIds {
  const { session } = ids;
  if (typeof session !== "string" || (expectedSession !== undefined && session !== expectedSession))
    return invalid();
  const prefix = /^ses_([a-f0-9]{32})$/.exec(session)?.[1];
  if (!prefix) return invalid();
  return Object.freeze({
    session,
    messages: checkedList(ids.messages, new RegExp(`^msg_${prefix}_[a-f0-9]{8}$`)),
    parts: checkedList(ids.parts, new RegExp(`^prt_${prefix}_[a-f0-9]{8}_[a-f0-9]{8}$`)),
  });
}
