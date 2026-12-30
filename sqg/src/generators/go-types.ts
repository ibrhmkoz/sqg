import { camelCase, pascalCase } from "es-toolkit/string";
import {
  type ColumnType,
  EnumType,
  JsonType,
  ListType,
  MapType,
  StructType,
} from "../sql-query.js";
import { JsonDocument, JsonMap, JsonObject, JsonScalar, type JsonScalarType } from "./go-json.js";
import { UnsupportedGoType } from "./unsupported-go-type.js";

/** How one SQL type appears in Go. */
interface GoType {
  /** Go type of a value that is not NULL. */
  name: string;
  /** Go expression of type `func(any) (name, error)`. */
  decoder: string;
  /** True when nil already means NULL, so the type needs no sql.Null around it. */
  hasNil: boolean;
}

function value(name: string, hasNil = false): GoType {
  return { name, decoder: `sqgValue[${name}]`, hasNil };
}

// The names on the right are the exact types duckdb-go hands to Scan.
const SCALARS: Record<string, GoType> = {
  BOOLEAN: value("bool"),
  TINYINT: value("int8"),
  SMALLINT: value("int16"),
  INTEGER: value("int32"),
  BIGINT: value("int64"),
  UTINYINT: value("uint8"),
  USMALLINT: value("uint16"),
  UINTEGER: value("uint32"),
  UBIGINT: value("uint64"),
  // sum(BIGINT) is a HUGEINT. Real totals fit in 64 bits, and one that does not is an error.
  HUGEINT: { name: "int64", decoder: "sqgHugeInt", hasNil: false },
  UHUGEINT: value("*big.Int", true),
  BIGNUM: value("*big.Int", true),
  FLOAT: value("float32"),
  DOUBLE: value("float64"),
  VARCHAR: value("string"),
  BIT: value("string"),
  DATE: value("time.Time"),
  TIME: value("time.Time"),
  "TIME WITH TIME ZONE": value("time.Time"),
  TIMESTAMP: value("time.Time"),
  TIMESTAMP_S: value("time.Time"),
  TIMESTAMP_MS: value("time.Time"),
  TIMESTAMP_NS: value("time.Time"),
  "TIMESTAMP WITH TIME ZONE": value("time.Time"),
  INTERVAL: value("duckdb.Interval"),
  BLOB: { name: "[]byte", decoder: "sqgBytes", hasNil: true },
  UUID: { name: "duckdb.UUID", decoder: "sqgUUID", hasNil: false },
  // Types guessed from an `@set` value when DuckDB leaves a parameter untyped.
  TEXT: value("string"),
  REAL: value("float64"),
};

const BIG_INT = value("*big.Int", true);

const JSON_SCALARS: Record<JsonScalarType, GoType> = {
  VARCHAR: value("string"),
  BOOLEAN: value("bool"),
  BIGINT: { name: "int64", decoder: "sqgJSONInt", hasNil: false },
  DOUBLE: { name: "float64", decoder: "sqgJSONFloat", hasNil: false },
  JSON: { name: "json.RawMessage", decoder: "sqgJSONRaw", hasNil: true },
};

const FIXED_ARRAY = /^(.+)\[\d+\]$/;

/** What is known about the values inside a row. Paths look like `address.city` and `tags[]`. */
export interface PathRules {
  isNullable(path: string): boolean;
  /** Type the query states under `result:`. */
  statedType(path: string): string | undefined;
}

/**
 * @param structName - Go name for the struct found inside this type, if there is one
 */
function goType(type: ColumnType, structName: string, path: string, rules: PathRules): GoType {
  if (type instanceof JsonType) {
    // The driver decodes JSON to map[string]any. Numbers above 2^53 lose digits there.
    throw new UnsupportedGoType(
      "JSON inside a list, struct or map is not supported",
      "Cast it to text in the SQL, for example payloads::VARCHAR[]",
    );
  }
  if (type instanceof JsonScalar) {
    return JSON_SCALARS[type.sqlType];
  }
  if (type instanceof EnumType) {
    return SCALARS.VARCHAR;
  }
  if (type instanceof StructType || type instanceof JsonObject) {
    return { name: structName, decoder: `decode${structName}`, hasNil: false };
  }
  if (type instanceof ListType) {
    return listOf(goColumnType(type.baseType, structName, `${path}[]`, rules));
  }
  if (type instanceof JsonMap) {
    const element = goColumnType(type.valueType, structName, `${path}[]`, rules);
    return {
      name: `map[string]${element.name}`,
      decoder: `sqgJSONMap(${element.decoder})`,
      hasNil: true,
    };
  }
  if (type instanceof MapType) {
    const key = goType(type.keyType.type, "", path, rules);
    if (key.hasNil || type.keyType.type instanceof StructType) {
      throw new UnsupportedGoType(
        `duckdb-go cannot read a MAP with ${type.keyType.type} keys`,
        "Use map_entries() or a scalar key",
      );
    }
    const element = goColumnType(type.valueType.type, structName, `${path}[]`, rules);
    return {
      name: `map[${key.name}]${element.name}`,
      decoder: `sqgMap(${key.decoder}, ${element.decoder})`,
      hasNil: true,
    };
  }

  const text = type.toString();
  const upper = text.toUpperCase();
  if (upper === "HUGEINT" && rules.statedType(path)?.toUpperCase() === "HUGEINT") {
    return BIG_INT;
  }
  const scalar = SCALARS[upper];
  if (scalar) {
    return scalar;
  }
  if (upper.startsWith("DECIMAL(")) {
    return value("duckdb.Decimal");
  }
  if (upper.startsWith("ENUM(")) {
    return SCALARS.VARCHAR;
  }
  if (upper.startsWith("UNION(")) {
    return value("duckdb.Union");
  }
  if (upper === "VARIANT") {
    throw new UnsupportedGoType(
      "duckdb-go cannot read VARIANT",
      "Cast it to JSON in the SQL: payload::JSON AS payload",
    );
  }
  const array = FIXED_ARRAY.exec(text);
  if (array) {
    return listOf(goColumnType(array[1], structName, `${path}[]`, rules));
  }
  throw new UnsupportedGoType(
    `type ${text} has no Go equivalent`,
    "Cast it to a supported type in the SQL, for example ::VARCHAR",
  );
}

