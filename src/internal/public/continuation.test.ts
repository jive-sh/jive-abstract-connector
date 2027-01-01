import { describe, expect, test } from "bun:test";
import { Option, Predicate, Result, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import { CONNECTION_KEY, connectionKey } from "../../testing/backend";
import {
  CONTINUATION_SUBKEY_PURPOSE,
  CONTINUATION_TOKEN_PREFIX,
  CONTINUATION_TOKEN_VERSION,
  continuationAad,
  ContinuationFailureSchema,
  createContinuationCodec,
  MAX_CONTINUATION_FUTURE_SKEW_MS,
  MAX_CONTINUATION_STATE_BYTES,
  MAX_CONTINUATION_TTL_MS,
  openContinuation,
  sealContinuation,
  type ContinuationBinding,
  type ContinuationFailure,
} from "./continuation";
import { openCredential, openWithSubkey, sealCredential, sealWithSubkey, type SealedCredential } from "./sealing";

const KEY_V1 = CONNECTION_KEY;
const KEY_V1_DIFFERENT_BYTES = connectionKey({ version: "1", byte: 9, length: 32 });
const KEY_V2 = connectionKey({ version: "2", byte: 7, length: 32 });
const BASE_TIME = 1_700_000_000_000;

const REPO_RESOURCE = { provider: "git", resourceType: "repository" };
const ISSUE_RESOURCE = { provider: "issue-tracker", resourceType: "issue" };

const OAuthStateSchema = Schema.Struct({
  codeVerifier: Schema.String,
  stateNonce: Schema.String,
  redirectUri: Schema.String,
  maybePkceMethod: Schema.OptionFromOptionalKey(Schema.Literals(["S256"])),
}).pipe(Schema.encodeKeys({ maybePkceMethod: "pkceMethod" }));

const DeviceStateSchema = Schema.Struct({
  deviceCode: Schema.String,
  userCode: Schema.String,
  intervalMs: Schema.Number,
  nextPollAt: Schema.Number,
  attempts: Schema.Number,
});

const SetupStateSchema = Schema.Struct({
  step: Schema.String,
  requestId: Schema.String,
  sshKeyFingerprint: Schema.String,
});

const OuterEnvelopeJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Number,
    kv: Schema.Number,
    s: Schema.String,
  }),
);

const expectEqual = (actual: unknown, expected: unknown): void => {
  expect(actual).toEqual(expected);
};

const expectSuccess = <A, E>(result: Result.Result<A, E>): A => {
  expect(Result.isSuccess(result)).toBe(true);
  if (Result.isFailure(result)) throw new Error(`expected success, got failure: ${String(result.failure)}`);
  return result.success;
};

const expectFailure = <A>(result: Result.Result<A, ContinuationFailure>, expected: ContinuationFailure): void => {
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toBe(expected);
    expect(Schema.is(ContinuationFailureSchema)(result.failure)).toBe(true);
  }
};

const decodeOuterEnvelope = (token: string): { readonly v: number; readonly kv: number; readonly s: string } => {
  expect(token.startsWith(CONTINUATION_TOKEN_PREFIX)).toBe(true);
  const body = token.slice(CONTINUATION_TOKEN_PREFIX.length);
  const decodedText = expectSuccess(Base64Url.decodeString(body));
  return Schema.decodeUnknownSync(OuterEnvelopeJsonSchema)(decodedText);
};

const encodeOuterEnvelope = (envelope: { readonly v: number; readonly kv: number; readonly s: string }): string =>
  `${CONTINUATION_TOKEN_PREFIX}${Base64Url.encode(JSON.stringify(envelope))}`;

const expectSealed = (value: SealedCredential | string): SealedCredential => {
  if (typeof value === "string") throw new Error(`expected sealed credential, got failure: ${value}`);
  return value;
};

const flipFirstByteOfBase64Url = (encoded: string): string => {
  const bytes = Uint8Array.from(expectSuccess(Base64Url.decode(encoded)));
  const maybeFirst = Option.fromUndefinedOr(bytes.at(0));
  bytes[0] = Option.getOrElse(maybeFirst, () => 0) ^ 0xff;
  return Base64Url.encode(bytes);
};

