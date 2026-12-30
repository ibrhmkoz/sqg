import { describe, expect, it } from "vitest";
import { JsonShape } from "../src/json-shape";

function shapeOf(...texts: (string | null)[]): JsonShape {
  const shape = new JsonShape();
  for (const text of texts) shape.addText(text);
  return shape;
}

describe("JsonShape", () => {
  it("tells number kinds apart by their text", () => {
    expect([...shapeOf("3").kinds]).toEqual(["integer"]);
    expect([...shapeOf("3.5").kinds]).toEqual(["decimal"]);
    expect([...shapeOf("9223372036854775807").kinds]).toEqual(["integer"]);
    expect([...shapeOf("9223372036854775808").kinds]).toEqual(["huge integer"]);
  });

  it("sees a field that is missing or null in some samples", () => {
    const shape = shapeOf('{"city": "Izmir", "note": "x", "zip": 1}', '{"city": "Bursa", "zip": null}');
    expect([...shape.fields.keys()]).toEqual(["city", "note", "zip"]);
    expect(shape.isOptional("city")).toBe(false);
    expect(shape.isOptional("note")).toBe(true);
    expect(shape.isOptional("zip")).toBe(true);
  });

  it("merges the items of all lists", () => {
    const shape = shapeOf('[{"sku": "A1"}]', "[]", '[{"sku": "B2", "price": 5}]');
    expect(shape.item?.isOptional("sku")).toBe(false);
    expect(shape.item?.isOptional("price")).toBe(true);
  });

  it("keeps kinds that disagree", () => {
    expect([...shapeOf('"5"', "5").kinds]).toEqual(["text", "integer"]);
  });

  it("knows nothing without samples", () => {
    expect(shapeOf().kinds.size).toBe(0);
    expect(shapeOf(null).kinds.size).toBe(0);
    expect(shapeOf(null).hasNull).toBe(true);
  });

  it("merges the fields of an object used as a map", () => {
    const values = shapeOf('{"red": 1, "blue": 2.5}', '{"green": null}').mergedFields();
    expect([...values.kinds]).toEqual(["integer", "decimal"]);
    expect(values.hasNull).toBe(true);
  });
});
