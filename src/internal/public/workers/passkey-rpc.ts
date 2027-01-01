import { Effect, Option, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import type { PasskeySignerClient } from "../ports";
import type { SystemFailure } from "../system";

/**
 * Cloudflare Workers HTTP RPC adapter implementing {@link PasskeySignerClient} against an organization's
 * authenticated `POST /internal/connectors/passkey-sign` callback endpoint.
 *
 * The private passkey stays on the organization server; this adapter sends only the WebAuthn assertion signing input
 * encoded as base64url in a strict v1 JSON envelope authenticated via caller-provided request signing (`signRequest`,
 * designed to plug directly into `signGatewayRequest`), and strictly validates the returned 64-byte raw ECDSA P-256
 * signature without ever leaking tokens or upstream error bodies.
 */

type OptionalKeys<Fields extends object> = Schema.Struct<{
  readonly [Key in keyof Fields]: Schema.optionalKey<Schema.declare<Fields[Key]>>;
}>["Type"];

/** Wire protocol version for `POST /internal/connectors/passkey-sign`. */
export const PASSKEY_SIGN_PROTOCOL_VERSION = 1;

/** Organization callback path handling passkey assertion signing requests. */
export const PASSKEY_SIGN_CALLBACK_PATH = "/internal/connectors/passkey-sign";

/** Byte length of a raw IEEE P1363 ECDSA P-256 signature (`r || s`). */
export const RAW_P256_SIGNATURE_BYTES = 64;

const MAX_REFUSAL_REASON_LENGTH = 256;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHAR_PATTERN = /\p{Cc}+/gu;

/** Strict v1 JSON payload posted to `POST /internal/connectors/passkey-sign`. */
export const PasskeySignRpcRequestSchema = Schema.Struct({
  version: Schema.Literal(PASSKEY_SIGN_PROTOCOL_VERSION),
  requestId: Schema.NonEmptyString,
  connector: Schema.NonEmptyString,
  organization: Schema.NonEmptyString,
  rpId: Schema.NonEmptyString,
  connection: Schema.optionalKey(Schema.NonEmptyString),
  credentialId: Schema.optionalKey(Schema.NonEmptyString),
  signedBytesBase64Url: Schema.NonEmptyString,
});
export type PasskeySignRpcRequest = typeof PasskeySignRpcRequestSchema.Type;

/** Successful signed reply from `POST /internal/connectors/passkey-sign`. */
export const PasskeySignRpcSignedResponseSchema = Schema.Struct({
  status: Schema.Literal("signed"),
  credentialId: Schema.NonEmptyString,
  signatureBase64Url: Schema.NonEmptyString,
});

/** Explicit refusal reply from `POST /internal/connectors/passkey-sign`. */
export const PasskeySignRpcRefusedResponseSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.NonEmptyString,
});

/** Strict v1 response union decoded from `POST /internal/connectors/passkey-sign`. */
export const PasskeySignRpcResponseSchema = Schema.Union([PasskeySignRpcSignedResponseSchema, PasskeySignRpcRefusedResponseSchema]);
export type PasskeySignRpcResponse = typeof PasskeySignRpcResponseSchema.Type;

const decodePasskeySignResponse = Schema.decodeUnknownOption(PasskeySignRpcResponseSchema);

const parseUrl = Option.liftThrowable((raw: string) => new URL(raw));

/** Encodes bytes as unpadded canonical base64url. */
export const encodeBase64Url = (bytes: Uint8Array): string => Base64Url.encode(bytes);

/** Strictly decodes unpadded canonical base64url into an owned `Uint8Array<ArrayBuffer>`, or `Option.none()` if malformed. */
export const decodeBase64Url = (text: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (text.length === 0 || text.length % 4 === 1 || !BASE64URL_PATTERN.test(text)) {
    return Option.none();
  }
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    if (Base64Url.encode(bytes) !== text) return Option.none();
    return Option.some(bytes);
  } catch {
    return Option.none();
  }
};

const isLoopbackHost = (hostname: string): boolean => hostname === "127.0.0.1" || hostname === "localhost";