describe("sealing HKDF-SHA-256 subkeys", () => {
  test("round-trips sealWithSubkey/openWithSubkey and enforces purpose, AAD, key version, and raw-key isolation", async () => {
    const maybeKey = Option.some(KEY_V1);
    const aad = "aad:org-1:github";
    const plaintext = "super-secret-device-code";

    const subSealed = expectSealed(await sealWithSubkey(maybeKey, CONTINUATION_SUBKEY_PURPOSE, plaintext, aad));
    expectEqual(await openWithSubkey(maybeKey, CONTINUATION_SUBKEY_PURPOSE, subSealed, aad), { plaintext });

    // Raw CONNECTION_KEY credential sealing remains 100% backwards-compatible and isolated from HKDF subkeys.
    const rawSealed = expectSealed(await sealCredential(maybeKey, plaintext, aad));
    expectEqual(await openCredential(maybeKey, rawSealed, aad), { plaintext });

    // Cross-domain failures: raw key cannot open subkey ciphertext, and subkey cannot open raw key ciphertext.
    expect(await openCredential(maybeKey, subSealed, aad)).toBe("unreadable");
    expect(await openWithSubkey(maybeKey, CONTINUATION_SUBKEY_PURPOSE, rawSealed, aad)).toBe("unreadable");

    // Different HKDF purpose or AAD cannot open the ciphertext.
    expect(await openWithSubkey(maybeKey, "other-purpose-v1", subSealed, aad)).toBe("unreadable");
    expect(await openWithSubkey(maybeKey, CONTINUATION_SUBKEY_PURPOSE, subSealed, "aad:org-2:github")).toBe("unreadable");

    // Key version rotation and unusable key / invalid purpose handling.
    expect(await openWithSubkey(Option.some(KEY_V2), CONTINUATION_SUBKEY_PURPOSE, subSealed, aad)).toBe("keyVersionDiffers");
    expect(await openWithSubkey(Option.some(KEY_V1_DIFFERENT_BYTES), CONTINUATION_SUBKEY_PURPOSE, subSealed, aad)).toBe("unreadable");
    expect(await sealWithSubkey(Option.none(), CONTINUATION_SUBKEY_PURPOSE, plaintext, aad)).toBe("keyUnusable");
    expect(await sealWithSubkey(maybeKey, "", plaintext, aad)).toBe("keyUnusable");
    expect(await sealWithSubkey(maybeKey, " continuation-v1 ", plaintext, aad)).toBe("keyUnusable");
    expect(await openWithSubkey(maybeKey, "", subSealed, aad)).toBe("keyUnusable");
  });
});

