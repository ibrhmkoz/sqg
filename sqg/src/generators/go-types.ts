import { camelCase, pascalCase } from "es-toolkit/string";
import {
  type ColumnInfo,
  type ColumnType,
  EnumType,
  JsonType,
  ListType,
  MapType,
  StructType,
} from "../sql-query.js";

/** Raised without column context. The generator adds the query and the column. */
export class UnsupportedGoType extends Error {
  constructor(
    message: string,
    public suggestion: string,
  ) {
    super(message);
  }
}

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
  HUGEINT: value("*big.Int", true),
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

const JSON_OF = /^JSON<(.+)>$/;
const FIXED_ARRAY = /^(.+)\[\d+\]$/;

/**
 * @param structName - Go name for the struct found inside this type, if there is one
 */
export function goType(type: ColumnType, structName: string): GoType {
  if (type instanceof JsonType) {
    // The driver decodes JSON to map[string]any. Numbers above 2^53 lose digits there.
    throw new UnsupportedGoType(
      "duckdb-go decodes JSON columns to 'any' and rounds large numbers",
      "Cast it to text in the SQL (payload::VARCHAR AS payload). " +
        "To decode it, annotate the column with 'JSON<YourGoType>' under 'result:'",
    );
  }
  if (type instanceof EnumType) {
    return SCALARS.VARCHAR;
  }
  if (type instanceof StructType) {
    return { name: structName, decoder: `decode${structName}`, hasNil: false };
  }
  if (type instanceof ListType) {
    return listOf(goColumnType({ type: type.baseType, nullable: true }, structName));
  }
  if (type instanceof MapType) {
    const key = goType(type.keyType.type, `${structName}Key`);
    if (!isScalarKey(type.keyType.type)) {
      throw new UnsupportedGoType(
        `duckdb-go cannot read a MAP with ${type.keyType.type} keys`,
        "Use map_entries() or a scalar key",
      );
    }
    const element = goColumnType({ type: type.valueType.type, nullable: true }, structName);
    return {
      name: `map[${key.name}]${element.name}`,
      decoder: `sqgMap(${key.decoder}, ${element.decoder})`,
      hasNil: true,
    };
  }

  const text = type.toString();
  const json = JSON_OF.exec(text);
  if (json) {
    return { name: json[1], decoder: `sqgJSON[${json[1]}]`, hasNil: false };
  }
  const upper = text.toUpperCase();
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
  const array = FIXED_ARRAY.exec(text);
  if (array) {
    return listOf(goColumnType({ type: array[1], nullable: true }, structName));
  }
  throw new UnsupportedGoType(
    `type ${text} has no Go equivalent`,
    "Cast it to a supported type in the SQL, for example ::VARCHAR",
  );
}

function listOf(element: { name: string; decoder: string }): GoType {
  return { name: `[]${element.name}`, decoder: `sqgList(${element.decoder})`, hasNil: true };
}

function isScalarKey(type: ColumnType): boolean {
  const go = goType(type, "");
  return !go.hasNil && !(type instanceof StructType);
}

/** Go type and decoder of a column, with NULL taken into account. */
export function goColumnType(
  column: Pick<ColumnInfo, "type" | "nullable">,
  structName: string,
): { name: string; decoder: string } {
  const go = goType(column.type, structName);
  if (!column.nullable) {
    return { name: go.name, decoder: go.decoder };
  }
  return go.hasNil
    ? { name: go.name, decoder: `sqgNil(${go.decoder})` }
    : { name: `sql.Null[${go.name}]`, decoder: `sqgNull(${go.decoder})` };
}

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
  const go = goType(type, "");
  return nullable && !go.hasNil ? `sql.Null[${go.name}]` : go.name;
}

/** The struct inside a column type, looking through lists and maps. */
export function structInside(type: ColumnType): StructType | undefined {
  if (type instanceof StructType) return type;
  if (type instanceof ListType) return structInside(type.baseType);
  if (type instanceof MapType) return structInside(type.valueType.type);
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
    "big context ctx duckdb q sql time"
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