function resolvePasskeySignEndpoint(rawEndpoint: string, allowInsecureLoopback: boolean): Option.Option<{ readonly url: string; readonly path: string }> {
  const maybeParsed = parseUrl(rawEndpoint);
  if (Option.isNone(maybeParsed)) return Option.none();
  const parsed = maybeParsed.value;
  if (parsed.hostname.length === 0 || parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    return Option.none();
  }
  const protocolOk = parsed.protocol === "https:" || (allowInsecureLoopback && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!protocolOk) return Option.none();

  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  const pathname = trimmedPath.endsWith(PASSKEY_SIGN_CALLBACK_PATH) ? trimmedPath : `${trimmedPath}${PASSKEY_SIGN_CALLBACK_PATH}`;
  const target = new URL(parsed.origin);
  target.pathname = pathname;
  return Option.some({ url: target.toString(), path: target.pathname });
}

const systemFailure = (message: string): SystemFailure => ({
  _tag: "SystemFailure",
  message,
  maybeCode: Option.none(),
});

const sanitizeReason = (reason: string): string => reason.replace(CONTROL_CHAR_PATTERN, " ").trim().slice(0, MAX_REFUSAL_REASON_LENGTH);

/** Signing context passed to `signRequest` (ready to plug directly into `signGatewayRequest`). */
export interface PasskeySignRequestSigningInput {
  readonly organization: string;
  readonly method: "POST";
  readonly url: string;
  readonly path: string;
  readonly body: string;
}

/** Caller-provided hook returning authentication headers for `POST /internal/connectors/passkey-sign`. */
export type PasskeySignRequestSigner = (input: PasskeySignRequestSigningInput) => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;

/** Minimal `fetch` function signature for outbound HTTPS RPC calls. */
export type PasskeyRpcFetch = (input: string, init: RequestInit) => Promise<Response>;

/** Configuration for {@link createWorkerPasskeySignerClient}. */
export interface WorkerPasskeySignerClientOptions extends OptionalKeys<{
  /** Optional connection identifier included in the v1 JSON payload when scoped to a connection. */
  readonly connection: string;
  /** Custom request ID generator (defaults to `crypto.randomUUID`). */
  readonly createRequestId: () => string;
  /** Custom `fetch` implementation (defaults to `globalThis.fetch`). */
  readonly fetch: PasskeyRpcFetch;
  /** Permits `http://127.0.0.1` / `http://localhost` endpoints for local loopback tests only. Defaults to `false`. */
  readonly allowInsecureLoopback: boolean;
}> {
  /** Connector slug (e.g. `"npm"`, `"github"`) included in the v1 JSON payload. */
  readonly connector: string;
  /** Resolves the organization's HTTPS callback base URL (or full `/internal/connectors/passkey-sign` URL). */
  readonly resolveEndpoint: (organization: string) => Option.Option<string> | Promise<Option.Option<string>>;
  /** Signs the outbound `POST /internal/connectors/passkey-sign` request with gateway->org mutual auth headers. */
  readonly signRequest: PasskeySignRequestSigner;
  /** Sync or async predicate from the organization mapping/projection state indicating passkey signer readiness. */
  readonly isConfigured: (organization: string) => boolean | Promise<boolean>;
}

/**
 * Creates a Cloudflare Workers {@link PasskeySignerClient} backed by authenticated HTTPS RPC to the organization's
 * `POST /internal/connectors/passkey-sign` endpoint.
 */
