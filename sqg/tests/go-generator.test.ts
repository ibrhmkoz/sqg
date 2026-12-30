import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { processProject } from "../src/sqltool";

/** Generates Go for the given SQL and returns the generated file. */
async function generate(sql: string, name = "queries.sql"): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "sqg-go-"));
  writeFileSync(join(dir, name), sql);
  writeFileSync(
    join(dir, "sqg.yaml"),
    `version: 1
name: go-test
sql:
  - files: ["${name}"]
    gen:
      - generator: go/duckdb
        output: ./shop/
`,
  );
  const [file] = await processProject(join(dir, "sqg.yaml"));
  return readFileSync(file, "utf-8");
}

describe("go/duckdb", () => {
  it("matches the snapshot", async () => {
    const files = await processProject("tests/test-go-duckdb.yaml");
    expect(files.map((f) => basename(f))).toEqual(["shop.sql.go", "sqg_runtime.go"]);
    for (const file of files) {
      await expect(readFileSync(file, "utf-8")).toMatchFileSnapshot(
        `./__snapshots__/${basename(file)}.snapshot`,
      );
    }
  });

  it("takes the package name from the output directory", async () => {
    expect(await generate("-- QUERY one\nSELECT 1 AS id;")).toContain("package shop\n");
  });

  it("rejects two columns with the same name", async () => {
    await expect(generate("-- QUERY pair\nSELECT 1 AS id, 2 AS id;")).rejects.toThrow(
      /columns 'id' and 'id' both become the Go field ID in query 'pair'/,
    );
  });

  it("learns the Go type of JSON from the sample rows", async () => {
    const go = await generate(
      `-- QUERY looks
SELECT payload::JSON AS look FROM (VALUES
  ('{"occasion": "wedding", "total": 14500, "items": [{"sku": "A1"}]}'),
  ('{"occasion": "office", "total": 9800.5, "items": [], "note": "x"}')) t(payload);`,
    );
    expect(go).toContain(`type LooksRowLook struct {
	Occasion string
	Total    float64
	Items    []LooksRowLookItems
	Note     sql.Null[string]
}`);
    expect(go).toContain('SELECT * REPLACE ("look"::VARCHAR AS "look") FROM (');
  });

  it("lets the query overrule the sample rows", async () => {
    const go = await generate(
      `/* QUERY looks
result:
  look.price: DOUBLE
  look.note: not null
  look.city: null
  look.stock: MAP
  look.extra: JSON
  look.empty: VARCHAR
*/
SELECT payload::JSON AS look FROM (VALUES
  ('{"price": 1, "city": "Izmir", "stock": {"red": 1}, "extra": {"a": 1}, "empty": null, "note": "x"}'),
  ('{"price": 2, "city": "Bursa", "stock": {"blue": 2}, "extra": [1], "empty": null}')) t(payload);`,
    );
    expect(go).toContain(`type LooksRowLook struct {
	Price float64
	City  sql.Null[string]
	Stock map[string]int64
	Extra json.RawMessage
	Empty sql.Null[string]
	Note  string
}`);
  });

  it.each([
    ["no rows", "WHERE false", '{"a": 1}', /no sample row has a value for the JSON value 'look'/],
    ["only null", "", '{"a": null}', /no sample row has a value for the JSON value 'look.a'/],
    ["only empty lists", "", '{"a": []}', /no sample row has a value for the JSON value 'look.a\[\]'/],
    ["mixed types", "", '{"a": [1, "x"]}', /'look.a\[\]' is integer in some sample rows and text in others/],
    ["huge integer", "", '{"a": 9223372036854775808}', /'look.a' does not fit in 64 bits/],
  ])("asks for a type when the samples do not tell: %s", async (_, where, json, message) => {
    const sql = `-- QUERY looks\nSELECT '${json}'::JSON AS look FROM range(1) ${where};`;
    await expect(generate(sql)).rejects.toThrow(message);
  });

  it("rejects JSON hidden inside a list", async () => {
    await expect(generate("-- QUERY raw\nSELECT ['{}'::JSON] AS payloads;")).rejects.toThrow(
      /Column 'payloads': JSON inside a list, struct or map is not supported/,
    );
  });

  it("rejects JSON returned by a statement that cannot be wrapped", async () => {
    const sql =
      "-- MIGRATE t\nCREATE TABLE t (j JSON);\n-- QUERY add\nINSERT INTO t VALUES ('[1]') RETURNING j;";
    await expect(generate(sql)).rejects.toThrow(/only a SELECT can return/);
  });

  it("rejects a VARIANT column and shows the way out", async () => {
    await expect(generate("-- QUERY raw\nSELECT 1::VARIANT AS payload;")).rejects.toMatchObject({
      message: expect.stringContaining("duckdb-go cannot read VARIANT"),
      suggestion: "Cast it to JSON in the SQL: payload::JSON AS payload",
    });
  });

  it("makes values not null unless the query says otherwise", async () => {
    const sql =
      "/* QUERY look\nresult:\n  look.note: null\n  tags[]: null\n*/\n" +
      "SELECT {'city': 'Izmir', 'note': 'x'} AS look, ['a'] AS tags;";
    const go = await generate(sql);
    expect(go).toContain("City string\n");
    expect(go).toContain("Note sql.Null[string]\n");
    expect(go).toContain("Tags []sql.Null[string]\n");
  });

  it("rejects a path that is not in the result", async () => {
    const sql = "/* QUERY look\nresult:\n  look.nte: null\n*/\nSELECT {'note': 'x'} AS look;";
    await expect(generate(sql)).rejects.toMatchObject({
      message: expect.stringContaining("annotates 'look.nte', which the query does not return"),
      suggestion: "Known paths: look, look.note",
    });
  });

  it("rejects a type on a path inside a column", async () => {
    const sql =
      "/* QUERY look\nresult:\n  look.id: BIGINT\n*/\nSELECT {'id': 1} AS look;";
    await expect(generate(sql)).rejects.toThrow(/'look.id' is INTEGER, but 'result:' says BIGINT/);
  });

  it("rejects an annotation that contradicts the database", async () => {
    const sql = "/* QUERY total\nresult:\n  total: INTEGER\n*/\nSELECT 1::BIGINT AS total;";
    await expect(generate(sql)).rejects.toThrow(/'total' is BIGINT, but 'result:' says INTEGER/);
  });

  it("rejects a type the driver cannot read", async () => {
    await expect(generate("-- QUERY sizes\nSELECT MAP {[1]: 2} AS sizes;")).rejects.toThrow(
      /Column 'sizes': duckdb-go cannot read a MAP with INTEGER\[\] keys/,
    );
  });

  it("names a column that has no alias", async () => {
    expect(await generate("-- QUERY total\nSELECT count(*);")).toMatch(/Count\w* int64/);
  });

  it("keeps a file named like a Go test buildable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqg-go-"));
    writeFileSync(join(dir, "user_test.sql"), "-- QUERY one\nSELECT 1 AS id;");
    writeFileSync(
      join(dir, "sqg.yaml"),
      "version: 1\nname: t\nsql:\n  - files: [user_test.sql]\n    gen:\n      - {generator: go/duckdb, output: ./shop/}\n",
    );
    const [file] = await processProject(join(dir, "sqg.yaml"));
    expect(basename(file)).toBe("user_test.sql.go");
  });
});
