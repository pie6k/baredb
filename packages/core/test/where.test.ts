import { describe, expect, it } from "vitest";
import { createSchema, model, t } from "@clientdb/schema";
import { compareFieldValues, conditionMatcher, operatorsFor, parseWhere, rowMatcher, validateCondition, type QueryCondition } from "@clientdb/core";

const customer = model({ email: t.string(), nickname: t.string().nullable(), revenue: t.number().nullable(), balance: t.decimal(), active: t.boolean(), tags: t.json<string[]>() });
const schema = createSchema({ customer });
const meta = schema.meta.customer!;

const row = (data: Record<string, unknown>) => meta.fieldNames.map((field) => data[field] ?? null);

describe("where: one evaluator for local reads and server queries", () => {
  it("parses values, lists and operators into conditions", () => {
    expect(parseWhere(meta, { email: "ann@acme.com", revenue: [1, null], balance: { gte: "10", lt: "20" }, nickname: { contains: "an", mode: "insensitive" }, active: undefined })).toEqual([
      { field: "email", op: "is", value: "ann@acme.com" },
      { field: "revenue", op: "in", value: [1, null] },
      { field: "balance", op: "gte", value: "10" },
      { field: "balance", op: "lt", value: "20" },
      { field: "nickname", op: "contains", value: "an", mode: "insensitive" },
    ]);
  });

  it("refuses unknown fields, operators a kind doesn't support, mismatched values and stray modes", () => {
    expect(() => parseWhere(meta, { nope: 1 })).toThrow('Unknown field "nope" on customer');
    expect(() => parseWhere(meta, { revenue: { contains: "1" } })).toThrow('customer.revenue (number) doesn\'t support "contains"');
    expect(() => parseWhere(meta, { balance: { startsWith: "1" } })).toThrow('customer.balance (decimal) doesn\'t support "startsWith"');
    expect(() => parseWhere(meta, { active: { gt: false } })).toThrow('customer.active (boolean) doesn\'t support "gt"');
    expect(() => parseWhere(meta, { tags: ["a"] })).toThrow('customer.tags (json) doesn\'t support "in"');
    expect(() => parseWhere(meta, { revenue: { gte: "10" } })).toThrow('"10" is not a value of customer.revenue (number)');
    expect(() => parseWhere(meta, { email: { gt: "a", mode: "insensitive" } })).toThrow('mode: "insensitive" goes with contains, startsWith and endsWith');
    expect(() => parseWhere(meta, { email: {} })).toThrow("Empty condition on customer.email");
    expect(() => validateCondition(meta, { field: "email", op: "near" as "is", value: "x" })).toThrow('Unknown operator "near"');
    expect(operatorsFor("boolean")).toEqual(["is", "in"]);
  });

  it("or: alternatives, at least one of which holds, next to field conditions that all hold", () => {
    const clauses = parseWhere(meta, { active: true, or: [{ email: { endsWith: "@acme.com" } }, { nickname: "ann", revenue: { gte: 10 } }] });
    expect(clauses).toEqual([
      { field: "active", op: "is", value: true },
      { or: [[{ field: "email", op: "endsWith", value: "@acme.com" }], [{ field: "nickname", op: "is", value: "ann" }, { field: "revenue", op: "gte", value: 10 }]] },
    ]);
    const matches = rowMatcher(meta, clauses);
    const customer = (email: string, nickname: string | null, revenue: number | null, active: boolean) => {
      return row({ id: "c1", email, nickname, revenue, active });
    };
    expect(matches(customer("x@acme.com", null, null, true))).toBe(true);
    expect(matches(customer("x@other.org", "ann", 12, true))).toBe(true);
    expect(matches(customer("x@other.org", "ann", 5, true))).toBe(false);
    expect(matches(customer("x@acme.com", null, null, false))).toBe(false);
    expect(rowMatcher(meta, [{ or: [] }])(customer("x@acme.com", null, null, true))).toBe(false);
    expect(() => parseWhere(meta, { or: [{ or: [] }] })).toThrow('"or" on customer can\'t hold another "or"');
    expect(() => parseWhere(meta, { or: { email: "a" } })).toThrow('"or" on customer takes a list of where objects');
    expect(() => parseWhere(meta, { or: [{ nope: 1 }] })).toThrow('Unknown field "nope" on customer');
  });

  it("text operators match literally (% and _ are ordinary characters), insensitive lowercases both sides", () => {
    const matches = (condition: QueryCondition, value: string | null) => conditionMatcher(condition, "string")(value);
    expect(matches({ field: "email", op: "contains", value: "50%" }, "save 50%_now")).toBe(true);
    expect(matches({ field: "email", op: "contains", value: "50%" }, "save 50 now")).toBe(false);
    expect(matches({ field: "email", op: "startsWith", value: "a_" }, "axb")).toBe(false);
    expect(matches({ field: "email", op: "endsWith", value: "ACME.com", mode: "insensitive" }, "ann@acme.COM")).toBe(true);
    expect(matches({ field: "email", op: "endsWith", value: "ACME.com" }, "ann@acme.com")).toBe(false);
    expect(matches({ field: "email", op: "contains", value: "" }, "")).toBe(true);
    expect(matches({ field: "email", op: "contains", value: "" }, null)).toBe(false);
  });

  it("nulls pass only `is: null` and lists with null; decimals compare by number", () => {
    const test = rowMatcher(meta, parseWhere(meta, { revenue: { gte: 0 } }));
    expect(test(row({ revenue: null }))).toBe(false);
    expect(rowMatcher(meta, parseWhere(meta, { revenue: null }))(row({ revenue: null }))).toBe(true);
    expect(rowMatcher(meta, parseWhere(meta, { revenue: [null] }))(row({ revenue: null }))).toBe(true);
    expect(rowMatcher(meta, parseWhere(meta, { revenue: [3] }))(row({ revenue: null }))).toBe(false);
    expect(rowMatcher(meta, parseWhere(meta, { balance: "10" }))(row({ balance: "10.00" }))).toBe(true);
    expect(rowMatcher(meta, parseWhere(meta, { balance: ["0.5"] }))(row({ balance: "0.50" }))).toBe(true);
    expect(rowMatcher(meta, parseWhere(meta, { balance: { gt: "9.5" } }))(row({ balance: "10" }))).toBe(true);
  });

  it("orders nulls first, decimals by number and text by code unit", () => {
    expect(["b", null, "B", "a", "_"].sort((left, right) => compareFieldValues("string", left, right))).toEqual([null, "B", "_", "a", "b"]);
    expect(["10", "9.5", "100"].sort((left, right) => compareFieldValues("decimal", left, right))).toEqual(["9.5", "10", "100"]);
  });
});
