export const sendScopeTypeScript = `
/** Parse a complete wire scope without changing any identifier. */
export function parseSendScope(value: unknown): SendScope | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const properties = REMOTE_SEND_SCOPE_CONTRACT.schema.properties;
  if (Reflect.ownKeys(value).length !== Object.keys(properties).length) return undefined;

  const scope = value as Record<keyof SendScope, unknown>;
  const valid = (key: keyof SendScope, identifier: unknown): identifier is string => {
    const { minLength, maxLength } = properties[key];
    if (!Object.hasOwn(scope, key) || typeof identifier !== "string" ||
        identifier.length > maxLength * 2) return false;
    const length = [...identifier].length;
    return length >= minLength && length <= maxLength;
  };
  const { workspaceId, runtimeBootId, bindingId } = scope;
  if (!valid("workspaceId", workspaceId) || !valid("runtimeBootId", runtimeBootId) ||
      !valid("bindingId", bindingId)) return undefined;
  return { workspaceId, runtimeBootId, bindingId };
}
`;

export function sendScopeDart(schema) {
  const fields = Object.entries(schema.properties);
  const argumentsList = fields.map(([name]) => `    required this.${name},`).join("\n");
  const members = fields.map(([name]) => `  final String ${name};`).join("\n");
  const validations = fields
    .map(
      ([name, { minLength, maxLength }]) =>
        `    final ${name} = value['${name}'];\n    if (${name} is! String || !fits(${name}, ${minLength}, ${maxLength})) return null;`,
    )
    .join("\n");
  const result = fields.map(([name]) => `      ${name}: ${name},`).join("\n");
  const json = fields.map(([name]) => `    '${name}': ${name},`).join("\n");
  return `final class SendScope {
  const SendScope({
${argumentsList}
  });

${members}

  static SendScope? tryParse(Object? value) {
    if (value is! Map || value.length != ${fields.length}) return null;
    bool fits(String identifier, int minLength, int maxLength) {
      if (identifier.length > maxLength * 2) return false;
      final length = identifier.runes.length;
      return length >= minLength && length <= maxLength;
    }

${validations}
    return SendScope(
${result}
    );
  }

  Map<String, String> toJson() => {
${json}
  };
}
`;
}
