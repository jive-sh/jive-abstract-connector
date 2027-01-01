import { Option, Result, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import type { ResourceTypeRef } from "jive-abstract-resource-provider";
import { openWithSubkey, sealWithSubkey, type SealingFailure } from "./sealing";

/**
 * Stateless signed and encrypted continuation tokens for multi-step sign-in and setup flows (`"oauth"`, `"device"`, and
 * `"setup"`), replacing database-backed pending sign-in tables on Cloudflare Workers.
 *
 * Each token is a compact versioned envelope (`"jive-cont-v1." + base64url(JSON)`) sealed under a domain-separated
 * HKDF-SHA-256 subkey (`"continuation-v1"`) derived from `CONNECTION_KEY`, with AES-256-GCM AAD bound to
 * `[purpose, organization, system, flow, method?]`. Tokens carry no plaintext metadata, enforce a hard 15-minute TTL
 * cap and 4 KiB state cap on both seal and open, and fail with fixed secret-free reason tags.
 */

export const CONTINUATION_TOKEN_VERSION = 1 as const;
export const CONTINUATION_TOKEN_PREFIX = "jive-cont-v1.";
export const CONTINUATION_SUBKEY_PURPOSE = "continuation-v1";
/** Hard upper bound on continuation token lifetime (15 minutes). */
export const MAX_CONTINUATION_TTL_MS = 900_000;
/** Maximum tolerated future clock skew for `issuedAt` (60 seconds). */
export const MAX_CONTINUATION_FUTURE_SKEW_MS = 60_000;
/** Maximum UTF-8 byte length of the serialized connector-specific `state` payload (4 KiB). */
export const MAX_CONTINUATION_STATE_BYTES = 4096;

/** Upper bound on total outer token length rejected before decoding or decryption. */
const MAX_CONTINUATION_TOKEN_CHARS = 32_768;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export const ContinuationFlowSchema = Schema.Literals(["oauth", "device", "setup"]);
export type ContinuationFlow = typeof ContinuationFlowSchema.Type;

export const ContinuationFailureSchema = Schema.Literals(["expired", "invalid", "unusable_key", "key_version_differs", "oversized"]);
export type ContinuationFailure = typeof ContinuationFailureSchema.Type;

const NonBlankStringSchema = Schema.String.check(Schema.makeFilter((value) => (value.trim().length > 0 ? true : "must be a non-empty string")));

const PositiveIntSchema = Schema.Number.check(
  Schema.makeFilter((value) => (Number.isSafeInteger(value) && value >= 1 ? true : "must be a positive safe integer")),
);

const EpochMsSchema = Schema.Number.check(
  Schema.makeFilter((value) => (Number.isSafeInteger(value) && value >= 0 ? true : "must be a non-negative safe integer")),
);

const ResourceTypeRefSchema = Schema.Struct({
  provider: NonBlankStringSchema,
  resourceType: NonBlankStringSchema,
});

const OuterEnvelopeSchema = Schema.Struct({
  v: Schema.Literal(CONTINUATION_TOKEN_VERSION),
  kv: PositiveIntSchema,
  s: NonBlankStringSchema,
});

const OuterEnvelopeJsonSchema = Schema.fromJsonString(OuterEnvelopeSchema);

const InnerPayloadSchema = Schema.Struct({
  v: Schema.Literal(CONTINUATION_TOKEN_VERSION),
  flowId: NonBlankStringSchema,
  organization: NonBlankStringSchema,
  system: NonBlankStringSchema,
  flow: ContinuationFlowSchema,
  maybeMethod: Schema.OptionFromOptionalKey(NonBlankStringSchema),
  resources: Schema.Array(ResourceTypeRefSchema),
  issuedAt: EpochMsSchema,
  expiresAt: EpochMsSchema,
  state: Schema.Unknown,
}).pipe(Schema.encodeKeys({ maybeMethod: "method" }));

const InnerPayloadJsonSchema = Schema.fromJsonString(InnerPayloadSchema);
const UnknownJsonStringSchema = Schema.fromJsonString(Schema.Unknown);

/** Scope that binds a continuation token via AES-GCM AAD so it cannot be replayed across orgs, systems, flows, or methods. */
export interface ContinuationBinding {
  readonly organization: string;
  readonly system: string;
  readonly flow: ContinuationFlow;
  readonly maybeMethod: Option.Option<string>;
}

/** Validated payload returned by opening a continuation token. */
export interface ContinuationPayload<State = unknown> extends ContinuationBinding {
  readonly v: typeof CONTINUATION_TOKEN_VERSION;
  readonly flowId: string;
  readonly resources: ReadonlyArray<ResourceTypeRef>;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly state: State;
}

/** Opaque continuation token and its public timing metadata returned on seal. */
export interface SealedContinuation {
  readonly token: string;
  readonly flowId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

/** Input to seal a stateless continuation token. */
export interface SealContinuationInput<State = unknown> extends ContinuationBinding {
  readonly maybeConnectionKey: Option.Option<string>;
  readonly resources: ReadonlyArray<ResourceTypeRef>;
  readonly maybeTtlMs: Option.Option<number>;
  readonly maybeFlowId: Option.Option<string>;
  readonly state: State;
}

/** Input to open and validate a stateless continuation token. */
export interface OpenContinuationInput extends ContinuationBinding {
  readonly maybeConnectionKey: Option.Option<string>;
  readonly token: string;
}

/** Any pure Effect Schema codec (zero runtime services) usable to validate connector-specific continuation `state`. */
export type ContinuationStateSchema = Schema.ConstraintCodec<unknown, unknown, never, never>;

/**
 * Computes the canonical AES-GCM AAD binding for a continuation token:
 * `JSON.stringify(["continuation-v1", organization, system, flow, method])` when a method is present, or
 * `JSON.stringify(["continuation-v1", organization, system, flow])` when absent.
 */
export const continuationAad = (binding: ContinuationBinding): string =>
  Option.match(binding.maybeMethod, {
    onNone: () => JSON.stringify([CONTINUATION_SUBKEY_PURPOSE, binding.organization, binding.system, binding.flow]),
    onSome: (method) => JSON.stringify([CONTINUATION_SUBKEY_PURPOSE, binding.organization, binding.system, binding.flow, method]),
  });

const sameMaybeMethod = Option.makeEquivalence<string>((a, b) => a === b);

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

const isValidBinding = (binding: ContinuationBinding): boolean =>
  binding.organization.trim().length > 0 &&
  binding.system.trim().length > 0 &&
  Option.match(binding.maybeMethod, { onNone: () => true, onSome: (method) => method.trim().length > 0 });

const mapSealingFailure = (failure: SealingFailure): ContinuationFailure => {
  switch (failure) {
    case "keyUnusable":
      return "unusable_key";
    case "keyVersionDiffers":
      return "key_version_differs";
    case "unreadable":
      return "invalid";
  }
};

function serializeBoundedState(rawState: unknown): Result.Result<unknown, "invalid" | "oversized"> {
  const jsonResult = Schema.encodeUnknownResult(UnknownJsonStringSchema)(rawState);
  if (Result.isFailure(jsonResult)) return Result.fail("invalid");
  if (utf8ByteLength(jsonResult.success) > MAX_CONTINUATION_STATE_BYTES) return Result.fail("oversized");
  const parsedResult = Schema.decodeUnknownResult(UnknownJsonStringSchema)(jsonResult.success);
  if (Result.isFailure(parsedResult)) return Result.fail("invalid");
  return Result.succeed(parsedResult.success);
}

async function sealWithSchema<StateSchema extends ContinuationStateSchema>(
  stateSchema: StateSchema,
  input: SealContinuationInput<StateSchema["Type"]>,
  now: () => number,
): Promise<Result.Result<SealedContinuation, ContinuationFailure>> {
  if (!isValidBinding(input)) return Result.fail("invalid");
  const issuedAt = now();
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) return Result.fail("invalid");
  const ttlMs = Option.getOrElse(input.maybeTtlMs, () => MAX_CONTINUATION_TTL_MS);
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_CONTINUATION_TTL_MS) return Result.fail("invalid");
  const expiresAt = issuedAt + ttlMs;
  if (!Number.isSafeInteger(expiresAt)) return Result.fail("invalid");
  const flowId = Option.getOrElse(input.maybeFlowId, () => crypto.randomUUID());
  if (flowId.trim().length === 0) return Result.fail("invalid");

  const encodedStateResult = Schema.encodeResult(stateSchema)(input.state);
  if (Result.isFailure(encodedStateResult)) return Result.fail("invalid");
  const boundedState = serializeBoundedState(encodedStateResult.success);
  if (Result.isFailure(boundedState)) return Result.fail(boundedState.failure);

  const payloadJsonResult = Schema.encodeResult(InnerPayloadJsonSchema)({
    v: CONTINUATION_TOKEN_VERSION,
    flowId,
    organization: input.organization,
    system: input.system,
    flow: input.flow,
    maybeMethod: input.maybeMethod,
    resources: input.resources,
    issuedAt,
    expiresAt,
    state: boundedState.success,
  });
  if (Result.isFailure(payloadJsonResult)) return Result.fail("invalid");

  const sealed = await sealWithSubkey(input.maybeConnectionKey, CONTINUATION_SUBKEY_PURPOSE, payloadJsonResult.success, continuationAad(input));
  if (typeof sealed === "string") return Result.fail(mapSealingFailure(sealed));

  const outerJsonResult = Schema.encodeResult(OuterEnvelopeJsonSchema)({
    v: CONTINUATION_TOKEN_VERSION,
    kv: sealed.keyVersion,
    s: sealed.sealed,
  });
  if (Result.isFailure(outerJsonResult)) return Result.fail("invalid");

  return Result.succeed({
    token: `${CONTINUATION_TOKEN_PREFIX}${Base64Url.encode(outerJsonResult.success)}`,
    flowId,
    issuedAt,
    expiresAt,
  });
}