export function createWorkerPasskeySignerClient(options: WorkerPasskeySignerClientOptions): PasskeySignerClient {
  const maybeConnection = Option.fromUndefinedOr(options.connection);
  const createRequestId = Option.getOrElse(Option.fromUndefinedOr(options.createRequestId), () => () => crypto.randomUUID());
  const fetchFn: PasskeyRpcFetch = Option.getOrElse(Option.fromUndefinedOr(options.fetch), () => (input, init) => globalThis.fetch(input, init));
  const allowInsecureLoopback = Option.getOrElse(Option.fromUndefinedOr(options.allowInsecureLoopback), () => false);

  return {
    isConfigured: async (organization) => Boolean(await options.isConfigured(organization)),

    sign: (request) =>
      Effect.gen(function* () {
        if (options.connector.trim().length === 0 || request.organization.trim().length === 0 || request.rpId.trim().length === 0) {
          return yield* Effect.fail(systemFailure("the passkey signing request is invalid"));
        }

        const maybeRawEndpoint = yield* Effect.tryPromise({
          try: () => Promise.resolve().then(() => options.resolveEndpoint(request.organization)),
          catch: () => systemFailure("the organization's passkey signer endpoint couldn't be resolved"),
        });
        if (Option.isNone(maybeRawEndpoint)) {
          return yield* Effect.fail(systemFailure("the organization's passkey signer endpoint isn't configured"));
        }

        const maybeTarget = resolvePasskeySignEndpoint(maybeRawEndpoint.value, allowInsecureLoopback);
        if (Option.isNone(maybeTarget)) {
          return yield* Effect.fail(systemFailure("the organization's passkey signer endpoint URL is invalid"));
        }
        const target = maybeTarget.value;

        const signedBytesBase64Url = encodeBase64Url(new Uint8Array(request.signedBytes));
        if (signedBytesBase64Url.length === 0) {
          return yield* Effect.fail(systemFailure("the passkey signing payload is empty"));
        }

        const payload: PasskeySignRpcRequest = {
          version: PASSKEY_SIGN_PROTOCOL_VERSION,
          requestId: createRequestId(),
          connector: options.connector,
          organization: request.organization,
          rpId: request.rpId,
          ...Option.match(maybeConnection, { onNone: () => ({}), onSome: (connection) => ({ connection }) }),
          ...Option.match(request.maybeCredentialId, { onNone: () => ({}), onSome: (credentialId) => ({ credentialId }) }),
          signedBytesBase64Url,
        };
        const body = JSON.stringify(payload);

        const signingInput: PasskeySignRequestSigningInput = {
          organization: request.organization,
          method: "POST",
          url: target.url,
          path: target.path,
          body,
        };
        const signedHeaders = yield* Effect.tryPromise({
          try: () => Promise.resolve().then(() => options.signRequest(signingInput)),
          catch: () => systemFailure(`the passkey signing request for ${request.rpId} couldn't be authenticated`),
        });

        const headers = new Headers();
        headers.set("content-type", "application/json");
        headers.set("accept", "application/json");
        for (const [name, value] of Object.entries(signedHeaders)) {
          headers.set(name, value);
        }

        const response = yield* Effect.tryPromise({
          try: () => fetchFn(target.url, { method: "POST", headers, body }),
          catch: () => systemFailure(`the organization's passkey signer for ${request.rpId} couldn't be reached`),
        });

        if (!response.ok) {
          const maybeBody = Option.fromNullOr(response.body);
          if (Option.isSome(maybeBody)) {
            yield* Effect.promise(() => maybeBody.value.cancel().catch(() => {}));
          }
          return yield* Effect.fail(systemFailure(`the organization's passkey signer for ${request.rpId} returned HTTP ${response.status}`));
        }

        const rawJson: unknown = yield* Effect.tryPromise({
          try: () => response.json(),
          catch: () => systemFailure(`the organization's passkey signer for ${request.rpId} returned malformed JSON`),
        });

        const maybeDecoded = decodePasskeySignResponse(rawJson);
        if (Option.isNone(maybeDecoded)) {
          return yield* Effect.fail(systemFailure(`the organization's passkey signer for ${request.rpId} returned an invalid response`));
        }

        const decoded = maybeDecoded.value;
        if (decoded.status === "refused") {
          const reason = sanitizeReason(decoded.reason);
          const detail = reason.length > 0 ? `: ${reason}` : "";
          return yield* Effect.fail(systemFailure(`the organization's passkey signer refused signing for ${request.rpId}${detail}`));
        }

        const maybeSignatureBytes = decodeBase64Url(decoded.signatureBase64Url);
        if (Option.isNone(maybeSignatureBytes) || maybeSignatureBytes.value.byteLength !== RAW_P256_SIGNATURE_BYTES) {
          return yield* Effect.fail(systemFailure(`the organization's passkey signer for ${request.rpId} gave no 64-byte P-256 signature`));
        }

        return {
          credentialId: decoded.credentialId,
          signature: maybeSignatureBytes.value.buffer,
        };
      }),
  };
}
