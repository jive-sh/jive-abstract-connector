import type { GenericValidator } from "convex/values";
import { Effect, Option, Result } from "effect";
import type { SystemFailure } from "./system";

/**
 * Where a system's code ends and the component's answer begins. A connector's code runs with the opened credential in
 * memory, and what it throws, fails with or answers could carry it: Convex's own return check prints the value it
 * refuses, and JSON.parse quotes its input. So everything passes here first, and what doesn't fit becomes fixed words.
 */

export interface Refused {
  readonly status: "refused";
  readonly reason: string;
}

export const refusedBecause = (reason: string): Refused => ({ status: "refused", reason });

export const isRefused = (value: unknown): value is Refused =>
  typeof value === "object" && value !== null && "status" in value && value.status === "refused" && "reason" in value && typeof value.reason === "string";

/** Longer than any call to a system should take, and well under the refresh lock. */
const SYSTEM_TIMEOUT = "30 seconds";

/** Whether `value` is what `validator` describes, without printing it. */
export function conforms(validator: GenericValidator, value: unknown): boolean {
  const shape = validator as any;
  switch (shape.kind) {
    case "any": return true;
    case "string": case "id": return typeof value === "string";
    case "float64": return typeof value === "number";
    case "int64": return typeof value === "bigint";
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    case "bytes": return value instanceof ArrayBuffer;
    case "literal": return value === shape.value;
    case "array": return Array.isArray(value) && value.every((one) => conforms(shape.element, one));
    case "union": return shape.members.some((member: GenericValidator) => conforms(member, value));
    case "record": return isPlain(value) && Object.entries(value).every(([key, one]) => conforms(shape.key, key) && conforms(shape.value, one));
    case "object": {
      if (!isPlain(value)) return false;
      const present = Object.entries(value).filter(([, one]) => one !== undefined);
      return present.every(([name]) => Object.hasOwn(shape.fields, name))
        && Object.entries<any>(shape.fields).every(([name, field]) => {
          const one = (value as Record<string, unknown>)[name];
          return one === undefined ? field.isOptional === "optional" : conforms(field, one);
        });
    }
    default: return false;
  }
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** Whether any text in `value` holds one of `secrets`. */
export function carries(value: unknown, secrets: ReadonlyArray<string>): boolean {
  if (typeof value === "string") return secrets.some((secret) => secret !== "" && value.includes(secret));
  if (Array.isArray(value)) return value.some((one) => carries(one, secrets));
  if (typeof value === "object" && value !== null) return Object.entries(value).some(([name, one]) => carries(name, secrets) || carries(one, secrets));
  return false;
}

/**
 * Runs a system's code at the function's boundary. What it fails with becomes a refusal; what it throws, and a call that
 * takes too long, becomes fixed words. `secrets` is read after a failure, for one whose message carries the credential.
 */
export async function runSystem<A>(doing: string, secrets: () => ReadonlyArray<string>, build: () => Effect.Effect<A, SystemFailure>): Promise<A | Refused> {
  try {
    const result = await Effect.runPromise(Effect.result(Effect.timeoutOption(Effect.suspend(build), SYSTEM_TIMEOUT)));
    if (Result.isFailure(result)) return refusedBecause(carries(result.failure.message, secrets()) ? `${doing} failed` : result.failure.message);
    return Option.isSome(result.success) ? result.success.value : refusedBecause(`${doing} took too long`);
  } catch {
    return refusedBecause(`${doing} failed`);
  }
}

/** A system's answer as the component may return it: of its declared shape, and holding no part of the credential. */
export function answered<A>(doing: string, validator: GenericValidator, secrets: ReadonlyArray<string>, answer: A): A | Refused {
  return conforms(validator, answer) && !carries(answer, secrets) ? answer : refusedBecause(`${doing} gave an answer that can't be returned`);
}
