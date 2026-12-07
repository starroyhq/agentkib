export const sessionStateTypeScript = `
type SessionStateSchema = {
  $ref?: string;
  const?: unknown;
  enum?: readonly unknown[];
  oneOf?: readonly SessionStateSchema[];
  anyOf?: readonly SessionStateSchema[];
  allOf?: readonly SessionStateSchema[];
  not?: SessionStateSchema;
  if?: SessionStateSchema;
  then?: SessionStateSchema;
  else?: SessionStateSchema;
  type?: string | readonly string[];
  items?: SessionStateSchema;
  contains?: SessionStateSchema;
  required?: readonly string[];
  properties?: Readonly<Record<string, SessionStateSchema>>;
  additionalProperties?: false;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minLength?: number;
};

const { schema } = REMOTE_SESSION_STATE_CONTRACT;
const definitions: Readonly<Record<string, SessionStateSchema>> = schema.$defs;

function isUnknownSessionRecovery(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  const { kind } = fields;
  if (!Object.hasOwn(fields, "kind") || typeof kind !== "string" || !kind.length) return false;
  const { SessionControlRecovery, SessionRecoveryAction, SessionRecoverySignal } = schema.$defs;
  if (!SessionControlRecovery.oneOf.some((variant) => variant.properties.kind.const === kind))
    return true;
  const field = kind === "action" ? "action" : kind === "automatic" ? "signal" : undefined;
  if (!field || !Object.hasOwn(fields, field) || Object.keys(fields).length !== 2) return false;
  const name = fields[field];
  const known: readonly string[] = kind === "action" ? SessionRecoveryAction.enum : SessionRecoverySignal.enum;
  return typeof name === "string" && name.length > 0 && !known.includes(name);
}

function matchesSessionStateSchema(
  schema: SessionStateSchema, value: unknown, recoveryList = false,
): boolean {
  if (schema.$ref) {
    const definition = definitions[schema.$ref.slice("#/$defs/".length)];
    return definition !== undefined && matchesSessionStateSchema(definition, value);
  }
  if (Object.hasOwn(schema, "const") && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.oneOf && schema.oneOf.filter((variant) => matchesSessionStateSchema(variant, value)).length !== 1)
    return false;
  if (schema.anyOf && !schema.anyOf.some((variant) => matchesSessionStateSchema(variant, value))) return false;
  if (schema.allOf && !schema.allOf.every((rule) => matchesSessionStateSchema(rule, value))) return false;
  if (schema.not && matchesSessionStateSchema(schema.not, value)) return false;
  if (schema.if) {
    const consequence = matchesSessionStateSchema(schema.if, value) ? schema.then : schema.else;
    if (consequence && !matchesSessionStateSchema(consequence, value)) return false;
  }

  const array = Array.isArray(value);
  const object = value !== null && typeof value === "object" && !array;
  const type = array ? "array" : value === null ? "null" : typeof value;
  if (schema.type === "integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) return false;
  } else if (typeof schema.type === "string") {
    if (schema.type !== type) return false;
  } else if (schema.type && !schema.type.includes(type)) return false;

  if (
    typeof value === "number" &&
    (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))
  )
    return false;
  if (schema.minLength !== undefined && typeof value === "string" && [...value].length < schema.minLength)
    return false;
  if (array) {
    const { items, contains, minItems, maxItems, uniqueItems } = schema;
    if (minItems !== undefined && value.length < minItems) return false;
    // A disabled control must carry choices on the wire, even if this client knows none.
    const known = recoveryList ? value.filter((entry) => !isUnknownSessionRecovery(entry)) : value;
    if (maxItems !== undefined && known.length > maxItems) return false;
    if (uniqueItems && new Set(known).size !== known.length) return false;
    if (items && !known.every((item) => matchesSessionStateSchema(items, item))) return false;
    if (contains && !known.some((item) => matchesSessionStateSchema(contains, item))) return false;
  }
  if (object) {
    if (schema.required?.some((key) => !Object.hasOwn(value, key))) return false;
    for (const [key, entry] of Object.entries(value)) {
      const property =
        schema.properties && Object.hasOwn(schema.properties, key)
          ? schema.properties[key]
          : undefined;
      if (property ? !matchesSessionStateSchema(property, entry, key === "recoveries") : schema.additionalProperties === false)
        return false;
    }
  }
  return true;
}

/** An advertised state is usable only when its shape and all contract invariants agree. */
export function parseSessionState(value: unknown): SessionState | null {
  if (!matchesSessionStateSchema(schema, value)) return null;
  const state = value as SessionState;
  const targets: Partial<Record<SessionRecoveryAction, keyof SessionStateControls>> =
    REMOTE_SESSION_STATE_CONTRACT.recoveryActionControls;
  let filteredControls: SessionStateControls | undefined;
  for (const key of Object.keys(state.controls) as (keyof SessionStateControls)[]) {
    const control = state.controls[key];
    if (control.state !== "disabled") continue;
    const recoveries = control.recoveries.filter((entry) => !isUnknownSessionRecovery(entry));
    if (recoveries.length !== control.recoveries.length) {
      filteredControls ??= { ...state.controls };
      filteredControls[key] = { ...control, recoveries };
    }
    const seen = new Set<string>();
    for (const recovery of recoveries) {
      const key =
        recovery.kind === "action"
          ? "action:" + recovery.action
          : recovery.kind === "automatic"
            ? "automatic:" + recovery.signal
            : recovery.kind;
      if (seen.has(key)) return null;
      seen.add(key);
      if (recovery.kind !== "action") continue;
      const target = targets[recovery.action];
      if (target && state.controls[target].state !== "enabled") return null;
    }
  }
  return filteredControls ? { ...state, controls: filteredControls } : state;
}
`;