async function openWithSchema<StateSchema extends ContinuationStateSchema>(
  stateSchema: StateSchema,
  input: OpenContinuationInput,
  now: () => number,
): Promise<Result.Result<ContinuationPayload<StateSchema["Type"]>, ContinuationFailure>> {
  if (!isValidBinding(input)) return Result.fail("invalid");
  const { token } = input;
  if (token.length === 0 || token.length > MAX_CONTINUATION_TOKEN_CHARS || !token.startsWith(CONTINUATION_TOKEN_PREFIX)) {
    return Result.fail("invalid");
  }
  const encodedOuter = token.slice(CONTINUATION_TOKEN_PREFIX.length);
  if (encodedOuter.length === 0 || !BASE64URL_PATTERN.test(encodedOuter)) return Result.fail("invalid");

  const outerTextResult = Base64Url.decodeString(encodedOuter);
  if (Result.isFailure(outerTextResult)) return Result.fail("invalid");
  const outerResult = Schema.decodeUnknownResult(OuterEnvelopeJsonSchema)(outerTextResult.success);
  if (Result.isFailure(outerResult)) return Result.fail("invalid");

  const opened = await openWithSubkey(
    input.maybeConnectionKey,
    CONTINUATION_SUBKEY_PURPOSE,
    { sealed: outerResult.success.s, keyVersion: outerResult.success.kv },
    continuationAad(input),
  );
  if (typeof opened === "string") return Result.fail(mapSealingFailure(opened));

  const payloadResult = Schema.decodeUnknownResult(InnerPayloadJsonSchema)(opened.plaintext);
  if (Result.isFailure(payloadResult)) return Result.fail("invalid");
  const payload = payloadResult.success;

  if (
    payload.organization !== input.organization ||
    payload.system !== input.system ||
    payload.flow !== input.flow ||
    !sameMaybeMethod(payload.maybeMethod, input.maybeMethod)
  ) {
    return Result.fail("invalid");
  }

  const currentNow = now();
  if (!Number.isFinite(currentNow) || currentNow < 0) return Result.fail("invalid");
  if (payload.expiresAt <= payload.issuedAt || payload.expiresAt - payload.issuedAt > MAX_CONTINUATION_TTL_MS) {
    return Result.fail("invalid");
  }
  if (payload.issuedAt > currentNow + MAX_CONTINUATION_FUTURE_SKEW_MS) return Result.fail("invalid");
  if (currentNow >= payload.expiresAt) return Result.fail("expired");

  const boundedState = serializeBoundedState(payload.state);
  if (Result.isFailure(boundedState)) return Result.fail(boundedState.failure);

  const decodedStateResult = Schema.decodeUnknownResult(stateSchema)(boundedState.success);
  if (Result.isFailure(decodedStateResult)) return Result.fail("invalid");

  return Result.succeed({
    v: payload.v,
    flowId: payload.flowId,
    organization: payload.organization,
    system: payload.system,
    flow: payload.flow,
    maybeMethod: payload.maybeMethod,
    resources: payload.resources,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    state: decodedStateResult.success,
  });
}

