const referenceName = (field) => field.$ref?.split("/").at(-1);
const quote = (value) => JSON.stringify(value).replaceAll("$", "\\$");
const dartName = (value) => value.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
const dartList = (values) => `const [${values.map(quote).join(", ")}]`;
const fieldAccess = (key) => `fields[${quote(key)}]`;
const primitiveType = { string: "String", integer: "int", boolean: "bool" };

function nullableVariant(schema) {
  const variants = schema.oneOf;
  if (variants?.length === 2 && variants.some((variant) => variant.const === null))
    return variants.find((variant) => variant.const !== null);
}

function dartType(schema) {
  const nullable = nullableVariant(schema);
  if (nullable) return `${dartType(nullable)}?`;
  if (schema.$ref) return referenceName(schema);
  if (schema.type === "array") return `List<${dartType(schema.items)}>`;
  if (Array.isArray(schema.type) && schema.type.length === 2 && schema.type.includes("null"))
    return `${dartType({ type: schema.type.find((type) => type !== "null") })}?`;
  if (Object.hasOwn(schema, "const")) return typeof schema.const === "number" ? "int" : "String";
  const type = primitiveType[schema.type];
  if (!type) throw new Error(`Unsupported session state Dart type: ${schema.type}`);
  return type;
}

function dartRead(field, value) {
  const nullable = nullableVariant(field);
  if (nullable) return `${value} == null ? null : ${dartRead(nullable, value)}`;
  if (field.$ref) return `${referenceName(field)}.fromJson(${value})`;
  if (field.type === "array") {
    const item = dartRead(field.items, "item");
    const filter =
      referenceName(field.items) === "SessionControlRecovery"
        ? ".where((item) => !_isUnknownSessionRecovery(item))"
        : "";
    return `${dartType(field)}.unmodifiable(\n        (${value} as List<Object?>)${filter}.map((item) => ${item}),\n      )`;
  }
  if (field.enum) {
    const allowed = dartList(field.enum.filter((option) => option !== null));
    const read = `_sessionStateString(${value}, ${allowed})`;
    return field.enum.includes(null) ? `${value} == null ? null : ${read}` : read;
  }
  return `${value} as ${dartType(field)}`;
}

function enumSource(name, schema) {
  return `enum ${name} {
${schema.enum.map((value) => `  ${dartName(value)}(${quote(value)})`).join(",\n")};

  const ${name}(this.value);

  final String value;

  static ${name} fromJson(Object? value) {
    for (final option in values) {
      if (option.value == value) return option;
    }
    throw FormatException("Invalid ${name}", value);
  }
}
`;
}

function fieldCheck(name, key, field) {
  const value = fieldAccess(key);
  const conditions = [];
  if (Object.hasOwn(field, "const"))
    conditions.push(`${value} is! ${dartType(field)}`, `${value} != ${quote(field.const)}`);
  if (field.minimum !== undefined) conditions.push(`(${value} as int) < ${field.minimum}`);
  if (field.maximum !== undefined) conditions.push(`(${value} as int) > ${field.maximum}`);
  if (!conditions.length) return "";
  return `    if (${conditions.join(" || ")}) {\n      throw const FormatException("Invalid ${name}.${key}");\n    }\n`;
}

function objectSource(name, schema, union) {
  if (schema.type !== "object" || schema.additionalProperties !== false)
    throw new Error(`${name} must be a closed object.`);
  const entries = Object.entries(schema.properties);
  const optional = (key) => !schema.required.includes(key);
  const fields = entries.filter(([, field]) => !Object.hasOwn(field, "const"));
  const constructor = !fields.length
    ? `  const ${name}();`
    : `  const ${name}({\n${fields.map(([key]) => `    ${optional(key) ? "" : "required "}this.${key},`).join("\n")}\n  });`;
  const declarations = entries.map(([key, field]) => {
    const override = union?.tag === key ? "  @override\n" : "";
    const constant = Object.hasOwn(field, "const") ? ` = ${quote(field.const)}` : "";
    const type = dartType(field);
    const marker = optional(key) && !type.endsWith("?") ? "?" : "";
    return `${override}  final ${type}${marker} ${key}${constant};`;
  });
  const checks = entries.map(([key, field]) => fieldCheck(name, key, field)).join("");
  const argumentsList = fields.map(([key, field]) => {
    const value = fieldAccess(key);
    const guard =
      optional(key) && !dartType(field).endsWith("?") ? `${value} == null ? null : ` : "";
    return `      ${key}: ${guard}${dartRead(field, value)},`;
  });
  const requiredFields =
    entries.length === schema.required.length
      ? dartList(entries.map(([key]) => key))
      : `${dartList(entries.map(([key]) => key))}, ${dartList(schema.required)}`;
  const validate = name === "SessionState" ? "    _checkSessionStateContract(fields);\n" : "";
  const result = fields.length ? `${name}(\n${argumentsList.join("\n")}\n    )` : `const ${name}()`;
  return `final class ${name}${union ? ` extends ${union.name}` : ""} {
${constructor}

${declarations.join("\n")}

  factory ${name}.fromJson(Object? json) {
    final fields = _sessionStateFields(json, ${requiredFields});
${validate}${checks}    return ${result};
  }
${name === "SessionState" ? optionalStateParser : ""}}
`;
}

