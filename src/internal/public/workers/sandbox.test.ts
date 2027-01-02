import { describe, expect, test } from "bun:test";
import { Effect, Option, Record, Result, Schema } from "effect";
import { refusedBecause } from "../answers";
import { signInExpired, type SystemCredential } from "../system";
import {
  assertZeroBindingEnv,
  containsSandboxSecret,
  createSandboxFetchHandler,
  decodeSandboxContinuationResponse,
  decodeSandboxEventsReceiveResponse,
  decodeSandboxInvokeResponse,
  decodeSandboxRefreshResponse,
  defineSandboxConnector,
  isZeroBindingEnv,
  SANDBOX_CONTINUATION_PATH,
  SANDBOX_EVENTS_RECEIVE_PATH,
  SANDBOX_EVENTS_RECEIVE_POLICY,
  SANDBOX_INVOKE_PATH,
  SANDBOX_REFRESH_PATH,
  type SandboxCredentialInput,
} from "./sandbox";

const EMPTY_ENV: Readonly<Record<string, unknown>> = {};
const ACCESS_TOKEN = "gho_sandbox_super_secret_access_token_987654";
const REFRESH_TOKEN = "ghr_sandbox_super_secret_refresh_token_123456";
const WEBHOOK_SECRET = "whsec_sandbox_hmac_secret_abcdef0123456789";
const CONTINUATION_TOKEN = "jive-cont-v1.eyJ2IjoxLCJrdiI6MSwicyI6InNlY3JldCJ9";
const NEXT_CONTINUATION_TOKEN = "jive-cont-v1.eyJ2IjoxLCJrdiI6MSwicyI6InJvdGF0ZWQifQ";

interface TestToken {
  readonly accessToken: string;
  readonly refreshToken: string;
}

const parseJsonUnknown = (text: string): unknown => JSON.parse(text);
const TestTokenSchema = Schema.Struct({ accessToken: Schema.String, refreshToken: Schema.String });
const decodeTestToken = Schema.decodeUnknownSync(TestTokenSchema);
const decodeRecordUnknown = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));

const parseTestToken = (credential: SandboxCredentialInput): TestToken =>
  decodeTestToken(typeof credential === "string" ? parseJsonUnknown(credential) : credential);

const readString = (record: Readonly<Record<string, unknown>>, key: string, fallback: string): string => {
  const maybeValue = Option.filter(Record.get(record, key), (value): value is string => typeof value === "string");
  return Option.getOrElse(maybeValue, () => fallback);
};

