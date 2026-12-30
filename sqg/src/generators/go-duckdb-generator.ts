import { basename, dirname, extname, resolve } from "node:path";
import { snakeCase } from "es-toolkit/string";
import Handlebars from "handlebars";
import type { DbEngine } from "../constants.js";
import { SqgError } from "../errors.js";
import {
  type ColumnInfo,
  type ColumnType,
  isNullLiteral,
  ListType,
  MapType,
  type SQLQuery,
  StructType,
  type TableInfo,
} from "../sql-query.js";
import {
  detectParameterType,
  type GeneratorConfig,
  type SqlQueryHelper,
  type SqlQueryStatement,
} from "../sqltool.js";
import { TypeMapper } from "../type-mapping.js";
import { BaseGenerator } from "./base-generator.js";
import { renderGoRuntime } from "./go-runtime.js";
import {
  goColumnType,
  goExportedName,
  goParameterName,
  goParameterType,
  goString,
  structInside,
  UnsupportedGoType,
} from "./go-types.js";
import type { AuxiliaryFile } from "./types.js";

interface GoField {
  sqlName: string;
  /** Where the value sits in the row, for example `address.city`. Empty for a parameter. */
  path: string;
  goName: string;
  type: string;
  decoder: string;
}

/** The generator writes its own declarations. Only the type name is needed from a mapper. */
class GoTypeMapper extends TypeMapper {
  override getTypeName(column: ColumnInfo): string {
    const { name, type, nullable } = column;
    return goColumnType(type, goExportedName(name), name, () => nullable).name;
  }
  formatListType(elementType: string): string {
    return `[]${elementType}`;
  }
  protected mapPrimitiveType(type: string, nullable: boolean): string {
    return goColumnType(type, "", "", () => nullable).name;
  }
  protected formatStructTypeName(fieldName: string): string {
    return goExportedName(fieldName);
  }
  protected formatMapTypeName(fieldName: string): string {
    return goExportedName(fieldName);
  }
  protected generateStructDeclaration(): string {
    return "";
  }
  parseValue(_column: ColumnInfo, value: string): string {
    return value;
  }
}

export class GoDuckDBGenerator extends BaseGenerator {
  private packageName = "queries";
  private className = "Queries";

  constructor(template: string) {
    super(template, new GoTypeMapper());
  }

  // `user_test.go` and `user_linux.go` mean something to the Go tool. `.sql.go` is always safe.
  getFilename(sqlFileName: string): string {
    return `${snakeCase(sqlFileName)}.sql.go`;
  }

  getClassName(name: string): string {
    return goExportedName(name);
  }

  getFunctionName(id: string): string {
    return goExportedName(id);
  }

  override isCompatibleWith(engine: DbEngine): boolean {
    return engine === "duckdb";
  }

  override getStatement(query: SQLQuery): SqlQueryStatement {
    return query.queryPositional;
  }

  override auxiliaryFiles(): AuxiliaryFile[] {
    return [{ filename: "sqg_runtime.go", content: renderGoRuntime(this.packageName) }];
  }

  override async beforeGenerate(
    projectDir: string,
    gen: GeneratorConfig,
    queries: SQLQuery[],
    _tables: TableInfo[],
  ): Promise<void> {
    this.packageName = gen.config?.package ?? packageNameOf(projectDir, gen.output);
    const file = queries[0]?.filename ?? "queries.sql";
    this.className = this.getClassName(gen.name ?? basename(file, extname(file)));

    // Rendered before the template runs: the import block at the top depends on every query.
    const rendered = new Map<SQLQuery, string>();
    const typeNames = new Map([[this.className, "the query class"]]);
    for (const query of queries.filter((q) => !q.skipGenerateFunction)) {
      rendered.set(query, this.renderQuery(query, typeNames));
    }
    const imports = renderImports([...rendered.values()].join("\n"));

    Handlebars.registerHelper("goPackage", () => this.packageName);
    Handlebars.registerHelper(
      "goMigration",
      (m: SqlQueryHelper) => `{${goString(m.id)}, ${goString(m.sqlQuery)}}`,
    );
    Handlebars.registerHelper("goImports", () => imports);
    Handlebars.registerHelper("goQuery", (helper: SqlQueryHelper) => rendered.get(helper.query));
  }