describe("continuationToken round-trip across oauth, device, and setup flows", () => {
  test("round-trips oauth flow with typed Effect Schema state, optional fields, and zero plaintext leaks", async () => {
    const codec = createContinuationCodec(OAuthStateSchema, () => BASE_TIME);
    const secretVerifier = "pkce-verifier-secret-999";
    const state = {
      codeVerifier: secretVerifier,
      stateNonce: "csrf-nonce-abc",
      redirectUri: "https://org.jive.sh/connectors/oauth/callback",
      maybePkceMethod: Option.some("S256" as const),
    };

    const sealed = expectSuccess(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: "org-acme",
        system: "github",
        flow: "oauth",
        maybeMethod: Option.some("jive-app"),
        resources: [REPO_RESOURCE, ISSUE_RESOURCE],
        maybeTtlMs: Option.some(300_000),
        maybeFlowId: Option.none(),
        state,
      }),
    );

    expect(sealed.token.startsWith(CONTINUATION_TOKEN_PREFIX)).toBe(true);
    expect(sealed.token).toMatch(/^jive-cont-v1\.[A-Za-z0-9_-]+$/);
    expect(sealed.token).not.toContain(secretVerifier);
    expect(sealed.token).not.toContain("org-acme");
    expect(sealed.token).not.toContain("github");
    expect(sealed.issuedAt).toBe(BASE_TIME);
    expect(sealed.expiresAt).toBe(BASE_TIME + 300_000);
    expect(sealed.flowId.length).toBeGreaterThan(0);

    const opened = expectSuccess(
      await codec.openContinuation(
        {
          maybeConnectionKey: Option.some(KEY_V1),
          organization: "org-acme",
          system: "github",
          flow: "oauth",
          maybeMethod: Option.some("jive-app"),
          token: sealed.token,
        },
        () => BASE_TIME + 1_000,
      ),
    );

    expectEqual(opened, {
      v: CONTINUATION_TOKEN_VERSION,
      flowId: sealed.flowId,
      organization: "org-acme",
      system: "github",
      flow: "oauth",
      maybeMethod: Option.some("jive-app"),
      resources: [REPO_RESOURCE, ISSUE_RESOURCE],
      issuedAt: BASE_TIME,
      expiresAt: BASE_TIME + 300_000,
      state,
    });
  });

  test("round-trips device flow and supports slow_down token rotation preserving flowId", async () => {
    let clock = BASE_TIME;
    const codec = createContinuationCodec(DeviceStateSchema, () => clock);

    const initial = expectSuccess(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: "org-beta",
        system: "github",
        flow: "device",
        maybeMethod: Option.some("personal-account"),
        resources: [REPO_RESOURCE],
        maybeTtlMs: Option.some(600_000),
        maybeFlowId: Option.some("flow-device-42"),
        state: {
          deviceCode: "dc-secret-1234",
          userCode: "ABCD-EFGH",
          intervalMs: 5_000,
          nextPollAt: BASE_TIME + 5_000,
          attempts: 0,
        },
      }),
    );

    clock = BASE_TIME + 5_000;
    const firstOpened = expectSuccess(
      await codec.openContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: "org-beta",
        system: "github",
        flow: "device",
        maybeMethod: Option.some("personal-account"),
        token: initial.token,
      }),
    );
    expect(firstOpened.flowId).toBe("flow-device-42");
    expect(firstOpened.state.intervalMs).toBe(5_000);

    // Rotate token on slow_down with increased interval and remaining TTL.
    const remainingTtlMs = firstOpened.expiresAt - clock;
    const rotated = expectSuccess(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: firstOpened.organization,
        system: firstOpened.system,
        flow: firstOpened.flow,
        maybeMethod: firstOpened.maybeMethod,
        resources: firstOpened.resources,
        maybeTtlMs: Option.some(remainingTtlMs),
        maybeFlowId: Option.some(firstOpened.flowId),
        state: {
          ...firstOpened.state,
          intervalMs: firstOpened.state.intervalMs + 5_000,
          nextPollAt: clock + firstOpened.state.intervalMs + 5_000,
          attempts: firstOpened.state.attempts + 1,
        },
      }),
    );

    expect(rotated.token).not.toBe(initial.token);
    expect(rotated.expiresAt).toBe(initial.expiresAt);

    clock = BASE_TIME + 15_000;
    const secondOpened = expectSuccess(
      await codec.openContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: "org-beta",
        system: "github",
        flow: "device",
        maybeMethod: Option.some("personal-account"),
        token: rotated.token,
      }),
    );
    expect(secondOpened.flowId).toBe("flow-device-42");
    expect(secondOpened.state.intervalMs).toBe(10_000);
    expect(secondOpened.state.attempts).toBe(1);
  });

  test("round-trips setup flow without method (omitting method on wire with zero nulls) and supports opaque top-level helpers", async () => {
    const codec = createContinuationCodec(SetupStateSchema, () => BASE_TIME);
    const setupState = { step: "sshKey", requestId: "req-9", sshKeyFingerprint: "SHA256:abc123" };

    const sealed = expectSuccess(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: "org-gamma",
        system: "github",
        flow: "setup",
        maybeMethod: Option.none(),
        resources: [],
        maybeTtlMs: Option.none(),
        maybeFlowId: Option.none(),
        state: setupState,
      }),
    );

    // Inspect decrypted plaintext via openWithSubkey to confirm method is omitted rather than null.
    const outer = decodeOuterEnvelope(sealed.token);
    const binding: ContinuationBinding = { organization: "org-gamma", system: "github", flow: "setup", maybeMethod: Option.none() };
    const openedRaw = await openWithSubkey(
      Option.some(KEY_V1),
      CONTINUATION_SUBKEY_PURPOSE,
      { sealed: outer.s, keyVersion: outer.kv },
      continuationAad(binding),
    );
    expect(typeof openedRaw).toBe("object");
    if (typeof openedRaw !== "string") {
      expect(openedRaw.plaintext).not.toContain('"method"');
      expect(openedRaw.plaintext).not.toContain("null");
    }

    const opened = expectSuccess(
      await codec.openContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: "org-gamma",
        system: "github",
        flow: "setup",
        maybeMethod: Option.none(),
        token: sealed.token,
      }),
    );
    expect(Option.isNone(opened.maybeMethod)).toBe(true);
    expectEqual(opened.resources, []);
    expectEqual(opened.state, setupState);
    expect(opened.expiresAt).toBe(BASE_TIME + MAX_CONTINUATION_TTL_MS);

    // Top-level opaque sealContinuation / openContinuation helpers work identically.
    const opaqueSealed = expectSuccess(
      await sealContinuation(
        {
          maybeConnectionKey: Option.some(KEY_V1),
          organization: "org-gamma",
          system: "linear",
          flow: "oauth",
          maybeMethod: Option.none(),
          resources: [ISSUE_RESOURCE],
          maybeTtlMs: Option.some(60_000),
          maybeFlowId: Option.none(),
          state: { verifier: "v-1", extra: [1, 2, 3] },
        },
        () => BASE_TIME,
      ),
    );
    const opaqueOpened = expectSuccess(
      await openContinuation(
        {
          maybeConnectionKey: Option.some(KEY_V1),
          organization: "org-gamma",
          system: "linear",
          flow: "oauth",
          maybeMethod: Option.none(),
          token: opaqueSealed.token,
        },
        () => BASE_TIME + 5_000,
      ),
    );
    expectEqual(opaqueOpened.state, { verifier: "v-1", extra: [1, 2, 3] });
  });
});

