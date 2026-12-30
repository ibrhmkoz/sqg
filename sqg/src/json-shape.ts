/**
 * What a set of sample JSON values has in common. SQL calls such a column just "JSON", so the
 * samples are the only place to learn its fields.
 */
export class JsonShape {
  /** Kinds of non-null values seen here. More than one means the samples disagree. */
  readonly kinds = new Set<JsonKind>();
  /** Fields of the objects seen here, in the order they first appeared. */
  readonly fields = new Map<string, JsonShape>();
  /** Merged shape of all list items seen here. */
  item?: JsonShape;
  private seen = 0;
  private nulls = 0;
  private objects = 0;

  /** Adds one sample. SQL NULL counts as JSON null. */
  addText(text: string | null): void {
    this.add(text === null ? null : JSON.parse(text, keepNumberText));
  }

  /** True when a sample had the field missing or null. */
  isOptional(field: string): boolean {
    const shape = this.fields.get(field);
    return shape === undefined || shape.hasNull || shape.seen < this.objects;
  }

  get hasNull(): boolean {
    return this.nulls > 0;
  }

  /** One shape for the values of all fields. For objects whose keys are data, not names. */
  mergedFields(): JsonShape {
    const merged = new JsonShape();
    for (const field of this.fields.values()) merged.merge(field);
    return merged;
  }

  private add(value: unknown): void {
    this.seen++;
    if (value === null) {
      this.nulls++;
    } else if (value instanceof JsonNumber) {
      this.kinds.add(value.kind);
    } else if (Array.isArray(value)) {
      this.kinds.add("list");
      this.item ??= new JsonShape();
      for (const item of value) this.item.add(item);
    } else if (typeof value === "object") {
      this.kinds.add("object");
      this.objects++;
      for (const [name, field] of Object.entries(value)) this.field(name).add(field);
    } else {
      this.kinds.add(typeof value === "string" ? "text" : "boolean");
    }
  }

  private merge(other: JsonShape): void {
    this.seen += other.seen;
    this.nulls += other.nulls;
    this.objects += other.objects;
    for (const kind of other.kinds) this.kinds.add(kind);
    for (const [name, field] of other.fields) this.field(name).merge(field);
    if (other.item) {
      this.item ??= new JsonShape();
      this.item.merge(other.item);
    }
  }

  private field(name: string): JsonShape {
    let field = this.fields.get(name);
    if (!field) {
      field = new JsonShape();
      this.fields.set(name, field);
    }
    return field;
  }
}

/** An `integer` fits in 64 bits. A `huge integer` does not. */
export type JsonKind =
  | "text"
  | "boolean"
  | "integer"
  | "huge integer"
  | "decimal"
  | "list"
  | "object";

class JsonNumber {
  constructor(private text: string) {}

  get kind(): JsonKind {
    if (!/^-?\d+$/.test(this.text)) return "decimal";
    const value = BigInt(this.text);
    return BigInt.asIntN(64, value) === value ? "integer" : "huge integer";
  }
}

// JSON.parse turns 3.0 into 3 and rounds large integers. Only the source text tells them apart.
// Node 20 does not pass the source. There 3.0 looks like an integer.
function keepNumberText(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== "number") return value;
  return new JsonNumber(
    context?.source ?? (Number.isInteger(value) ? BigInt(value).toString() : String(value)),
  );
}