  async afterGenerate(_outputPath: string): Promise<void> {}

  private renderQuery(query: SQLQuery, typeNames: Map<string, string>): string {
    const name = this.getFunctionName(query.id);
    const params = this.parameters(query);
    const signature = ["ctx context.Context"];
    const blocks: string[] = [];
    let reference = (p: GoField) => p.goName;

    // Two strings in a row are easy to swap at the call site. Named fields are not.
    if (params.length > 1) {
      const typeName = `${name}Params`;
      claim(typeNames, typeName, query);
      const fields = params.map((p) => ({ ...p, goName: goExportedName(p.sqlName) }));
      rejectDuplicates(query, fields, "parameters");
      blocks.push(renderStruct(typeName, fields));
      signature.push(`params ${typeName}`);
      reference = (p) => `params.${goExportedName(p.sqlName)}`;
    } else if (params.length === 1) {
      signature.push(`${params[0].goName} ${params[0].type}`);
    }

    const { text, isConstant } = renderSql(query.queryPositional, (sqlName) =>
      reference(params.find((p) => p.sqlName === sqlName)!),
    );
    const sqlName = `sql${name}`;
    if (isConstant) {
      blocks.push(`const ${sqlName} = ${text}`);
    }
    const args = query.queryPositional.parameters.map((parameter) => {
      const param = params.find((p) => p.sqlName === parameter.name)!;
      return bindable(param.type, reference(param));
    });
    const call = [isConstant ? sqlName : text, ...args].join(", ");
    const receiver = `func (q *${this.className}) ${name}(${signature.join(", ")})`;

    if (!query.isQuery) {
      blocks.push(
        `${receiver} (sql.Result, error) {\n\treturn sqgExec(ctx, q.db, ${JSON.stringify(query.id)}, ${call})\n}`,
      );
      return blocks.join("\n\n");
    }

    rejectWrongAnnotations(query);
    let rowType: string;
    let targets: string[];
    if (query.isPluck) {
      const [column] = query.columns;
      const field = this.field(query, column, column.name, `${name}Value`);
      this.renderNested(query, column, column.name, `${name}Value`, blocks, typeNames);
      rowType = field.type;
      targets = [`sqgInto(row, ${field.decoder})`];
    } else {
      rowType = `${name}Row`;
      claim(typeNames, rowType, query);
      const fields = this.fields(query, query.columns, "", rowType);
      blocks.push(renderStruct(rowType, fields));
      for (const column of query.columns) {
        const typeName = rowType + goExportedName(column.name);
        this.renderNested(query, column, column.name, typeName, blocks, typeNames);
      }
      targets = fields.map((f) => `sqgInto(&row.${f.goName}, ${f.decoder})`);
    }

    const columns = query.columns.map((c) => JSON.stringify(c.name)).join(", ");
    blocks.push(
      `var query${name} = sqgQuery[${rowType}]{\n` +
        `\t${JSON.stringify(query.id)},\n` +
        `\t[]string{${columns}},\n` +
        `\tfunc(row *${rowType}) []any {\n` +
        `\t\treturn []any{\n${targets.map((t) => `\t\t\t${t},\n`).join("")}\t\t}\n` +
        "\t},\n}",
    );
    const [result, method] = query.isOne ? [rowType, "one"] : [`[]${rowType}`, "many"];
    blocks.push(
      `${receiver} (${result}, error) {\n\treturn query${name}.${method}(ctx, q.db, ${call})\n}`,
    );
    return blocks.join("\n\n");
  }