describe("domain separation between CONNECTION_KEY credentials and continuation tokens", () => {
  test("a continuation-v1 token cannot be opened with openCredential, and a raw sealCredential blob cannot be opened as a continuation token", async () => {
    const binding: ContinuationBinding = {
      organization: "org-sep",
      system: "github",
      flow: "device",
      maybeMethod: Option.some("personal-account"),
    };
    const aad = continuationAad(binding);
    const codec = createContinuationCodec(DeviceStateSchema, () => BASE_TIME);

    const sealedCont = expectSuccess(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        ...binding,
        resources: [REPO_RESOURCE],
        maybeTtlMs: Option.some(120_000),
        maybeFlowId: Option.some("flow-sep"),
        state: { deviceCode: "dc-1", userCode: "1111-2222", intervalMs: 5_000, nextPollAt: BASE_TIME + 5_000, attempts: 0 },
      }),
    );

    // Extracting the inner sealed blob from the continuation token and passing it to raw openCredential fails.
    const outer = decodeOuterEnvelope(sealedCont.token);
    expect(await openCredential(Option.some(KEY_V1), { sealed: outer.s, keyVersion: outer.kv }, aad)).toBe("unreadable");

    // Sealing a valid continuation JSON payload with raw sealCredential (not HKDF subkey) cannot be opened as a continuation token.
    const rawPayloadJson = JSON.stringify({
      v: CONTINUATION_TOKEN_VERSION,
      flowId: "flow-raw",
      organization: binding.organization,
      system: binding.system,
      flow: binding.flow,
      method: "personal-account",
      resources: [REPO_RESOURCE],
      issuedAt: BASE_TIME,
      expiresAt: BASE_TIME + 120_000,
      state: { deviceCode: "dc-raw", userCode: "3333-4444", intervalMs: 5_000, nextPollAt: BASE_TIME + 5_000, attempts: 0 },
    });
    const rawSealed = expectSealed(await sealCredential(Option.some(KEY_V1), rawPayloadJson, aad));

    // Neither raw "<nonce>.<ciphertext>" directly nor wrapped in a valid outer continuation envelope is accepted.
    expectFailure(await codec.openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: rawSealed.sealed }), "invalid");
    const wrappedRaw = encodeOuterEnvelope({ v: CONTINUATION_TOKEN_VERSION, kv: rawSealed.keyVersion, s: rawSealed.sealed });
    expectFailure(await codec.openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: wrappedRaw }), "invalid");

    // A ciphertext sealed under a different HKDF purpose label is also rejected.
    const otherPurposeSealed = expectSealed(await sealWithSubkey(Option.some(KEY_V1), "other-purpose-v1", rawPayloadJson, aad));
    const wrappedOtherPurpose = encodeOuterEnvelope({ v: CONTINUATION_TOKEN_VERSION, kv: otherPurposeSealed.keyVersion, s: otherPurposeSealed.sealed });
    expectFailure(await codec.openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: wrappedOtherPurpose }), "invalid");
  });
});