function unionSource(name, schema) {
  const variants = schema.oneOf;
  const tags = (field) => field?.enum ?? (typeof field?.const === "string" ? [field.const] : []);
  const tag = Object.keys(variants[0].properties).find((key) => {
    const choices = variants.map((variant) => tags(variant.properties[key]));
    return (
      choices.every((values) => values.length > 0) &&
      new Set(choices.flat()).size === choices.flat().length
    );
  });
  if (!tag || variants.some((variant) => !variant.title))
    throw new Error(`${name} must have disjoint, named variants with a string discriminator.`);

  const choices = variants.map(
    (variant) =>
      `${tags(variant.properties[tag])
        .map((value) => `      case ${quote(value)}:`)
        .join("\n")}\n        return ${variant.title}.fromJson(json);`,
  );
  return `sealed class ${name} {
  const ${name}();

  String get ${tag};

  factory ${name}.fromJson(Object? json) {
    if (json is Map<String, Object?>) {
      switch (json[${quote(tag)}]) {
${choices.join("\n")}
      }
    }
    throw FormatException("Invalid ${name}", json);
  }
}

${variants.map((variant) => objectSource(variant.title, variant, { name, tag })).join("\n")}`;
}

const optionalStateParser = `
  /// Returns null for absent, unsupported or invalid state.
  /// The access capability distinguishes legacy hosts from invalid v1 responses.
  static SessionState? tryParse(Object? json) {
    try {
      return SessionState.fromJson(json);
    } on FormatException {
      return null;
    } on TypeError {
      return null;
    }
  }
`;

