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
    // Bytes could hold what `carries` can't read, so no answer has any.
    case "bytes": return false;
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

/**
 * Whether any text in `value` holds one of `secrets`, or it holds bytes, which aren't read. An encoded or split secret
 * isn't found: this is a net, and `secretsOf` being complete is what a connector is read for.
 */
export function carries(value: unknown, secrets: ReadonlyArray<string>): boolean {
  if (typeof value === "string") return secrets.some((secret) => secret !== "" && value.includes(secret));
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
  if (Array.isArray(value)) return value.some((one) => carries(one, secrets));
  if (typeof value === "object" && value !== null) return Object.entries(value).some(([name, one]) => carries(name, secrets) || carries(one, secrets));
  return false;
}

/** What running a system's code came to. A value is told apart from a refusal by this, never by its own form. */
export type Ran<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly refusal: Refused };

/**
 * Runs a system's code at the function's boundary. What it fails with becomes a refusal in the words `explain` gives;
 * what it throws, and a call that takes too long, becomes fixed words.
 */
export async function runSystem<A>(doing: string, explain: (failure: SystemFailure) => string, build: () => Effect.Effect<A, SystemFailure>): Promise<Ran<A>> {
  try {
    const result = await Effect.runPromise(Effect.result(Effect.timeoutOption(Effect.suspend(build), SYSTEM_TIMEOUT)));
    if (Result.isFailure(result)) return { ok: false, refusal: refusedBecause(explain(result.failure)) };
    return Option.isSome(result.success) ? { ok: true, value: result.success.value } : { ok: false, refusal: refusedBecause(`${doing} took too long`) };
  } catch {
    return { ok: false, refusal: refusedBecause(`${doing} failed`) };
  }
}

/** The system's own words, unless they hold one of the secrets of the credential the call was made with. */
export const inItsWords = (doing: string, secrets: ReadonlyArray<string>) => ({ message }: SystemFailure): string =>
  typeof message !== "string" || carries(message, secrets) ? `${doing} failed` : message;

/** One of the connector's declared reasons, or none: for a call that makes a credential the component doesn't know yet. */
export const inDeclaredWords = (doing: string, refusals: Readonly<Record<string, string>>) => ({ code }: SystemFailure): string =>
  code !== undefined && Object.hasOwn(refusals, code) ? `${doing} failed: ${refusals[code]}` : `${doing} failed`;

/** A system's answer as the component may return it: of its declared shape, and holding no part of the credential. */
export function answered<A>(doing: string, validator: GenericValidator, secrets: ReadonlyArray<string>, answer: A): A | Refused {
  return conforms(validator, answer) && !carries(answer, secrets) ? answer : refusedBecause(`${doing} gave an answer that can't be returned`);
}