describe("cross-org, cross-system, cross-flow, and cross-method AAD binding rejection", () => {
  test("rejects replay across organization, system, flow, and method boundaries", async () => {
    const codec = createContinuationCodec(OAuthStateSchema, () => BASE_TIME);
    const sealedWithMethod = expectSuccess(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: "org-a",
        system: "github",
        flow: "oauth",
        maybeMethod: Option.some("personal-account"),
        resources: [REPO_RESOURCE],
        maybeTtlMs: Option.some(120_000),
        maybeFlowId: Option.none(),
        state: {
          codeVerifier: "verifier-1",
          stateNonce: "nonce-1",
          redirectUri: "https://org-a.jive.sh/callback",
          maybePkceMethod: Option.none(),
        },
      }),
    );

    const wrongBindings: ReadonlyArray<ContinuationBinding> = [
      { organization: "org-b", system: "github", flow: "oauth", maybeMethod: Option.some("personal-account") },
      { organization: "org-a", system: "gitlab", flow: "oauth", maybeMethod: Option.some("personal-account") },
      { organization: "org-a", system: "github", flow: "device", maybeMethod: Option.some("personal-account") },
      { organization: "org-a", system: "github", flow: "setup", maybeMethod: Option.some("personal-account") },
      { organization: "org-a", system: "github", flow: "oauth", maybeMethod: Option.some("jive-app") },
      { organization: "org-a", system: "github", flow: "oauth", maybeMethod: Option.none() },
    ];

    for (const wrongBinding of wrongBindings) {
      expectFailure(
        await codec.openContinuation({
          maybeConnectionKey: Option.some(KEY_V1),
          ...wrongBinding,
          token: sealedWithMethod.token,
        }),
        "invalid",
      );
    }

    // A token sealed with no method cannot be opened with a method.
    const sealedWithoutMethod = expectSuccess(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: "org-a",
        system: "github",
        flow: "oauth",
        maybeMethod: Option.none(),
        resources: [REPO_RESOURCE],
        maybeTtlMs: Option.some(120_000),
        maybeFlowId: Option.none(),
        state: {
          codeVerifier: "verifier-2",
          stateNonce: "nonce-2",
          redirectUri: "https://org-a.jive.sh/callback",
          maybePkceMethod: Option.none(),
        },
      }),
    );

    expectFailure(
      await codec.openContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        organization: "org-a",
        system: "github",
        flow: "oauth",
        maybeMethod: Option.some("default"),
        token: sealedWithoutMethod.token,
      }),
      "invalid",
    );
  });
});