/**
 * Creates a typed stateless continuation token codec for one connector flow's state schema.
 * Accepts an injectable `defaultNow` clock (defaulting to `Date.now`) for deterministic expiry testing;
 * callers can also override `now` per call.
 */
export function createContinuationCodec<StateSchema extends ContinuationStateSchema>(stateSchema: StateSchema, defaultNow: () => number = Date.now) {
  return {
    sealContinuation: (
      input: SealContinuationInput<StateSchema["Type"]>,
      now: () => number = defaultNow,
    ): Promise<Result.Result<SealedContinuation, ContinuationFailure>> => sealWithSchema(stateSchema, input, now),
    openContinuation: (
      input: OpenContinuationInput,
      now: () => number = defaultNow,
    ): Promise<Result.Result<ContinuationPayload<StateSchema["Type"]>, ContinuationFailure>> => openWithSchema(stateSchema, input, now),
  };
}

const opaqueContinuationCodec = createContinuationCodec(Schema.Unknown);

/** Seals a continuation token with an opaque JSON state payload (validated <= 4096 UTF-8 bytes). */
export function sealContinuation(
  input: SealContinuationInput<unknown>,
  now: () => number = Date.now,
): Promise<Result.Result<SealedContinuation, ContinuationFailure>> {
  return opaqueContinuationCodec.sealContinuation(input, now);
}

/** Opens and validates a continuation token with an opaque JSON state payload. */
export function openContinuation(
  input: OpenContinuationInput,
  now: () => number = Date.now,
): Promise<Result.Result<ContinuationPayload<unknown>, ContinuationFailure>> {
  return opaqueContinuationCodec.openContinuation(input, now);
}