function listOf(element: { name: string; decoder: string }): GoType {
  return { name: `[]${element.name}`, decoder: `sqgList(${element.decoder})`, hasNil: true };
}

/** Go type and decoder of the value at a path, with NULL taken into account. */
export function goColumnType(
  type: ColumnType,
  structName: string,
  path: string,
  rules: PathRules,
): { name: string; decoder: string } {
  if (type instanceof JsonDocument) {
    // A NULL column and a JSON null mean the same, so NULL is handled inside the document.
    const { name, decoder } = goColumnType(type.content, structName, path, rules);
    return { name, decoder: `sqgJSON(${decoder})` };
  }
  const go = goType(type, structName, path, rules);
  if (!rules.isNullable(path)) {
    return { name: go.name, decoder: go.decoder };
  }
  return go.hasNil
    ? { name: go.name, decoder: `sqgNil(${go.decoder})` }
    : { name: `sql.Null[${go.name}]`, decoder: `sqgNull(${go.decoder})` };
}

export const NO_RULES: PathRules = { isNullable: () => false, statedType: () => undefined };

/** Go type of a query parameter. List elements are plain values: a caller passes []string. */
export function goParameterType(type: ColumnType, nullable: boolean): string {
  if (type instanceof ListType) {
    return `[]${goParameterType(type.baseType, false)}`;
  }
  if (type instanceof StructType || type instanceof MapType) {
    throw new UnsupportedGoType(
      `parameters of type ${type} are not supported`,
      "Pass the fields as separate parameters",
    );
  }
  // JSON parameters bind as text. A UUID binds as text too: the driver rejects its own UUID type.
  if (type instanceof JsonType || type.toString().toUpperCase() === "UUID") {
    return nullable ? "sql.Null[string]" : "string";
  }
  if (type.toString().toUpperCase() === "HUGEINT") {
    return "*big.Int";
  }
  const go = goType(type, "", "", NO_RULES);
  return nullable && !go.hasNil ? `sql.Null[${go.name}]` : go.name;
}

/** The struct inside a column type and its path, looking through lists and maps. */
export function structInside(
  type: ColumnType,
  path: string,
): { struct: StructType | JsonObject; path: string } | undefined {
  if (type instanceof JsonDocument) return structInside(type.content, path);
  if (type instanceof StructType || type instanceof JsonObject) return { struct: type, path };
  if (type instanceof JsonMap) return structInside(type.valueType, `${path}[]`);
  if (type instanceof ListType) return structInside(type.baseType, `${path}[]`);
  if (type instanceof MapType) return structInside(type.valueType.type, `${path}[]`);
  return undefined;
}

const INITIALISMS = new Set(["API", "HTTP", "ID", "JSON", "SQL", "URL", "UUID"]);

/** Exported Go name of a SQL identifier: `user_id` becomes `UserID`. Empty when nothing is left. */
export function goExportedName(identifier: string): string {
  const name = pascalCase(identifier)
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/[A-Z][a-z]+/g, (word) =>
      INITIALISMS.has(word.toUpperCase()) ? word.toUpperCase() : word,
    );
  // A Go name needs an upper case letter first to be exported.
  return /^\p{Lu}/u.test(name) ? name : name && `X${name}`;
}

const RESERVED = new Set(
  (
    "break case chan const continue default defer else fallthrough for func go goto if import " +
    "interface map package range return select struct switch type var " +
    "any bool byte error false float32 float64 int int16 int32 int64 int8 nil string true " +
    "uint uint16 uint32 uint64 uint8 " +
    "big context ctx duckdb iter json q sql time"
  ).split(" "),
);

/** Go name of a function parameter. */
export function goParameterName(identifier: string): string {
  const [first = "", ...rest] = camelCase(identifier)
    .replace(/[^\p{L}\p{N}]/gu, "")
    .split(/(?=\p{Lu})/u);
  const name = first + goExportedName(rest.join(""));
  return RESERVED.has(name) ? `${name}_` : /^\p{L}/u.test(name) ? name : `x${name}`;
}

/** Go string literal. Prefers a raw string, so the SQL stays readable. */
export function goString(text: string): string {
  return /[`\r\0\uFEFF]/.test(text) ? JSON.stringify(text) : `\`${text}\``;
}
