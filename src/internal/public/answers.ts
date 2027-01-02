import { v, type GenericValidator, type Infer, type PropertyValidators } from "convex/values";
import { Effect, Option, Predicate, Record, Result } from "effect";
import type { refused } from "jive-abstract-resource-provider";
import type { SystemError, SystemFailure } from "./system";

/**
 * Where a system's code ends and the component's answer begins. A connector's code runs with the opened credential in
 * memory, and what it throws, fails with or answers could carry it: Convex's own return check prints the value it
 * refuses, and JSON.parse quotes its input. So everything passes here first, and what doesn't fit becomes fixed words.
 */

/** The validator's own type, not an interface: a connector exports functions that answer with it, and their declarations have to name it. */
export type Refused = Infer<typeof refused>;

export const refusedBecause = (reason: string): Refused => ({ status: "refused", reason });

export const isRefused = (value: unknown): value is Refused =>
  Predicate.hasProperty(value, "status") && value.status === "refused" && Predicate.hasProperty(value, "reason") && typeof value.reason === "string";

/** Longer than any call to a system should take, and well under the refresh lock. */
const SYSTEM_TIMEOUT = "30 seconds";

/** Whether `value` is what `validator` describes, without printing it. */
export function conforms<Shape extends GenericValidator>(validator: Shape, value: unknown): value is Infer<Shape> {
  return hasShape(validator, value);
}

function hasShape(shape: GenericValidator, value: unknown): boolean {
  switch (shape.kind) {
    case "any":
      return true;
    case "string":
    case "id":
      return typeof value === "string";
    case "float64":
      return typeof value === "number";
    case "int64":
      return typeof value === "bigint";
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return Predicate.isNull(value);
    // Bytes could hold what `carries` can't read, so no answer has any.
    case "bytes":
      return false;
    case "literal":
      return value === shape.value;
    case "array":
      return Array.isArray(value) && value.every((one) => hasShape(shape.element, one));
    case "union":
      return shape.members.some((member) => hasShape(member, value));
    case "record":
      return isPlain(value) && Object.entries(value).every(([key, one]) => hasShape(shape.key, key) && hasShape(shape.value, one));
    case "object":
      return isPlain(value) && hasFields(shape.fields, value);
    default:
      return false;
  }
}

/** Whether `value` has every field `fields` requires, each of its shape, and none it doesn't declare. */
function hasFields(fields: PropertyValidators, value: Readonly<Record<string, unknown>>): boolean {
  const present = Record.getSomes(Record.map(value, Option.fromUndefinedOr));
  return (
    Object.keys(present).every((name) => Object.hasOwn(fields, name)) &&
    Object.entries(fields).every(([name, field]) =>
      Option.match(Record.get(present, name), {
        onNone: () => field.isOptional === "optional",
        onSome: (one) => hasShape(field, one),
      }),
    )
  );
}

