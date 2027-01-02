import { describe, expect, test } from "bun:test";
import { type GenericValidator, v } from "convex/values";
import { codedFailure, failure, untyped } from "../../testing/sample/system";
import { answered, conforms, inDeclaredWords, inItsWords, retryAfterFields } from "./answers";

const SECRET = "a-secret-in-memory";
const cannotBeReturned = { status: "refused", reason: "reading gave an answer that can't be returned" };

describe("what a validator describes", () => {
  test("is no bytes, and nothing of a kind this doesn't know", () => {
    expect(conforms(v.bytes(), new ArrayBuffer(1))).toBe(false);
    expect(conforms(untyped<GenericValidator>({ kind: "made-up-later" }), "text")).toBe(false);
  });

  test("is an object written as one, and never a class's", () => {
    const shape = v.object({ name: v.string() });
    class Named {
      readonly name = "acme";
    }
    expect(conforms(shape, new Named())).toBe(false);
    expect(conforms(shape, { name: "acme" })).toBe(true);
    expect(conforms(shape, Object.assign(Object.create(untyped<object>(JSON.parse("null"))), { name: "acme" }))).toBe(true);
  });

  test("is null only where it says so, and an absent field only where it is optional", () => {
    const nothing: unknown = JSON.parse("null");
    expect(conforms(v.null(), nothing)).toBe(true);
    expect(conforms(v.string(), nothing)).toBe(false);
    expect(conforms(v.object({ a: v.optional(v.string()) }), { a: nothing })).toBe(false);
    expect(conforms(v.object({ a: v.optional(v.string()) }), {})).toBe(true);
    expect(conforms(v.object({ a: v.string() }), {})).toBe(false);
  });
});

describe("an answer", () => {
  test("that holds a secret as a field's name can't be returned", () => {
    expect(answered("reading", v.any(), [SECRET], { [`x-${SECRET}`]: 1 })).toEqual(cannotBeReturned);
    expect(answered("reading", v.any(), [SECRET], [{ deep: [`x-${SECRET}`] }])).toEqual(cannotBeReturned);
    expect(answered("reading", v.any(), [SECRET], { name: "safe" })).toEqual({ name: "safe" });
  });
});

describe("why a system failed", () => {
  const empty: ReadonlyArray<unknown> = [];
  const invalidDelays: ReadonlyArray<{ readonly name: string; readonly value: unknown }> = [
    { name: "header text", value: "3750" },
    { name: "null", value: JSON.parse("null") },
    { name: "an absent delay", value: empty[0] },
  ];
  test.each(invalidDelays)("omits $name from retry fields", ({ value }) => {
    expect(retryAfterFields(value)).toEqual({});
  });

  test("is its own words, unless they hold a secret or aren't text", () => {
    const explain = inItsWords("reading", [SECRET]);
    expect(explain(failure("the account is suspended"))).toBe("the account is suspended");
    expect(explain(failure(`said ${SECRET}`))).toBe("reading failed");
    for (const message of [{ said: SECRET }, 7]) expect(explain(untyped({ message }))).toBe("reading failed");
  });

  test("is one of the declared reasons where the credential isn't known yet, and none for any other code", () => {
    const explain = inDeclaredWords("connecting", { refused: "the account refused it" });
    expect(explain(codedFailure(SECRET, "refused"))).toBe("connecting failed: the account refused it");
    // Every object has a "constructor", which no connector declared.
    for (const code of ["another", "constructor", "toString"]) expect(explain(codedFailure(SECRET, code))).toBe("connecting failed");
    expect(explain(failure(SECRET))).toBe("connecting failed");
  });
});
