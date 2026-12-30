import type { JsonKind, JsonShape } from "../json-shape.js";
import {
  type ColumnInfo,
  type ColumnType,
  type IsColumnType,
  type JsonType,
  ListType,
} from "../sql-query.js";
import { UnsupportedGoType } from "./unsupported-go-type.js";

/** A JSON column whose content has a known type. */
export class JsonDocument implements IsColumnType {
  constructor(public content: ColumnType) {}
  toString(): string {
    return "JSON";
  }
}

/** A JSON object with named fields. Unlike a DuckDB struct, a field may be missing. */
export class JsonObject implements IsColumnType {
  constructor(public fields: ColumnInfo[]) {}
  toString(): string {
    return "JSON";
  }
}

/** A JSON object whose keys are data. */
export class JsonMap implements IsColumnType {
  constructor(public valueType: ColumnType) {}
  toString(): string {
    return "JSON";
  }
}

/** A single JSON value, named after the SQL type it holds. */
export class JsonScalar implements IsColumnType {
  constructor(public sqlType: JsonScalarType) {}
  toString(): string {
    return this.sqlType;
  }
}

const JSON_SCALARS = ["VARCHAR", "BIGINT", "DOUBLE", "BOOLEAN", "JSON"] as const;
export type JsonScalarType = (typeof JSON_SCALARS)[number];

const TYPE_OF_KIND: Partial<Record<JsonKind, JsonScalarType>> = {
  text: "VARCHAR",
  integer: "BIGINT",
  decimal: "DOUBLE",
  boolean: "BOOLEAN",
};

/**
 * Turns the samples of a JSON column into a type.
 *
 * @param statedType - type the query states for a path under `result:`. It wins over the samples.
 * @param optional - receives the paths that were null or missing in a sample
 */
export function jsonDocument(
  type: JsonType,
  path: string,
  statedType: (path: string) => string | undefined,
  optional: Set<string>,
): JsonDocument {
  if (!type.shape) {
    throw new UnsupportedGoType(
      "JSON inside a list, struct or map is not supported",
      "Cast it to text in the SQL, for example payloads::VARCHAR[]",
    );
  }
  return new JsonDocument(contentType(type.shape, path));

  function contentType(shape: JsonShape, at: string): ColumnType {
    if (shape.hasNull) optional.add(at);
    const stated = statedType(at)?.toUpperCase();
    if (stated === "MAP") {
      return new JsonMap(contentType(shape.mergedFields(), `${at}[]`));
    }
    if (stated) {
      const scalar = JSON_SCALARS.find((name) => name === stated);
      if (!scalar) {
        throw new UnsupportedGoType(
          `'result:' gives the JSON value '${at}' the type ${stated}`,
          `Use one of ${JSON_SCALARS.join(", ")}, MAP`,
        );
      }
      return new JsonScalar(scalar);
    }

    const kinds = new Set(shape.kinds);
    if (kinds.has("decimal")) kinds.delete("integer");
    if (kinds.size > 1) {
      throw new UnsupportedGoType(
        `the JSON value '${at}' is ${[...kinds].join(" in some sample rows and ")} in others`,
        `State its type under 'result:'. JSON keeps the raw text: '${at}: JSON'`,
      );
    }
    const [kind] = kinds;
    if (kind === undefined) {
      throw new UnsupportedGoType(
        `no sample row has a value for the JSON value '${at}'`,
        `Add sample rows, or state its type under 'result:', for example '${at}: VARCHAR null'`,
      );
    }
    if (kind === "list") {
      return new ListType(contentType(shape.item!, `${at}[]`));
    }
    if (kind === "object") {
      if (shape.fields.size === 0) {
        throw new UnsupportedGoType(
          `the JSON value '${at}' is an empty object in every sample row`,
          `Add sample rows, or keep the raw text: '${at}: JSON' under 'result:'`,
        );
      }
      return new JsonObject(
        [...shape.fields].map(([name, field]) => {
          const fieldPath = `${at}.${name}`;
          if (shape.isOptional(name)) optional.add(fieldPath);
          return { name, type: contentType(field, fieldPath), nullable: false };
        }),
      );
    }
    const scalar = TYPE_OF_KIND[kind];
    if (!scalar) {
      throw new UnsupportedGoType(
        `the JSON value '${at}' does not fit in 64 bits`,
        `Keep the raw text: '${at}: JSON' under 'result:'`,
      );
    }
    return new JsonScalar(scalar);
  }
}