const helpers = (recoveryKinds) => `Map<String, Object?> _sessionStateFields(
  Object? value, List<String> allowed, [List<String>? requiredFields]
) {
  if (value is! Map<String, Object?> ||
      !value.keys.every(allowed.contains) ||
      !(requiredFields ?? allowed).every(value.containsKey)) {
    throw const FormatException("Invalid session state object fields");
  }
  return value;
}

String _sessionStateString(Object? value, List<String> allowed) {
  if (value is String && allowed.contains(value)) return value;
  throw FormatException("Invalid session state enum value", value);
}

bool _isUnknownSessionRecovery(Object? value) {
  if (value is! Map<String, Object?>) return false;
  final kind = value["kind"];
  if (kind is! String || kind.isEmpty) return false;
  if (!${dartList(recoveryKinds)}.contains(kind)) return true;
  if (value.length != 2) return false;
  return switch ((kind, value["action"], value["signal"])) {
    ("action", String name, _) when name.isNotEmpty =>
        !SessionRecoveryAction.values.any((entry) => entry.value == name),
    ("automatic", _, String name) when name.isNotEmpty =>
        !SessionRecoverySignal.values.any((entry) => entry.value == name),
    _ => false,
  };
}

void _checkSessionStateContract(Map<String, Object?> fields) {
  final contract = AgentKibRemoteContract.remoteSessionStateContract;
  final schema = contract["schema"] as Map<String, Object?>;
  final definitions = schema[r"$defs"] as Map<String, Object?>;
  if (!_matchesSessionStateSchema(schema, fields, definitions)) {
    throw const FormatException("Invalid session state combination");
  }
  final controls = fields["controls"] as Map<String, Object?>;
  final targets = contract["recoveryActionControls"] as Map<String, Object?>;
  for (final control in controls.values.cast<Map<String, Object?>>()) {
    if (control["state"] != "disabled") continue;
    final seen = <(Object?, Object?)>{};
    final recoveries = (control["recoveries"] as List<Object?>).where((entry) => !_isUnknownSessionRecovery(entry)).cast<Map<String, Object?>>();
    for (final recovery in recoveries) {
      final kind = recovery["kind"];
      final key = (kind, kind == "action" ? recovery["action"] : recovery["signal"]);
      if (!seen.add(key)) {
        throw const FormatException("Session state recovery appears more than once");
      }
      if (kind != "action") continue;
      final target = targets[recovery["action"]];
      if (target is String &&
          (controls[target] as Map<String, Object?>)["state"] != "enabled") {
        throw const FormatException("Session state recovery refers to a disabled control");
      }
    }
  }
}

bool _matchesSessionStateSchema(
  Map<String, Object?> schema,
  Object? value,
  Map<String, Object?> definitions, {
  bool recoveryList = false,
}) {
  bool matches(Object? rule, Object? entry, {bool recoveryList = false}) => rule is Map<String, Object?> &&
      _matchesSessionStateSchema(rule, entry, definitions, recoveryList: recoveryList);
  final reference = schema[r"$ref"];
  if (reference is String) {
    return matches(definitions[reference.split("/").last], value);
  }
  if (schema.containsKey("const") && schema["const"] != value) return false;
  final values = schema["enum"];
  if (values is List<Object?> && !values.contains(value)) return false;
  final oneOf = schema["oneOf"];
  final anyOf = schema["anyOf"];
  final allOf = schema["allOf"];
  if (oneOf is List<Object?> && oneOf.where((rule) => matches(rule, value)).length != 1) return false;
  if (anyOf is List<Object?> && !anyOf.any((rule) => matches(rule, value))) return false;
  if (allOf is List<Object?> && !allOf.every((rule) => matches(rule, value))) return false;
  if (matches(schema["not"], value)) return false;
  if (schema.containsKey("if")) {
    final consequence = matches(schema["if"], value) ? schema["then"] : schema["else"];
    if (consequence != null && !matches(consequence, value)) return false;
  }

  final type = switch (value) {
    null => "null",
    String _ => "string",
    int _ => "integer",
    bool _ => "boolean",
    List<Object?> _ => "array",
    Map<String, Object?> _ => "object",
    _ => "",
  };
  final typeRule = schema["type"];
  if (typeRule is String && type != typeRule) return false;
  if (typeRule is List<Object?> && !typeRule.contains(type)) return false;
  final minimum = schema["minimum"];
  final maximum = schema["maximum"];
  if (value is int && ((minimum is int && value < minimum) ||
      (maximum is int && value > maximum))) {
    return false;
  }
  final minLength = schema["minLength"];
  if (value is String && minLength is int && value.runes.length < minLength) return false;
  if (value is List<Object?>) {
    final minItems = schema["minItems"];
    final maxItems = schema["maxItems"];
    if (minItems is int && value.length < minItems) return false;
    // The wire list must be nonempty even when every choice is unknown to this client.
    final known = recoveryList ? value.where((entry) => !_isUnknownSessionRecovery(entry)).toList() : value;
    if (maxItems is int && known.length > maxItems) return false;
    if (schema["uniqueItems"] == true && known.toSet().length != known.length) return false;
    final items = schema["items"];
    if (items != null && !known.every((entry) => matches(items, entry))) return false;
    final contains = schema["contains"];
    if (contains != null && !known.any((entry) => matches(contains, entry))) return false;
  }
  if (value is Map<String, Object?>) {
    final requiredFields = schema["required"];
    if (requiredFields is List<Object?> && !requiredFields.every(value.containsKey)) return false;
    final properties = schema["properties"];
    for (final entry in value.entries) {
      final property = properties is Map<String, Object?> ? properties[entry.key] : null;
      if (property != null ? !matches(property, entry.value, recoveryList: entry.key == "recoveries") :
          schema["additionalProperties"] == false) {
        return false;
      }
    }
  }
  return true;
}
`;

/** Generate only the closed session-state schema. Other contract models stay on their existing path. */
export function sessionStateDart(schema) {
  return (
    Object.entries({ ...schema.$defs, SessionState: schema })
      .map(([name, definition]) => {
        if (definition.oneOf) return unionSource(name, definition);
        if (definition.enum) return enumSource(name, definition);
        return objectSource(name, definition);
      })
      .join("\n") +
    `\n${helpers(schema.$defs.SessionControlRecovery.oneOf.map((variant) => variant.properties.kind.const))}`
  );
}
