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

  it("rejects a JSON column", async () => {
    await expect(generate("-- QUERY raw\nSELECT '{}'::JSON AS payload;")).rejects.toThrow(
      /Column 'payload': duckdb-go decodes JSON columns to 'any' and rounds large numbers/,
    );
  });

  it("rejects JSON hidden inside a list", async () => {
    await expect(generate("-- QUERY raw\nSELECT ['{}'::JSON] AS payloads;")).rejects.toThrow(
      /Column 'payloads': duckdb-go decodes JSON/,
    );
  });

  it("rejects a JSON annotation on a column that is still JSON", async () => {
    const sql = "/* QUERY raw\nresult:\n  payload: JSON<Look>\n*/\nSELECT '{}'::JSON AS payload;";
    await expect(generate(sql)).rejects.toThrow(/Column 'payload' is JSON/);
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
    expect(await generate("-- QUERY total\nSELECT count(*);")).toMatch(/Count\w* sql\.Null\[int64\]/);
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
