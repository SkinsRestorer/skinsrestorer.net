import { expect, test } from "bun:test";
import { fromJson, toJson } from "./json";

test("toJson and fromJson round-trip JSON values", () => {
  const value = { name: "Steve", colors: [1, 2.5, null], slim: true };
  expect(toJson(value)).toBe(
    '{"name":"Steve","colors":[1,2.5,null],"slim":true}',
  );
  expect(fromJson(toJson(value))).toStrictEqual(value);
});

test("fromJson throws on text that is not JSON", () => {
  expect(() => fromJson("{")).toThrow();
});