const hmacSha256Hex = async (secret: string, body: string): Promise<string> => {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const constantTimeEqual = (left: string, right: string): boolean => {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
};

const postJson = (path: string, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): Request =>
  new Request(`https://sandbox.internal${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });

const buildSampleConnector = () => {
  const observedInvocations: Array<string> = [];

  const connector = defineSandboxConnector<TestToken>({
    connector: "github",
    allowedHosts: ["api.github.com", "*.github.com"],
    readiness: { version: "0.42.0", connector: "github" },
    refusals: {
      rate_limited: "upstream rate limit exceeded",
      invalid_grant: "refresh grant was rejected by upstream",
      invalid_code: "authorization code expired",
    },
    tokenOf: parseTestToken,
    secretsOf: (token) => [token.accessToken, token.refreshToken],
    invoke: ({ token, operation, args }) => {
      observedInvocations.push(operation);
      if (operation === "repository.get") {
        const id = readString(args, "id", "");
        return Effect.succeed({ id, fullName: id, tokenLength: token.accessToken.length });
      }
      if (operation === "repository.void") {
        return Effect.void;
      }
      if (operation === "repository.expired") {
        return Effect.fail(signInExpired);
      }
      if (operation === "repository.failSafe") {
        return Effect.fail({ _tag: "SystemFailure", message: "repository not found", maybeCode: Option.none() });
      }
      if (operation === "repository.failLeak") {
        return Effect.fail({ _tag: "SystemFailure", message: `auth failed for ${token.accessToken}`, maybeCode: Option.none() });
      }
      if (operation === "repository.throwLeak") {
        throw new Error(`uncaught ${token.refreshToken}`);
      }
      if (operation === "repository.returnLeakValue") {
        return Effect.succeed({ nested: { leaked: `bearer ${token.accessToken}` } });
      }
      if (operation === "repository.returnLeakKey") {
        return Effect.succeed({ [token.refreshToken]: "oops" });
      }
      if (operation === "repository.returnLeakToJson") {
        return Effect.succeed({ toJSON: () => ({ secret: token.accessToken }) });
      }
      if (operation === "repository.returnBytes") {
        return Effect.succeed({ raw: new Uint8Array([1, 2, 3]) });
      }
      if (operation === "repository.returnRefusedLeak") {
        return Effect.succeed(refusedBecause(`cannot proceed with ${token.accessToken}`));
      }
      return Effect.succeed(refusedBecause(`unsupported operation "${operation}"`));
    },
    refresh: ({ token }) => {
      if (token.refreshToken === "expired-refresh-token") {
        return Effect.fail(signInExpired);
      }
      if (token.refreshToken === "rate-limited-token") {
        return Effect.fail({
          _tag: "SystemFailure",
          message: `upstream leaked ${token.accessToken} and brand_new_token_xyz`,
          maybeCode: Option.some("rate_limited"),
        });
      }
      if (token.refreshToken === "undeclared-error-token") {
        return Effect.fail({
          _tag: "SystemFailure",
          message: `upstream leaked ${token.accessToken}`,
          maybeCode: Option.some("unknown_code"),
        });
      }
      if (token.refreshToken === "throw-token") {
        throw new Error(`refresh blew up with ${token.refreshToken}`);
      }
      if (token.refreshToken === "blank-blob-token") {
        const invalid: SystemCredential = { blob: "   ", maybeExpiresAt: Option.none(), refreshable: true };
        return Effect.succeed(invalid);
      }
      const refreshed: SystemCredential = {
        blob: JSON.stringify({ accessToken: "gho_refreshed_access_token", refreshToken: "ghr_refreshed_refresh_token" }),
        maybeExpiresAt: Option.some(1_800_000_000_000),
        refreshable: true,
      };
      return Effect.succeed(refreshed);
    },
    receiveEvents: ({ rawBody, headers, webhookSecret }) =>
      Effect.tryPromise({
        try: async () => {
          const maybeSignature = Record.get(headers, "x-hub-signature-256");
          const expected = `sha256=${await hmacSha256Hex(webhookSecret, rawBody)}`;
          if (Option.isNone(maybeSignature) || !constantTimeEqual(maybeSignature.value, expected)) {
            return refusedBecause("invalid webhook signature");
          }
          const payload = decodeRecordUnknown(parseJsonUnknown(rawBody));
          const mode = readString(payload, "mode", "event");
          if (mode === "ignore") {
            return { status: "ignored" as const, reason: "ping delivery ignored" };
          }
          if (mode === "leak-event") {
            return {
              status: "received" as const,
              events: [
                {
                  provider: "git-host",
                  resourceType: "repository",
                  instance: "acme/site",
                  eventType: "push",
                  eventId: "evt-leak",
                  occurredAt: 1_767_120_000_000,
                  payload: { leakedSecret: webhookSecret },
                },
              ],
            };
          }
          if (mode === "leak-ignored") {
            return { status: "ignored" as const, reason: `ignored for ${webhookSecret}` };
          }
          if (mode === "attempt-outbound-fetch") {
            await fetch("https://api.github.com/meta");
            return { status: "ignored" as const, reason: "unexpectedly fetched" };
          }
          return {
            status: "received" as const,
            events: [
              {
                provider: "git-host",
                resourceType: "repository",
                instance: "acme/site",
                eventType: "push",
                eventId: "evt-1",
                occurredAt: 1_767_120_000_000,
                payload: { ref: "refs/heads/main" },
              },
            ],
          };
        },
        catch: (error) => ({
          _tag: "SystemFailure" as const,
          message: error instanceof Error ? `${error.message} (${webhookSecret})` : "webhook verification failed",
          maybeCode: Option.none(),
        }),
      }),
    continueFlow: ({ maybeContinuationToken, input }) => {
      const action = readString(input, "action", "start");
      if (Option.isNone(maybeContinuationToken) && action === "start") {
        return Effect.succeed({
          status: "continue" as const,
          continuationToken: CONTINUATION_TOKEN,
          output: { verificationUrl: "https://github.com/login/device", userCode: "ABCD-1234" },
        });
      }
      if (action === "rotate") {
        return Effect.succeed({
          status: "continue" as const,
          continuationToken: NEXT_CONTINUATION_TOKEN,
          output: { pollAfterMs: 5000 },
        });
      }
      if (action === "complete") {
        return Effect.succeed({
          status: "completed" as const,
          output: { account: { id: "123", name: "octocat" } },
          maybeCredential: Option.some({
            blob: JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN }),
            maybeExpiresAt: Option.some(1_800_000_000_000),
            refreshable: true,
          }),
        });
      }
      if (action === "leak-token") {
        return Effect.succeed({
          status: "continue" as const,
          continuationToken: NEXT_CONTINUATION_TOKEN,
          output: { debug: Option.getOrElse(maybeContinuationToken, () => NEXT_CONTINUATION_TOKEN) },
        });
      }
      if (action === "leak-issued-credential") {
        return Effect.succeed({
          status: "completed" as const,
          output: { leakedAccessToken: ACCESS_TOKEN },
          maybeCredential: Option.some({
            blob: JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN }),
            maybeExpiresAt: Option.none(),
            refreshable: false,
          }),
        });
      }
      if (action === "fail-declared") {
        return Effect.fail({
          _tag: "SystemFailure",
          message: `oauth code failed with ${Option.getOrElse(maybeContinuationToken, () => "")}`,
          maybeCode: Option.some("invalid_code"),
        });
      }
      return Effect.succeed(refusedBecause("unknown continuation action"));
    },
  });

  return { connector, observedInvocations };
};

describe("zero-binding Dynamic Worker sandbox connector contract", () => {
  test("enforces strictly zero bindings (env: {}) and rejects any DB/KV/R2/DO/secret/symbol binding", async () => {
    expect(isZeroBindingEnv({})).toBe(true);
    expect(isZeroBindingEnv(Object.freeze({}))).toBe(true);
    expect(Result.isSuccess(assertZeroBindingEnv({}))).toBe(true);

    const symBinding = { [Symbol("secret")]: "value" };
    for (const badEnv of [
      { SECRETS_DB: {} },
      { KV: {} },
      { R2: {} },
      { REFRESH_LOCK: {} },
      { CONNECTION_KEY: "1:secret" },
      symBinding,
      [],
      "not-an-object",
      42,
      parseJsonUnknown("null"),
    ]) {
      expect(isZeroBindingEnv(badEnv)).toBe(false);
      expect(Result.isFailure(assertZeroBindingEnv(badEnv))).toBe(true);
    }

    const { connector, observedInvocations } = buildSampleConnector();
    const handler = createSandboxFetchHandler(connector);
    const credential = JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN });

    const envWithBindings: Readonly<Record<string, unknown>> = {
      SECRETS_DB: { name: "private-d1" },
      CONNECTION_KEY: "super-secret-master-key",
    };

    const res = await handler(postJson(SANDBOX_INVOKE_PATH, { credential, operation: "repository.get", args: { id: "acme/site" } }), envWithBindings);
    expect(res.status).toBe(500);
    const rawText = await res.text();
    expect(rawText).not.toContain("SECRETS_DB");
    expect(rawText).not.toContain("CONNECTION_KEY");
    expect(rawText).not.toContain("super-secret-master-key");
    expect(decodeSandboxInvokeResponse(parseJsonUnknown(rawText))).toEqual({
      status: "error",
      code: "bindings_forbidden",
      message: "Sandbox connector requires zero runtime bindings (env: {})",
      retryable: false,
    });
    expect(observedInvocations).toEqual([]);

    const directRefresh = await connector.refresh({ credential }, envWithBindings);
    expect(directRefresh).toEqual({
      status: "error",
      code: "bindings_forbidden",
      message: "Sandbox connector requires zero runtime bindings (env: {})",
      retryable: false,
    });
    const directEvents = await connector.receiveEvents({ rawBody: "{}", headers: {}, webhookSecret: WEBHOOK_SECRET }, envWithBindings);
    expect(directEvents.status).toBe("error");
    const directCont = await connector.continueFlow({ maybeContinuationToken: Option.none(), input: {} }, envWithBindings);
    expect(directCont.status).toBe("error");
  });

  test("executes /invoke under env: {} with { credential, operation, args } and scrubs every secret-leak vector", async () => {
    const { connector } = buildSampleConnector();
    const handler = createSandboxFetchHandler(connector);
    const credential = JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN });

    const okRes = await handler(postJson(SANDBOX_INVOKE_PATH, { credential, operation: "repository.get", args: { id: "acme/site" } }), EMPTY_ENV);
    expect(okRes.status).toBe(200);
    expect(Option.fromNullOr(okRes.headers.get("cache-control"))).toEqual(Option.some("no-store"));
    expect(decodeSandboxInvokeResponse(await okRes.json())).toEqual({
      status: "ok",
      result: { id: "acme/site", fullName: "acme/site", tokenLength: ACCESS_TOKEN.length },
    });

    // Structured object credentials work identically.
    const objReq = postJson(SANDBOX_INVOKE_PATH, {
      credential: { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN },
      operation: "repository.get",
      args: { id: "acme/app" },
    });
    const objRes = await handler(objReq, EMPTY_ENV);
    expect(objRes.status).toBe(200);
    expect(decodeSandboxInvokeResponse(await objRes.json())).toEqual({
      status: "ok",
      result: { id: "acme/app", fullName: "acme/app", tokenLength: ACCESS_TOKEN.length },
    });

    // Void operation serializes cleanly as JSON null result.
    const voidRes = await handler(postJson(SANDBOX_INVOKE_PATH, { credential, operation: "repository.void", args: {} }), EMPTY_ENV);
    expect(decodeSandboxInvokeResponse(await voidRes.json())).toEqual({ status: "ok", result: parseJsonUnknown("null") });

    // SignInExpired produces structured sign_in_expired for the trusted Gateway to CAS-mark in D1.
    const expiredRes = await handler(postJson(SANDBOX_INVOKE_PATH, { credential, operation: "repository.expired", args: {} }), EMPTY_ENV);
    expect(decodeSandboxInvokeResponse(await expiredRes.json())).toEqual({
      status: "sign_in_expired",
      reason: "invoking repository.expired failed: the account's sign-in is no longer accepted; sign in again",
    });

    // Safe SystemFailure message passes through unchanged.
    const safeFailRes = await handler(postJson(SANDBOX_INVOKE_PATH, { credential, operation: "repository.failSafe", args: {} }), EMPTY_ENV);
    expect(decodeSandboxInvokeResponse(await safeFailRes.json())).toEqual({
      status: "refused",
      reason: "repository not found",
    });

    // Every secret-leak vector is refused with zero secret material in the HTTP response body.
    for (const leakOperation of [
      "repository.failLeak",
      "repository.throwLeak",
      "repository.returnLeakValue",
      "repository.returnLeakKey",
      "repository.returnLeakToJson",
      "repository.returnBytes",
      "repository.returnRefusedLeak",
    ]) {
      const leakRes = await handler(postJson(SANDBOX_INVOKE_PATH, { credential, operation: leakOperation, args: {} }), EMPTY_ENV);
      expect(leakRes.status).toBe(200);
      const rawText = await leakRes.text();
      expect(rawText).not.toContain(ACCESS_TOKEN);
      expect(rawText).not.toContain(REFRESH_TOKEN);
      const decoded = decodeSandboxInvokeResponse(parseJsonUnknown(rawText));
      expect({ leakOperation, status: decoded.status }).toEqual({ leakOperation, status: "refused" });
    }

    // Excess properties (e.g. smuggling extra bindings/context) are rejected fail-closed.
    const excessRes = await handler(postJson(SANDBOX_INVOKE_PATH, { credential, operation: "repository.get", args: {}, env: {}, db: "forbidden" }), EMPTY_ENV);
    expect(excessRes.status).toBe(400);
    const excessBody = await excessRes.text();
    expect(excessBody).not.toContain(ACCESS_TOKEN);
    expect(decodeSandboxInvokeResponse(parseJsonUnknown(excessBody)).status).toBe("error");
  });

  test("executes pure /refresh under env: {} with { credential } and declared-only error words", async () => {
    const { connector } = buildSampleConnector();
    const handler = createSandboxFetchHandler(connector);

    const validCredential = JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN });
    const okRes = await handler(postJson(SANDBOX_REFRESH_PATH, { credential: validCredential }), EMPTY_ENV);
    expect(okRes.status).toBe(200);
    expect(decodeSandboxRefreshResponse(await okRes.json())).toEqual({
      status: "refreshed",
      credential: {
        blob: JSON.stringify({ accessToken: "gho_refreshed_access_token", refreshToken: "ghr_refreshed_refresh_token" }),
        maybeExpiresAt: Option.some(1_800_000_000_000),
        refreshable: true,
      },
    });

    const expiredCredential = JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: "expired-refresh-token" });
    const expiredRes = await handler(postJson(SANDBOX_REFRESH_PATH, { credential: expiredCredential }), EMPTY_ENV);
    expect(decodeSandboxRefreshResponse(await expiredRes.json())).toEqual({
      status: "sign_in_expired",
      reason: "refreshing the credential failed: the account's sign-in is no longer accepted; sign in again",
    });

    // Declared refusal code maps to static text, never leaking raw upstream error message.
    const rateLimitedCredential = JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: "rate-limited-token" });
    const rateLimitedRes = await handler(postJson(SANDBOX_REFRESH_PATH, { credential: rateLimitedCredential }), EMPTY_ENV);
    const rateLimitedText = await rateLimitedRes.text();
    expect(rateLimitedText).not.toContain(ACCESS_TOKEN);
    expect(rateLimitedText).not.toContain("brand_new_token_xyz");
    expect(decodeSandboxRefreshResponse(parseJsonUnknown(rateLimitedText))).toEqual({
      status: "refused",
      reason: "refreshing the credential failed: upstream rate limit exceeded",
    });

    // Undeclared refusal code or thrown error collapses to fixed words without leaking anything.
    for (const badRefreshToken of ["undeclared-error-token", "throw-token"]) {
      const cred = JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: badRefreshToken });
      const res = await handler(postJson(SANDBOX_REFRESH_PATH, { credential: cred }), EMPTY_ENV);
      const text = await res.text();
      expect(text).not.toContain(ACCESS_TOKEN);
      expect(text).not.toContain(badRefreshToken);
      expect(decodeSandboxRefreshResponse(parseJsonUnknown(text))).toEqual({
        status: "refused",
        reason: "refreshing the credential failed",
      });
    }

    // Blank refreshed blob is refused.
    const blankCred = JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: "blank-blob-token" });
    const blankRes = await handler(postJson(SANDBOX_REFRESH_PATH, { credential: blankCred }), EMPTY_ENV);
    expect(decodeSandboxRefreshResponse(await blankRes.json())).toEqual({
      status: "refused",
      reason: "refreshing the credential gave an answer that can't be returned",
    });

    // Connector without refresh handler refuses cleanly.
    const noRefresh = defineSandboxConnector<string>({
      connector: "minimal",
      tokenOf: (cred) => (typeof cred === "string" ? cred : ""),
      secretsOf: (token) => [token],
      invoke: () => Effect.succeed({ ok: true }),
    });
    expect(await noRefresh.refresh({ credential: "tok_123" }, EMPTY_ENV)).toEqual({
      status: "refused",
      reason: "minimal does not support credential refresh",
    });
  });

  test("executes pure offline /events/receive under env: {} with subRequests: 0 and globalOutbound disabled", async () => {
    expect(SANDBOX_EVENTS_RECEIVE_POLICY).toEqual({ subRequests: 0, allowOutbound: false });

    const { connector } = buildSampleConnector();
    const handler = createSandboxFetchHandler(connector);

    // Simulate Cloudflare Dynamic Worker `globalOutbound: null` / `subRequests: 0` by forbidding fetch.
    const originalFetch = globalThis.fetch;
    let outboundCalls = 0;
    globalThis.fetch = Object.assign(async (..._args: Parameters<typeof fetch>): Promise<Response> => {
      outboundCalls += 1;
      throw new Error("globalOutbound is disabled (subRequests: 0)");
    }, originalFetch);

    try {
      const validBody = JSON.stringify({ mode: "event", ref: "refs/heads/main" });
      const validSig = `sha256=${await hmacSha256Hex(WEBHOOK_SECRET, validBody)}`;
      const okReq = postJson(SANDBOX_EVENTS_RECEIVE_PATH, {
        rawBody: validBody,
        headers: { "x-hub-signature-256": validSig },
        webhookSecret: WEBHOOK_SECRET,
      });
      const okRes = await handler(okReq, EMPTY_ENV);
      expect(okRes.status).toBe(200);
      expect(outboundCalls).toBe(0);
      expect(decodeSandboxEventsReceiveResponse(await okRes.json())).toEqual({
        status: "received",
        events: [
          {
            provider: "git-host",
            resourceType: "repository",
            instance: "acme/site",
            eventType: "push",
            eventId: "evt-1",
            occurredAt: 1_767_120_000_000,
            payload: { ref: "refs/heads/main" },
          },
        ],
      });

      // Ignored delivery returns structured ignored without outbound traffic.
      const ignoreBody = JSON.stringify({ mode: "ignore" });
      const ignoreSig = `sha256=${await hmacSha256Hex(WEBHOOK_SECRET, ignoreBody)}`;
      const ignoreReq = postJson(SANDBOX_EVENTS_RECEIVE_PATH, {
        rawBody: ignoreBody,
        headers: { "x-hub-signature-256": ignoreSig },
        webhookSecret: WEBHOOK_SECRET,
      });
      const ignoreRes = await handler(ignoreReq, EMPTY_ENV);
      expect(decodeSandboxEventsReceiveResponse(await ignoreRes.json())).toEqual({
        status: "ignored",
        reason: "ping delivery ignored",
      });
      expect(outboundCalls).toBe(0);

      // Invalid signature is refused cleanly.
      const badSigReq = postJson(SANDBOX_EVENTS_RECEIVE_PATH, {
        rawBody: validBody,
        headers: { "x-hub-signature-256": "sha256=deadbeef" },
        webhookSecret: WEBHOOK_SECRET,
      });
      const badSigRes = await handler(badSigReq, EMPTY_ENV);
      expect(decodeSandboxEventsReceiveResponse(await badSigRes.json())).toEqual({
        status: "refused",
        reason: "invalid webhook signature",
      });

      // Secret leaks in received event payload or ignored reason are refused and scrubbed.
      for (const leakMode of ["leak-event", "leak-ignored"]) {
        const leakBody = JSON.stringify({ mode: leakMode });
        const leakSig = `sha256=${await hmacSha256Hex(WEBHOOK_SECRET, leakBody)}`;
        const leakReq = postJson(SANDBOX_EVENTS_RECEIVE_PATH, {
          rawBody: leakBody,
          headers: { "x-hub-signature-256": leakSig },
          webhookSecret: WEBHOOK_SECRET,
        });
        const leakRes = await handler(leakReq, EMPTY_ENV);
        const rawText = await leakRes.text();
        expect(rawText).not.toContain(WEBHOOK_SECRET);
        expect(decodeSandboxEventsReceiveResponse(parseJsonUnknown(rawText))).toEqual({
          status: "refused",
          reason: "receiving webhook events gave an answer that can't be returned",
        });
      }

      // If a buggy handler attempts outbound fetch while offline, failure is caught and webhookSecret is scrubbed.
      const fetchBody = JSON.stringify({ mode: "attempt-outbound-fetch" });
      const fetchSig = `sha256=${await hmacSha256Hex(WEBHOOK_SECRET, fetchBody)}`;
      const fetchReq = postJson(SANDBOX_EVENTS_RECEIVE_PATH, {
        rawBody: fetchBody,
        headers: { "x-hub-signature-256": fetchSig },
        webhookSecret: WEBHOOK_SECRET,
      });
      const fetchRes = await handler(fetchReq, EMPTY_ENV);
      const fetchText = await fetchRes.text();
      expect(outboundCalls).toBe(1);
      expect(fetchText).not.toContain(WEBHOOK_SECRET);
      expect(decodeSandboxEventsReceiveResponse(parseJsonUnknown(fetchText))).toEqual({
        status: "refused",
        reason: "receiving webhook events failed",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("executes stateless /continuation flows under env: {} and scrubs continuationToken and newly issued credentials", async () => {
    const { connector } = buildSampleConnector();
    const handler = createSandboxFetchHandler(connector);

    const startRes = await handler(postJson(SANDBOX_CONTINUATION_PATH, { input: { action: "start" } }), EMPTY_ENV);
    expect(startRes.status).toBe(200);
    expect(decodeSandboxContinuationResponse(await startRes.json())).toEqual({
      status: "continue",
      continuationToken: CONTINUATION_TOKEN,
      output: { verificationUrl: "https://github.com/login/device", userCode: "ABCD-1234" },
    });

    const rotateRes = await handler(postJson(SANDBOX_CONTINUATION_PATH, { continuationToken: CONTINUATION_TOKEN, input: { action: "rotate" } }), EMPTY_ENV);
    expect(decodeSandboxContinuationResponse(await rotateRes.json())).toEqual({
      status: "continue",
      continuationToken: NEXT_CONTINUATION_TOKEN,
      output: { pollAfterMs: 5000 },
    });

    const completeReq = postJson(SANDBOX_CONTINUATION_PATH, { continuationToken: NEXT_CONTINUATION_TOKEN, input: { action: "complete" } });
    const completeRes = await handler(completeReq, EMPTY_ENV);
    expect(decodeSandboxContinuationResponse(await completeRes.json())).toEqual({
      status: "completed",
      output: { account: { id: "123", name: "octocat" } },
      maybeCredential: Option.some({
        blob: JSON.stringify({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN }),
        maybeExpiresAt: Option.some(1_800_000_000_000),
        refreshable: true,
      }),
    });

    // Leaking incoming continuationToken or newly issued credential into public output is refused.
    const leakTokenReq = postJson(SANDBOX_CONTINUATION_PATH, { continuationToken: CONTINUATION_TOKEN, input: { action: "leak-token" } });
    const leakTokenRes = await handler(leakTokenReq, EMPTY_ENV);
    const leakTokenText = await leakTokenRes.text();
    expect(leakTokenText).not.toContain(CONTINUATION_TOKEN);
    expect(leakTokenText).not.toContain(NEXT_CONTINUATION_TOKEN);
    expect(decodeSandboxContinuationResponse(parseJsonUnknown(leakTokenText))).toEqual({
      status: "refused",
      reason: "continuing sign-in gave an answer that can't be returned",
    });

    const leakCredReq = postJson(SANDBOX_CONTINUATION_PATH, { continuationToken: CONTINUATION_TOKEN, input: { action: "leak-issued-credential" } });
    const leakCredRes = await handler(leakCredReq, EMPTY_ENV);
    const leakCredText = await leakCredRes.text();
    expect(leakCredText).not.toContain(ACCESS_TOKEN);
    expect(decodeSandboxContinuationResponse(parseJsonUnknown(leakCredText))).toEqual({
      status: "refused",
      reason: "continuing sign-in gave an answer that can't be returned",
    });

    // Declared failure returns static refusal words without leaking continuationToken.
    const failDeclaredReq = postJson(SANDBOX_CONTINUATION_PATH, { continuationToken: CONTINUATION_TOKEN, input: { action: "fail-declared" } });
    const failDeclaredRes = await handler(failDeclaredReq, EMPTY_ENV);
    const failDeclaredText = await failDeclaredRes.text();
    expect(failDeclaredText).not.toContain(CONTINUATION_TOKEN);
    expect(decodeSandboxContinuationResponse(parseJsonUnknown(failDeclaredText))).toEqual({
      status: "refused",
      reason: "continuing sign-in failed: authorization code expired",
    });
  });

  test("serves readiness probe, enforces HTTP protocol guards, and validates definition metadata eagerly", async () => {
    const { connector } = buildSampleConnector();
    expect(connector.allowedHosts).toEqual(["api.github.com", "*.github.com"]);
    expect(containsSandboxSecret({ a: ACCESS_TOKEN }, [ACCESS_TOKEN])).toBe(true);
    expect(containsSandboxSecret({ a: "public" }, [ACCESS_TOKEN])).toBe(false);

    const handler = createSandboxFetchHandler(connector, { maxBodyBytes: 256, maxWebhookBodyBytes: 512 });

    const readyGet = await handler(new Request("https://sandbox.internal/readiness", { method: "GET" }), EMPTY_ENV);
    expect(readyGet.status).toBe(200);
    expect(await readyGet.json()).toEqual({ ok: true, version: "0.42.0", connector: "github" });

    const readyBadMethod = await handler(new Request("https://sandbox.internal/readiness", { method: "DELETE" }), EMPTY_ENV);
    expect(readyBadMethod.status).toBe(405);
    expect(Option.fromNullOr(readyBadMethod.headers.get("allow"))).toEqual(Option.some("GET, POST"));

    const notFound = await handler(postJson("/unknown", {}), EMPTY_ENV);
    expect(notFound.status).toBe(404);

    const invokeUrl = `https://sandbox.internal${SANDBOX_INVOKE_PATH}`;
    const wrongMethod = await handler(new Request(invokeUrl, { method: "GET" }), EMPTY_ENV);
    expect(wrongMethod.status).toBe(405);

    const wrongCtReq = new Request(invokeUrl, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
    const wrongContentType = await handler(wrongCtReq, EMPTY_ENV);
    expect(wrongContentType.status).toBe(415);

    const badJsonReq = new Request(invokeUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{bad" });
    const invalidJson = await handler(badJsonReq, EMPTY_ENV);
    expect(invalidJson.status).toBe(400);

    const tooLarge = await handler(postJson(SANDBOX_INVOKE_PATH, { credential: "x".repeat(400), operation: "op", args: {} }), EMPTY_ENV);
    expect(tooLarge.status).toBe(413);

    expect(() =>
      defineSandboxConnector({
        connector: "Bad_Slug",
        tokenOf: (cred) => String(cred),
        secretsOf: (token) => [token],
        invoke: () => Effect.succeed({}),
      }),
    ).toThrow();

    for (const invalidAllowedHost of ["*", "*.com", "*.*.github.com", "metadata.google.internal", "localhost", "127.0.0.1"]) {
      expect(() =>
        defineSandboxConnector({
          connector: "github",
          allowedHosts: [invalidAllowedHost],
          tokenOf: (cred) => String(cred),
          secretsOf: (token) => [token],
          invoke: () => Effect.succeed({}),
        }),
      ).toThrow();
    }

    expect(() =>
      defineSandboxConnector({
        connector: "github",
        readiness: { version: "0.1.0", connector: "github", path: SANDBOX_INVOKE_PATH },
        tokenOf: (cred) => String(cred),
        secretsOf: (token) => [token],
        invoke: () => Effect.succeed({}),
      }),
    ).toThrow();
  });
});