describe("expiry boundaries, max TTL cap, future skew, and key rotation", () => {
  test("enforces exact expiry boundary (now < expiresAt succeeds, now >= expiresAt fails expired)", async () => {
    const binding: ContinuationBinding = { organization: "org-time", system: "npm", flow: "device", maybeMethod: Option.none() };
    const sealed = expectSuccess(
      await sealContinuation(
        {
          maybeConnectionKey: Option.some(KEY_V1),
          ...binding,
          resources: [REPO_RESOURCE],
          maybeTtlMs: Option.some(60_000),
          maybeFlowId: Option.none(),
          state: { ok: true },
        },
        () => BASE_TIME,
      ),
    );
    const expiresAt = BASE_TIME + 60_000;
    expect(sealed.expiresAt).toBe(expiresAt);

    expectSuccess(await openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: sealed.token }, () => BASE_TIME));
    expectSuccess(await openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: sealed.token }, () => expiresAt - 1));
    expectFailure(await openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: sealed.token }, () => expiresAt), "expired");
    expectFailure(await openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: sealed.token }, () => expiresAt + 1), "expired");
  });

  test("enforces hard 15-minute max TTL cap on both seal and open, and rejects future-skewed issuedAt beyond tolerance", async () => {
    const binding: ContinuationBinding = { organization: "org-ttl", system: "github", flow: "oauth", maybeMethod: Option.none() };

    // Seal accepts exact MAX_CONTINUATION_TTL_MS and rejects anything above or non-positive/non-integer.
    expectSuccess(
      await sealContinuation(
        {
          maybeConnectionKey: Option.some(KEY_V1),
          ...binding,
          resources: [REPO_RESOURCE],
          maybeTtlMs: Option.some(MAX_CONTINUATION_TTL_MS),
          maybeFlowId: Option.none(),
          state: { ok: true },
        },
        () => BASE_TIME,
      ),
    );
    for (const badTtlMs of [0, -1, 1.5, Number.NaN, MAX_CONTINUATION_TTL_MS + 1]) {
      expectFailure(
        await sealContinuation(
          {
            maybeConnectionKey: Option.some(KEY_V1),
            ...binding,
            resources: [REPO_RESOURCE],
            maybeTtlMs: Option.some(badTtlMs),
            maybeFlowId: Option.none(),
            state: { ok: true },
          },
          () => BASE_TIME,
        ),
        "invalid",
      );
    }

    // Open also refuses a crafted token whose lifetime exceeds MAX_CONTINUATION_TTL_MS or has expiresAt <= issuedAt.
    for (const craftedExpiresAt of [BASE_TIME + MAX_CONTINUATION_TTL_MS + 1, BASE_TIME, BASE_TIME - 1000]) {
      const craftedJson = JSON.stringify({
        v: CONTINUATION_TOKEN_VERSION,
        flowId: "crafted-ttl",
        organization: binding.organization,
        system: binding.system,
        flow: binding.flow,
        resources: [REPO_RESOURCE],
        issuedAt: BASE_TIME,
        expiresAt: craftedExpiresAt,
        state: { ok: true },
      });
      const craftedSealed = expectSealed(await sealWithSubkey(Option.some(KEY_V1), CONTINUATION_SUBKEY_PURPOSE, craftedJson, continuationAad(binding)));
      const craftedToken = encodeOuterEnvelope({ v: CONTINUATION_TOKEN_VERSION, kv: craftedSealed.keyVersion, s: craftedSealed.sealed });
      expectFailure(await openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: craftedToken }, () => BASE_TIME), "invalid");
    }

    // Future-skewed issuedAt within tolerance succeeds; beyond tolerance fails invalid.
    const skewedOk = expectSuccess(
      await sealContinuation(
        {
          maybeConnectionKey: Option.some(KEY_V1),
          ...binding,
          resources: [REPO_RESOURCE],
          maybeTtlMs: Option.some(60_000),
          maybeFlowId: Option.none(),
          state: { ok: true },
        },
        () => BASE_TIME + MAX_CONTINUATION_FUTURE_SKEW_MS,
      ),
    );
    expectSuccess(await openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: skewedOk.token }, () => BASE_TIME));

    const skewedTooFar = expectSuccess(
      await sealContinuation(
        {
          maybeConnectionKey: Option.some(KEY_V1),
          ...binding,
          resources: [REPO_RESOURCE],
          maybeTtlMs: Option.some(60_000),
          maybeFlowId: Option.none(),
          state: { ok: true },
        },
        () => BASE_TIME + MAX_CONTINUATION_FUTURE_SKEW_MS + 1,
      ),
    );
    expectFailure(await openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: skewedTooFar.token }, () => BASE_TIME), "invalid");
  });

  test("returns key_version_differs on key rotation and unusable_key for missing or malformed CONNECTION_KEY", async () => {
    const binding: ContinuationBinding = { organization: "org-key", system: "github", flow: "device", maybeMethod: Option.none() };
    const sealed = expectSuccess(
      await sealContinuation(
        {
          maybeConnectionKey: Option.some(KEY_V1),
          ...binding,
          resources: [REPO_RESOURCE],
          maybeTtlMs: Option.some(60_000),
          maybeFlowId: Option.none(),
          state: { deviceCode: "secret-code" },
        },
        () => BASE_TIME,
      ),
    );

    expectFailure(await openContinuation({ maybeConnectionKey: Option.some(KEY_V2), ...binding, token: sealed.token }, () => BASE_TIME), "key_version_differs");
    expectFailure(
      await openContinuation({ maybeConnectionKey: Option.some(KEY_V1_DIFFERENT_BYTES), ...binding, token: sealed.token }, () => BASE_TIME),
      "invalid",
    );

    const badKeys: ReadonlyArray<Option.Option<string>> = [
      Option.none(),
      Option.some(""),
      Option.some("missing-colon"),
      Option.some("0:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="),
      Option.some("1:not-base64!!!"),
      Option.some(connectionKey({ version: "1", byte: 7, length: 16 })),
    ];
    for (const maybeBadKey of badKeys) {
      expectFailure(
        await sealContinuation(
          {
            maybeConnectionKey: maybeBadKey,
            ...binding,
            resources: [REPO_RESOURCE],
            maybeTtlMs: Option.some(60_000),
            maybeFlowId: Option.none(),
            state: { deviceCode: "secret-code" },
          },
          () => BASE_TIME,
        ),
        "unusable_key",
      );
      expectFailure(await openContinuation({ maybeConnectionKey: maybeBadKey, ...binding, token: sealed.token }, () => BASE_TIME), "unusable_key");
    }
  });
});