  /** Declares the struct inside a column, its decoder, and the structs inside that struct. */
  private renderNested(
    query: SQLQuery,
    column: ColumnInfo,
    path: string,
    typeName: string,
    blocks: string[],
    typeNames: Map<string, string>,
  ): void {
    const inside = structInside(column.type, path);
    if (!inside) return;
    const { struct } = inside;
    claim(typeNames, typeName, query);
    const fields = this.fields(query, struct.fields, `${inside.path}.`, typeName);
    blocks.push(renderStruct(typeName, fields));
    blocks.push(
      `func decode${typeName}(src any) (${typeName}, error) {\n` +
        `\tvar out ${typeName}\n` +
        `\tfields, err := sqgStruct(src, ${fields.length})\n` +
        "\tif err != nil {\n\t\treturn out, err\n\t}\n" +
        fields
          .map(
            (f) =>
              `\tif err := sqgField(fields, ${JSON.stringify(f.sqlName)}, &out.${f.goName}, ${f.decoder}); err != nil {\n` +
              "\t\treturn out, err\n\t}\n",
          )
          .join("") +
        "\treturn out, nil\n}",
    );
    for (const field of struct.fields) {
      const fieldPath = `${inside.path}.${field.name}`;
      const fieldType = typeName + goExportedName(field.name);
      this.renderNested(query, field, fieldPath, fieldType, blocks, typeNames);
    }
  }

  private fields(
    query: SQLQuery,
    columns: ColumnInfo[],
    pathPrefix: string,
    parentType: string,
  ): GoField[] {
    const fields = columns.map((c) =>
      this.field(query, c, pathPrefix + c.name, parentType + goExportedName(c.name)),
    );
    rejectDuplicates(query, fields, "columns");
    return fields;
  }

  private field(query: SQLQuery, column: ColumnInfo, path: string, structName: string): GoField {
    const goName = goExportedName(column.name);
    if (!goName) {
      throw inQuery(query, `Column '${column.name}' has no usable Go name`, "Add an alias with AS");
    }
    // DuckDB calls every result column nullable, even count(*). That says nothing, so a value is
    // not null unless the query says so. A NULL that still arrives is an error at run time.
    const annotations = query.config?.result;
    const isNullable = (at: string) => annotations?.get(at)?.nullable ?? false;
    try {
      const { name: type, decoder } = goColumnType(column.type, structName, path, isNullable);
      return { sqlName: column.name, path, goName, type, decoder };
    } catch (error) {
      throw withQuery(error, query, `Column '${path}'`);
    }
  }

  private parameters(query: SQLQuery): GoField[] {
    return [...query.variables].map(([sqlName, sample]) => {
      const goName = goParameterName(sqlName);
      if (sqlName.startsWith("sources_")) {
        return { sqlName, path: "", goName, type: "string", decoder: "" };
      }
      try {
        const type = goParameterType(
          query.parameterTypes?.get(sqlName) ?? detectParameterType(sample),
          isNullLiteral(sample),
        );
        return { sqlName, path: "", goName, type, decoder: "" };
      } catch (error) {
        throw withQuery(error, query, `Parameter '${sqlName}'`);
      }
    });
  }
}

function packageNameOf(projectDir: string, output: string): string {
  const path = resolve(projectDir, output);
  const dir = output.endsWith("/") ? path : dirname(path);
  return basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/^(?![a-z])/, "queries");
}

function renderImports(code: string): string {
  const standard = ["context", "database/sql", "math/big", "time"].filter((path) =>
    code.includes(`${basename(path)}.`),
  );
  const groups = [standard.map((path) => `\t"${path}"\n`).join("")];
  if (code.includes("duckdb.")) {
    groups.push('\t"github.com/duckdb/duckdb-go/v2"\n');
  }
  const body = groups.filter(Boolean).join("\n");
  return body && `import (\n${body})\n`;
}

/** Aligned the way gofmt does it, so the output needs no Go toolchain to look right. */
function renderStruct(name: string, fields: GoField[]): string {
  if (fields.length === 0) return `type ${name} struct{}`;
  const width = Math.max(...fields.map((f) => [...f.goName].length));
  const lines = fields.map((f) => `\t${f.goName.padEnd(width)} ${f.type}\n`);
  return `type ${name} struct {\n${lines.join("")}}`;
}