/** An object written as one, and no class's: only its own fields are in the answer. */
const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> => {
  if (!Predicate.isObject(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || Predicate.isNull(prototype);
};

/**
 * Whether any text in `value` holds one of `secrets`, or it holds bytes, which aren't read. An encoded or split secret
 * isn't found: this is a net, and `secretsOf` being complete is what a connector is read for.
 */
export function carries(value: unknown, secrets: ReadonlyArray<string>): boolean {
  if (typeof value === "string") return secrets.some((secret) => secret !== "" && value.includes(secret));
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
  if (Array.isArray(value)) return value.some((one) => carries(one, secrets));
  if (Predicate.isObject(value)) return Object.entries(value).some(([name, one]) => carries(name, secrets) || carries(one, secrets));
  return false;
}

/** Why running a system's code came to nothing. Only the system's own word on the sign-in sets `signInExpired`. */
export interface NotRan {
  readonly ok: false;
  readonly refusal: Refused;
  readonly signInExpired: boolean;
}

/** What running a system's code came to. A value is told apart from a refusal by this, never by its own form. */
export type Ran<A> = { readonly ok: true; readonly value: A } | NotRan;

const notRan = (explanation: string | Refused): NotRan => ({
  ok: false,
  refusal: typeof explanation === "string" ? refusedBecause(explanation) : explanation,
  signInExpired: false,
});

/**
 * Runs a system's code at the function's boundary. What it fails with becomes a refusal in the words `explain` gives;
 * what it throws, a call that takes too long, and an expired sign-in become fixed words.
 */
export async function runSystem<A>(
  doing: string,
  explain: (failure: SystemFailure) => string | Refused,
  build: () => Effect.Effect<A, SystemError>,
): Promise<Ran<A>> {
  try {
    const result = await Effect.runPromise(Effect.result(Effect.timeoutOption(Effect.suspend(build), SYSTEM_TIMEOUT)));
    if (Result.isFailure(result)) {
      const { failure } = result;
      return failure._tag === "SignInExpired"
        ? { ok: false, refusal: refusedBecause(`${doing} failed: the account's sign-in is no longer accepted; sign in again`), signInExpired: true }
        : notRan(explain(failure));
    }
    return Option.isSome(result.success) ? { ok: true, value: result.success.value } : notRan(`${doing} took too long`);
  } catch {
    return notRan(`${doing} failed`);
  }
}

/**
 * Runs a Convex-native `mutation` or `query` operation's code without timers (`setTimeout` is forbidden inside Convex
 * mutations and queries). Failures and thrown exceptions are sanitized into refusals just like {@link runSystem}.
 */
export async function runLocalSystem<A>(
  doing: string,
  explain: (failure: SystemFailure) => string,
  build: () => Effect.Effect<A, SystemError>,
): Promise<Ran<A>> {
  try {
    const result = await Effect.runPromise(Effect.result(Effect.suspend(build)));
    if (Result.isFailure(result)) {
      const { failure } = result;
      return failure._tag === "SignInExpired"
        ? { ok: false, refusal: refusedBecause(`${doing} failed: the account's sign-in is no longer accepted; sign in again`), signInExpired: true }
        : notRan(explain(failure));
    }
    return { ok: true, value: result.success };
  } catch {
    return notRan(`${doing} failed`);
  }
}

/** The system's own words, unless they hold one of the secrets of the credential the call was made with. */
export const inItsWords =
  (doing: string, secrets: ReadonlyArray<string>) =>
  ({ message }: SystemFailure): string =>
    typeof message !== "string" || carries(message, secrets) ? `${doing} failed` : message;

const declaredReason = (doing: string, refusals: Readonly<Record<string, string>>, { maybeCode }: SystemFailure) =>
  Option.map(
    Option.flatMap(maybeCode, (code) => Record.get(refusals, code)),
    (reason) => `${doing} failed: ${reason}`,
  );

/** One of the connector's declared reasons, or none: for a call that makes a credential the component doesn't know yet. */
export const inDeclaredWords =
  (doing: string, refusals: Readonly<Record<string, string>>) =>
  (failure: SystemFailure): string =>
    Option.getOrElse(declaredReason(doing, refusals, failure), () => `${doing} failed`);

export const retryAfterMs = v.optional(v.number());

export const isRetryAfterMs = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const retryAfterFields = (value: unknown): Pick<SystemFailure, "retryAfterMs"> => (isRetryAfterMs(value) ? { retryAfterMs: value } : {});

/** Only a refusal the connector declared can give the device adapter a delay. */
export function exchangeRefusal(refusals: Readonly<Record<string, string>>): (failure: SystemFailure) => Refused {
  return (failure) =>
    Option.match(declaredReason("connecting", refusals, failure), {
      onNone: () => refusedBecause("connecting failed"),
      onSome: (reason) => ({
        ...refusedBecause(reason),
        ...Option.match(Option.fromUndefinedOr(failure.retryAfterMs), { onNone: () => ({}), onSome: retryAfterFields }),
      }),
    });
}

interface ScopedSecrets {
  readonly names: ReadonlyArray<string>;
  readonly tokenSecrets: ReadonlyArray<string>;
}

/** Even a listed variable's name and any other secret embedded in its value are checked. */
function carriesSecret(answer: unknown, secrets: ReadonlyArray<string>, scope: ScopedSecrets): boolean {
  if (scope.names.length === 0 || !isPlain(answer) || answer["status"] !== "issued" || !isPlain(answer["variables"])) return carries(answer, secrets);
  const { variables, ...rest } = answer;
  if (carries({ ...rest, variables: Object.keys(variables) }, secrets)) return true;
  return Object.entries(variables).some(([name, value]) => {
    if (typeof value !== "string" || !scope.names.includes(name) || !scope.tokenSecrets.includes(value)) return carries(value, secrets);
    return carries(
      value,
      secrets.filter((secret) => secret !== value),
    );
  });
}

/** A system's answer must have its declared shape and pass the credential check before Convex sees it. */
export function answered<Shape extends GenericValidator>(
  doing: string,
  validator: Shape,
  secrets: ReadonlyArray<string>,
  answer: unknown,
  scope: ScopedSecrets = { names: [], tokenSecrets: [] },
): Infer<Shape> | Refused {
  return conforms(validator, answer) && !carriesSecret(answer, secrets, scope) ? answer : refusedBecause(`${doing} gave an answer that can't be returned`);
}