describe("tampering, malformed tokens, oversized state, schema mismatch, and secret-free failures", () => {
  test("rejects tampered nonce, ciphertext, auth tag, prefix, and malformed envelopes", async () => {
    const binding: ContinuationBinding = { organization: "org-tamper", system: "github", flow: "device", maybeMethod: Option.some("personal-account") };
    const sealed = expectSuccess(
      await sealContinuation(
        {
          maybeConnectionKey: Option.some(KEY_V1),
          ...binding,
          resources: [REPO_RESOURCE],
          maybeTtlMs: Option.some(120_000),
          maybeFlowId: Option.none(),
          state: { secret: "top-secret-device-code" },
        },
        () => BASE_TIME,
      ),
    );

    const outer = decodeOuterEnvelope(sealed.token);
    const parts = outer.s.split(".");
    expect(Predicate.isTupleOf(parts, 2)).toBe(true);
    if (!Predicate.isTupleOf(parts, 2)) throw new Error("expected 2-part sealed string");
    const [nonceText, ciphertextText] = parts;

    // Flip a bit in the nonce.
    const tamperedNonceToken = encodeOuterEnvelope({ ...outer, s: `${flipFirstByteOfBase64Url(nonceText)}.${ciphertextText}` });
    // Flip a bit in the ciphertext / tag.
    const tamperedCiphertextToken = encodeOuterEnvelope({ ...outer, s: `${nonceText}.${flipFirstByteOfBase64Url(ciphertextText)}` });
    // Truncate the GCM tag.
    const truncatedTagToken = encodeOuterEnvelope({ ...outer, s: `${nonceText}.${ciphertextText.slice(0, -4)}` });
    // Wrong outer envelope version.
    const wrongOuterVersionToken = encodeOuterEnvelope({ ...outer, v: 2 });

    const malformedTokens = [
      "",
      "not-a-token",
      `jive-cont-v2.${sealed.token.slice(CONTINUATION_TOKEN_PREFIX.length)}`,
      `${CONTINUATION_TOKEN_PREFIX}`,
      `${CONTINUATION_TOKEN_PREFIX}not+valid/base64=`,
      `${CONTINUATION_TOKEN_PREFIX}${Base64Url.encode("not-json")}`,
      `${CONTINUATION_TOKEN_PREFIX}${"a".repeat(40_000)}`,
      tamperedNonceToken,
      tamperedCiphertextToken,
      truncatedTagToken,
      wrongOuterVersionToken,
    ];

    for (const badToken of malformedTokens) {
      expectFailure(await openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: badToken }, () => BASE_TIME), "invalid");
    }
  });

  test("enforces 4096 UTF-8 byte state cap on both seal and open, including multi-byte UTF-8 payloads", async () => {
    const binding: ContinuationBinding = { organization: "org-size", system: "github", flow: "setup", maybeMethod: Option.none() };
    const OverheadSchema = Schema.Struct({ data: Schema.String });
    const codec = createContinuationCodec(OverheadSchema, () => BASE_TIME);
    const wrapperOverheadBytes = new TextEncoder().encode(JSON.stringify({ data: "" })).byteLength;
    const exactMaxChars = MAX_CONTINUATION_STATE_BYTES - wrapperOverheadBytes;

    // Exact 4096 UTF-8 bytes succeeds.
    const atLimit = expectSuccess(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        ...binding,
        resources: [],
        maybeTtlMs: Option.some(60_000),
        maybeFlowId: Option.none(),
        state: { data: "a".repeat(exactMaxChars) },
      }),
    );
    const openedAtLimit = expectSuccess(await codec.openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: atLimit.token }));
    expect(openedAtLimit.state.data.length).toBe(exactMaxChars);

    // 4097 UTF-8 bytes fails oversized.
    expectFailure(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        ...binding,
        resources: [],
        maybeTtlMs: Option.some(60_000),
        maybeFlowId: Option.none(),
        state: { data: "a".repeat(exactMaxChars + 1) },
      }),
      "oversized",
    );

    // Multi-byte UTF-8 string whose JS .length is < 4096 but UTF-8 byte length is > 4096 fails oversized.
    const multiByteString = "\u{1F680}".repeat(1024);
    expect(multiByteString.length).toBe(2048);
    expectFailure(
      await codec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        ...binding,
        resources: [],
        maybeTtlMs: Option.some(60_000),
        maybeFlowId: Option.none(),
        state: { data: multiByteString },
      }),
      "oversized",
    );

    // Defense in depth: openContinuation also returns oversized if a manually sealed token carries > 4096 bytes of state.
    const oversizedPayloadJson = JSON.stringify({
      v: CONTINUATION_TOKEN_VERSION,
      flowId: "crafted-oversized",
      organization: binding.organization,
      system: binding.system,
      flow: binding.flow,
      resources: [],
      issuedAt: BASE_TIME,
      expiresAt: BASE_TIME + 60_000,
      state: { data: "b".repeat(exactMaxChars + 1) },
    });
    const craftedSealed = expectSealed(await sealWithSubkey(Option.some(KEY_V1), CONTINUATION_SUBKEY_PURPOSE, oversizedPayloadJson, continuationAad(binding)));
    const craftedToken = encodeOuterEnvelope({ v: CONTINUATION_TOKEN_VERSION, kv: craftedSealed.keyVersion, s: craftedSealed.sealed });
    expectFailure(await codec.openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: craftedToken }), "oversized");
  });

  test("rejects state schema mismatches and guarantees failures never leak state secrets", async () => {
    const binding: ContinuationBinding = { organization: "org-schema", system: "github", flow: "oauth", maybeMethod: Option.none() };
    const secretValue = "gho_super_secret_token_never_leak";
    const oauthCodec = createContinuationCodec(OAuthStateSchema, () => BASE_TIME);
    const deviceCodec = createContinuationCodec(DeviceStateSchema, () => BASE_TIME);

    const sealed = expectSuccess(
      await oauthCodec.sealContinuation({
        maybeConnectionKey: Option.some(KEY_V1),
        ...binding,
        resources: [REPO_RESOURCE],
        maybeTtlMs: Option.some(60_000),
        maybeFlowId: Option.none(),
        state: {
          codeVerifier: secretValue,
          stateNonce: "nonce",
          redirectUri: "https://org-schema.jive.sh/callback",
          maybePkceMethod: Option.none(),
        },
      }),
    );

    // Opening an OAuth state token with DeviceStateSchema fails with fixed tag "invalid" containing zero secret text.
    const wrongSchemaResult = await deviceCodec.openContinuation({ maybeConnectionKey: Option.some(KEY_V1), ...binding, token: sealed.token });
    expectFailure(wrongSchemaResult, "invalid");
    if (Result.isFailure(wrongSchemaResult)) {
      expect(wrongSchemaResult.failure).not.toContain(secretValue);
    }

    // Expired failure also contains zero secret text.
    const expiredResult = await oauthCodec.openContinuation(
      { maybeConnectionKey: Option.some(KEY_V1), ...binding, token: sealed.token },
      () => BASE_TIME + 120_000,
    );
    expectFailure(expiredResult, "expired");
    if (Result.isFailure(expiredResult)) {
      expect(expiredResult.failure).not.toContain(secretValue);
    }
  });
});