/** SQL as a Go expression. File sources are spliced in at run time, because they cannot be bound. */
function renderSql(
  statement: SqlQueryStatement,
  reference: (name: string) => string,
): { text: string; isConstant: boolean } {
  const chunks: string[] = [];
  let isConstant = true;
  let sql = "";
  for (const part of statement.sqlParts) {
    if (typeof part === "string") {
      sql += part;
      continue;
    }
    if (sql) chunks.push(goString(sql));
    sql = "";
    isConstant = false;
    chunks.push(`sqgLiteral(${reference(part.name)})`);
  }
  if (sql) chunks.push(goString(sql));
  return { text: chunks.join("+"), isConstant };
}

/** Go expression that binds a parameter, with nil and an invalid sql.Null bound as NULL. */
function bindable(type: string, value: string): string {
  if (type.startsWith("sql.Null[")) return `sqgNullable(${value})`;
  if (type.startsWith("[]")) return `sqgSlice(${value})`;
  if (type.startsWith("*")) return `sqgPointer(${value})`;
  return value;
}

/** Go puts all types of a file in one namespace. */
function claim(typeNames: Map<string, string>, name: string, query: SQLQuery): void {
  const owner = typeNames.get(name);
  if (owner) {
    throw inQuery(query, `Go type ${name} is already used by ${owner}`, "Rename the query");
  }
  typeNames.set(name, `query '${query.id}'`);
}

function rejectDuplicates(query: SQLQuery, fields: GoField[], what: string): void {
  const seen = new Map<string, string>();
  for (const { goName, sqlName } of fields) {
    const other = seen.get(goName);
    if (other !== undefined) {
      throw inQuery(
        query,
        `The ${what} '${other}' and '${sqlName}' both become the Go field ${goName}`,
        "Give one of them a different name with AS",
      );
    }
    seen.set(goName, sqlName);
  }
}

/** Go reads the exact type the driver returns. An annotation can only talk about NULL. */
function rejectWrongAnnotations(query: SQLQuery): void {
  for (const column of query.columns) {
    const actual = column.introspectedType;
    if (actual !== undefined && actual.toString() !== column.type.toString()) {
      throw inQuery(
        query,
        `Column '${column.name}' is ${actual}, but 'result:' says ${column.type}`,
        "Cast it in the SQL. Write only 'null' or 'not null' under 'result:'",
      );
    }
  }
  const known = new Set<string>();
  for (const column of query.columns) collectPaths(column.type, column.name, known);
  for (const [path, { type }] of query.config?.result ?? []) {
    if (!known.has(path)) {
      throw inQuery(
        query,
        `'result:' annotates '${path}', which the query does not return`,
        `Known paths: ${[...known].join(", ")}`,
      );
    }
    if (type && !query.columns.some((c) => c.name === path)) {
      throw inQuery(
        query,
        `'result:' gives '${path}' the type ${type}`,
        "Cast it in the SQL. Write only 'null' or 'not null' under 'result:'",
      );
    }
  }
}

function collectPaths(type: ColumnType, path: string, paths: Set<string>): void {
  paths.add(path);
  if (type instanceof ListType) collectPaths(type.baseType, `${path}[]`, paths);
  else if (type instanceof MapType) collectPaths(type.valueType.type, `${path}[]`, paths);
  else if (type instanceof StructType) {
    for (const field of type.fields) collectPaths(field.type, `${path}.${field.name}`, paths);
  } else if (/\[\d+\]$/.test(type.toString())) {
    collectPaths(type.toString().replace(/\[\d+\]$/, ""), `${path}[]`, paths);
  }
}

function withQuery(error: unknown, query: SQLQuery, subject: string): unknown {
  return error instanceof UnsupportedGoType
    ? inQuery(query, `${subject}: ${error.message}`, error.suggestion)
    : error;
}

function inQuery(query: SQLQuery, message: string, suggestion: string): SqgError {
  return SqgError.inQuery(message, "TYPE_MAPPING_ERROR", query.id, query.filename, { suggestion });
}
