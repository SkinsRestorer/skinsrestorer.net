import assert from "node:assert/strict";
import { test } from "node:test";
import { Result } from "effect";
import { required } from "./utils";

test("required returns present values, including falsy ones", () => {
  for (const value of [0, "", false]) {
    const found = required(value, "value");
    assert.ok(Result.isSuccess(found));
    assert.equal(found.success, value);
  }
});

test("required names the missing value", () => {
  for (const [value, name] of [
    [undefined, "skin id"],
    [null, "canvas context"],
  ] as const) {
    const missing = required(value, name);
    assert.ok(Result.isFailure(missing));
    assert.ok(missing.failure instanceof Error);
    assert.equal(missing.failure.message, `Missing ${name}`);
  }
});
