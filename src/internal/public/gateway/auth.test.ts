import { describe, expect, test } from "bun:test";
import { Option, Record } from "effect";
import {
  canonicalPathAndQuery,
  canonicalSigningString,
  GATEWAY_AUTH_VERSION,
  GATEWAY_HEADERS,
  GATEWAY_MAX_CLOCK_SKEW_MS,
  GATEWAY_NONCE_PATTERN,
  GATEWAY_NONCE_TTL_MS,
  generateGatewayNonce,
  inMemoryGatewayNonceStore,
  sha256Hex,
  signGatewayRequest,
  verifyGatewayRequest,
  type GatewayAuthHeaders,
  type GatewayKeyResolver,
  type GatewaySigningKey,
  type GatewayVerificationKey,
} from "./auth";

const ORG_UUID = "550e8400-e29b-41d4-a716-446655440000";
const OTHER_ORG_UUID = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
const BASE_TIME_MS = 1_767_120_000_000;
const TEST_NONCE = "nonce_0123456789abcdef";
const HMAC_SECRET = new TextEncoder().encode("super-secret-gateway-hmac-key-32-bytes!");
const HMAC_SECRET_V2 = new TextEncoder().encode("rotated-next-gateway-hmac-key-32-bytes!");
const RPC_URL = "https://gateway.jive.sh/v1/rpc?z=9&a=1&m=5";
const RPC_URL_REORDERED = "https://gateway.jive.sh/v1/rpc?a=1&m=5&z=9";
const RPC_BODY = JSON.stringify({ version: 1, requestId: "req-1", connector: "github" });

const isCryptoKeyPair = (value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair => "privateKey" in value && "publicKey" in value;

async function generateEd25519KeyPair(): Promise<CryptoKeyPair> {
  const generated = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!isCryptoKeyPair(generated)) {
    throw new Error("Expected Ed25519 CryptoKeyPair");
  }
  return generated;
}

const makeKeyResolver =
  (keys: ReadonlyArray<GatewayVerificationKey>): GatewayKeyResolver =>
  ({ keyId }) => {
    for (const candidate of keys) {
      if (candidate.keyId === keyId) {
        return Option.some(candidate);
      }
    }
    return Option.none();
  };

describe("gateway auth constants and canonical helpers", () => {
  test("exports expected v1 protocol constants and header names", () => {
    expect(GATEWAY_AUTH_VERSION).toBe("1");
    expect(GATEWAY_MAX_CLOCK_SKEW_MS).toBe(300_000);
    expect(GATEWAY_NONCE_TTL_MS).toBe(600_000);
    expect(GATEWAY_HEADERS).toEqual({
      version: "X-Jive-Auth-Version",
      scheme: "X-Jive-Auth-Scheme",
      orgId: "X-Jive-Org-Id",
      keyId: "X-Jive-Key-Id",
      timestamp: "X-Jive-Timestamp",
      nonce: "X-Jive-Nonce",
      bodySha256: "X-Jive-Body-SHA256",
      signature: "X-Jive-Signature",
    });
  });

  test("canonicalPathAndQuery sorts query params lexicographically and normalizes relative/absolute URLs", () => {
    expect(canonicalPathAndQuery("https://gateway.jive.sh/v1/rpc?z=9&a=1&m=5")).toBe("/v1/rpc?a=1&m=5&z=9");
    expect(canonicalPathAndQuery(new URL("https://gateway.jive.sh/v1/rpc?b=2&a=2&a=1#frag"))).toBe("/v1/rpc?a=1&a=2&b=2");
    expect(canonicalPathAndQuery("/v1/rpc?b=two&a=one")).toBe("/v1/rpc?a=one&b=two");
    expect(canonicalPathAndQuery("https://gateway.jive.sh/v1/rpc?")).toBe("/v1/rpc");
    expect(canonicalPathAndQuery("/v1/rpc")).toBe("/v1/rpc");
  });

  test("sha256Hex computes lowercase 64-char SHA-256 digests for strings and bytes", async () => {
    expect(await sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await sha256Hex("hello world")).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
    expect(await sha256Hex(new TextEncoder().encode("hello world"))).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
  });

  test("canonicalSigningString produces the exact 9-line LF-joined v1 payload", () => {
    const bodyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const canonical = canonicalSigningString({
      version: GATEWAY_AUTH_VERSION,
      direction: "org->gateway",
      method: "post",
      pathAndQuery: "/v1/rpc?a=1&z=9",
      orgUuid: ORG_UUID,
      keyId: "org-key-1",
      timestampMs: BASE_TIME_MS,
      nonce: TEST_NONCE,
      bodySha256: bodyHash,
    });
    const lines = canonical.split("\n");
    expect(lines).toEqual(["1", "org->gateway", "POST", "/v1/rpc?a=1&z=9", ORG_UUID, "org-key-1", String(BASE_TIME_MS), TEST_NONCE, bodyHash]);
  });

  test("generateGatewayNonce produces valid unique base64url nonces", () => {
    const first = generateGatewayNonce();
    const second = generateGatewayNonce();
    expect(GATEWAY_NONCE_PATTERN.test(first)).toBe(true);
    expect(GATEWAY_NONCE_PATTERN.test(second)).toBe(true);
    expect(first).not.toBe(second);
  });
});

describe("HMAC-SHA256 signing and verification", () => {
  const signingKey: GatewaySigningKey = { keyId: "hmac-k1", scheme: "hmac-sha256", key: HMAC_SECRET };
  const verificationKey: GatewayVerificationKey = {
    keyId: "hmac-k1",
    scheme: "hmac-sha256",
    key: HMAC_SECRET,
    status: "active",
    maybeExpiresAtMs: Option.none(),
  };

  test("round-trips org->gateway and gateway->org with query-param canonicalization, Headers, and lowercase records", async () => {
    const nonceStore = inMemoryGatewayNonceStore();
    const headers = await signGatewayRequest({
      direction: "org->gateway",
      method: "post",
      url: RPC_URL,
      orgUuid: ORG_UUID,
      body: RPC_BODY,
      signingKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some(TEST_NONCE),
    });

    const verified = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL_REORDERED,
      headers: new Headers(headers),
      body: new TextEncoder().encode(RPC_BODY),
      resolveKey: makeKeyResolver([verificationKey]),
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS + 1_000),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(verified).toEqual({
      status: "verified",
      orgUuid: ORG_UUID,
      keyId: "hmac-k1",
      direction: "org->gateway",
      scheme: "hmac-sha256",
      timestampMs: BASE_TIME_MS,
      nonce: TEST_NONCE,
    });

    const callbackHeaders = await signGatewayRequest({
      direction: "gateway->org",
      method: "POST",
      url: "https://org.jive.sh/gateway/events",
      orgUuid: ORG_UUID,
      body: "",
      signingKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some(TEST_NONCE),
    });
    const lowercaseHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(callbackHeaders)) {
      lowercaseHeaders[key.toLowerCase()] = value;
    }
    const verifiedCallback = await verifyGatewayRequest({
      expectedDirection: "gateway->org",
      method: "POST",
      url: "/gateway/events",
      headers: lowercaseHeaders,
      body: "",
      resolveKey: makeKeyResolver([verificationKey]),
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(verifiedCallback).toEqual({
      status: "verified",
      orgUuid: ORG_UUID,
      keyId: "hmac-k1",
      direction: "gateway->org",
      scheme: "hmac-sha256",
      timestampMs: BASE_TIME_MS,
      nonce: TEST_NONCE,
    });
  });

  test("supports pre-imported CryptoKey instances for HMAC-SHA256", async () => {
    const cryptoKey = await crypto.subtle.importKey("raw", Uint8Array.from(HMAC_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    const headers = await signGatewayRequest({
      direction: "org->gateway",
      method: "POST",
      url: RPC_URL,
      orgUuid: ORG_UUID,
      body: RPC_BODY,
      signingKey: { keyId: "hmac-ck", scheme: "hmac-sha256", key: cryptoKey },
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.none(),
    });

    const result = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers,
      body: RPC_BODY,
      resolveKey: makeKeyResolver([{ keyId: "hmac-ck", scheme: "hmac-sha256", key: cryptoKey, status: "active", maybeExpiresAtMs: Option.none() }]),
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(result.status).toBe("verified");
  });
});

describe("Ed25519 signing and verification", () => {
  test("round-trips CryptoKeyPair, PKCS#8 + 32-byte raw public key, and PKCS#8 + 44-byte SPKI public key", async () => {
    const keyPair = await generateEd25519KeyPair();
    const pkcs8Bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
    const rawPublicKeyBytes = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
    const spkiPublicKeyBytes = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));
    expect(rawPublicKeyBytes.byteLength).toBe(32);
    expect(spkiPublicKeyBytes.byteLength).toBe(44);

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly signingKey: GatewaySigningKey;
      readonly verificationKey: GatewayVerificationKey;
    }> = [
      {
        label: "CryptoKeyPair",
        signingKey: { keyId: "ed-ck", scheme: "ed25519", key: keyPair.privateKey },
        verificationKey: { keyId: "ed-ck", scheme: "ed25519", key: keyPair.publicKey, status: "active", maybeExpiresAtMs: Option.none() },
      },
      {
        label: "PKCS#8 + raw 32-byte",
        signingKey: { keyId: "ed-raw", scheme: "ed25519", key: pkcs8Bytes },
        verificationKey: { keyId: "ed-raw", scheme: "ed25519", key: rawPublicKeyBytes, status: "active", maybeExpiresAtMs: Option.none() },
      },
      {
        label: "PKCS#8 + SPKI 44-byte",
        signingKey: { keyId: "ed-spki", scheme: "ed25519", key: pkcs8Bytes },
        verificationKey: { keyId: "ed-spki", scheme: "ed25519", key: spkiPublicKeyBytes, status: "active", maybeExpiresAtMs: Option.none() },
      },
    ];

    for (const entry of cases) {
      const headers = await signGatewayRequest({
        direction: "gateway->org",
        method: "POST",
        url: "https://org.jive.sh/gateway/passkey-sign?b=2&a=1",
        orgUuid: ORG_UUID,
        body: RPC_BODY,
        signingKey: entry.signingKey,
        maybeTimestampMs: Option.some(BASE_TIME_MS),
        maybeNonce: Option.none(),
      });
      const verified = await verifyGatewayRequest({
        expectedDirection: "gateway->org",
        method: "POST",
        url: "https://org.jive.sh/gateway/passkey-sign?a=1&b=2",
        headers,
        body: RPC_BODY,
        resolveKey: makeKeyResolver([entry.verificationKey]),
        nonceStore: inMemoryGatewayNonceStore(),
        maybeNowMs: Option.some(BASE_TIME_MS),
        maybeMaxClockSkewMs: Option.none(),
        maybeNonceTtlMs: Option.none(),
      });
      expect(verified).toMatchObject({
        status: "verified",
        orgUuid: ORG_UUID,
        keyId: entry.signingKey.keyId,
        direction: "gateway->org",
        scheme: "ed25519",
      });
    }
  });
});

describe("security rejections", () => {
  const signingKey: GatewaySigningKey = { keyId: "hmac-k1", scheme: "hmac-sha256", key: HMAC_SECRET };
  const activeKey: GatewayVerificationKey = {
    keyId: "hmac-k1",
    scheme: "hmac-sha256",
    key: HMAC_SECRET,
    status: "active",
    maybeExpiresAtMs: Option.none(),
  };

  const signWith = (input: {
    readonly direction: "org->gateway" | "gateway->org";
    readonly timestampMs: number;
    readonly nonce: string;
    readonly signingKey: GatewaySigningKey;
  }): Promise<GatewayAuthHeaders> =>
    signGatewayRequest({
      direction: input.direction,
      method: "POST",
      url: RPC_URL,
      orgUuid: ORG_UUID,
      body: RPC_BODY,
      signingKey: input.signingKey,
      maybeTimestampMs: Option.some(input.timestampMs),
      maybeNonce: Option.some(input.nonce),
    });

  const signDefault = (): Promise<GatewayAuthHeaders> => signWith({ direction: "org->gateway", timestampMs: BASE_TIME_MS, nonce: TEST_NONCE, signingKey });

  test("rejects cross-direction reflection (org->gateway rejected as gateway->org and vice versa)", async () => {
    const orgToGatewayHeaders = await signWith({ direction: "org->gateway", timestampMs: BASE_TIME_MS, nonce: TEST_NONCE, signingKey });
    const reflectedToOrg = await verifyGatewayRequest({
      expectedDirection: "gateway->org",
      method: "POST",
      url: RPC_URL,
      headers: orgToGatewayHeaders,
      body: RPC_BODY,
      resolveKey: makeKeyResolver([activeKey]),
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(reflectedToOrg).toMatchObject({ status: "rejected", code: "invalid_signature" });

    const gatewayToOrgHeaders = await signWith({ direction: "gateway->org", timestampMs: BASE_TIME_MS, nonce: TEST_NONCE, signingKey });
    const reflectedToGateway = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers: gatewayToOrgHeaders,
      body: RPC_BODY,
      resolveKey: makeKeyResolver([activeKey]),
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(reflectedToGateway).toMatchObject({ status: "rejected", code: "invalid_signature" });
  });

  test("rejects body tampering, method tampering, path tampering, query tampering, and signature tampering", async () => {
    const headers = await signDefault();
    const resolveKey = makeKeyResolver([activeKey]);

    const tamperedBody = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers,
      body: `${RPC_BODY} `,
      resolveKey,
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(tamperedBody).toMatchObject({ status: "rejected", code: "body_hash_mismatch" });

    const tamperedMethod = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "PUT",
      url: RPC_URL,
      headers,
      body: RPC_BODY,
      resolveKey,
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(tamperedMethod).toMatchObject({ status: "rejected", code: "invalid_signature" });

    const tamperedPath = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: "https://gateway.jive.sh/v1/other?a=1&m=5&z=9",
      headers,
      body: RPC_BODY,
      resolveKey,
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(tamperedPath).toMatchObject({ status: "rejected", code: "invalid_signature" });

    const tamperedQuery = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: "https://gateway.jive.sh/v1/rpc?a=2&m=5&z=9",
      headers,
      body: RPC_BODY,
      resolveKey,
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(tamperedQuery).toMatchObject({ status: "rejected", code: "invalid_signature" });

    const wrongKey = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers,
      body: RPC_BODY,
      resolveKey: makeKeyResolver([{ ...activeKey, key: HMAC_SECRET_V2 }]),
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(wrongKey).toMatchObject({ status: "rejected", code: "invalid_signature" });
  });

  test("enforces ±5 minute clock-skew window strictly", async () => {
    const headers = await signDefault();
    const resolveKey = makeKeyResolver([activeKey]);

    const exactPastBoundary = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers,
      body: RPC_BODY,
      resolveKey,
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS + GATEWAY_MAX_CLOCK_SKEW_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(exactPastBoundary.status).toBe("verified");

    const exactFutureBoundary = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers,
      body: RPC_BODY,
      resolveKey,
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS - GATEWAY_MAX_CLOCK_SKEW_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(exactFutureBoundary.status).toBe("verified");

    const expired = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers,
      body: RPC_BODY,
      resolveKey,
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS + GATEWAY_MAX_CLOCK_SKEW_MS + 1),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(expired).toMatchObject({ status: "rejected", code: "timestamp_out_of_range" });

    const tooFarInFuture = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers,
      body: RPC_BODY,
      resolveKey,
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS - GATEWAY_MAX_CLOCK_SKEW_MS - 1),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(tooFarInFuture).toMatchObject({ status: "rejected", code: "timestamp_out_of_range" });
  });

  test("rejects replayed nonces without letting invalid signatures pollute the nonce store", async () => {
    const nonceStore = inMemoryGatewayNonceStore();
    const resolveKey = makeKeyResolver([activeKey]);
    const validHeaders = await signDefault();

    // Forged signature using the same nonce must NOT burn the nonce.
    const forged = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers: validHeaders,
      body: RPC_BODY,
      resolveKey: makeKeyResolver([{ ...activeKey, key: HMAC_SECRET_V2 }]),
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(forged).toMatchObject({ status: "rejected", code: "invalid_signature" });

    // Legitimate request still succeeds first time, then replay is rejected.
    const first = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers: validHeaders,
      body: RPC_BODY,
      resolveKey,
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(first.status).toBe("verified");

    const replay = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers: validHeaders,
      body: RPC_BODY,
      resolveKey,
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS + 10_000),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(replay).toMatchObject({ status: "rejected", code: "replayed_nonce" });

    // Different organization UUID is isolated in the nonce store.
    const otherOrgHeaders = await signGatewayRequest({
      direction: "org->gateway",
      method: "POST",
      url: RPC_URL,
      orgUuid: OTHER_ORG_UUID,
      body: RPC_BODY,
      signingKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some(TEST_NONCE),
    });
    const otherOrgVerified = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers: otherOrgHeaders,
      body: RPC_BODY,
      resolveKey,
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(otherOrgVerified.status).toBe("verified");
  });

  test("supports dual-key rotation: retiring valid before expiry, rejected at/after expiry, revoked always rejected", async () => {
    const retiringKey: GatewayVerificationKey = {
      keyId: "hmac-k1",
      scheme: "hmac-sha256",
      key: HMAC_SECRET,
      status: "retiring",
      maybeExpiresAtMs: Option.some(BASE_TIME_MS + 60_000),
    };
    const nextActiveKey: GatewayVerificationKey = {
      keyId: "hmac-k2",
      scheme: "hmac-sha256",
      key: HMAC_SECRET_V2,
      status: "active",
      maybeExpiresAtMs: Option.none(),
    };
    const resolveKey = makeKeyResolver([retiringKey, nextActiveKey]);

    const oldKeyHeaders = await signDefault();
    const newKeyHeaders = await signWith({
      direction: "org->gateway",
      timestampMs: BASE_TIME_MS,
      nonce: "nonce_rotated_key_2222",
      signingKey: { keyId: "hmac-k2", scheme: "hmac-sha256", key: HMAC_SECRET_V2 },
    });

    // Both retiring (before expiry) and new active key verify during overlap window.
    expect(
      (
        await verifyGatewayRequest({
          expectedDirection: "org->gateway",
          method: "POST",
          url: RPC_URL,
          headers: oldKeyHeaders,
          body: RPC_BODY,
          resolveKey,
          nonceStore: inMemoryGatewayNonceStore(),
          maybeNowMs: Option.some(BASE_TIME_MS + 59_999),
          maybeMaxClockSkewMs: Option.none(),
          maybeNonceTtlMs: Option.none(),
        })
      ).status,
    ).toBe("verified");

    expect(
      (
        await verifyGatewayRequest({
          expectedDirection: "org->gateway",
          method: "POST",
          url: RPC_URL,
          headers: newKeyHeaders,
          body: RPC_BODY,
          resolveKey,
          nonceStore: inMemoryGatewayNonceStore(),
          maybeNowMs: Option.some(BASE_TIME_MS + 59_999),
          maybeMaxClockSkewMs: Option.none(),
          maybeNonceTtlMs: Option.none(),
        })
      ).status,
    ).toBe("verified");

    // Retiring key at/after expiry is rejected.
    const expiredRetiring = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers: oldKeyHeaders,
      body: RPC_BODY,
      resolveKey,
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS + 60_000),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(expiredRetiring).toMatchObject({ status: "rejected", code: "key_expired" });

    // Revoked key is immediately rejected even before expiry.
    const revoked = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers: oldKeyHeaders,
      body: RPC_BODY,
      resolveKey: makeKeyResolver([{ ...retiringKey, status: "revoked" }]),
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(revoked).toMatchObject({ status: "rejected", code: "key_revoked" });

    // Unknown key is rejected.
    const unknown = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers: oldKeyHeaders,
      body: RPC_BODY,
      resolveKey: makeKeyResolver([]),
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(unknown).toMatchObject({ status: "rejected", code: "unknown_key" });
  });

  test("rejects scheme mismatch between header and registered verification key", async () => {
    const keyPair = await generateEd25519KeyPair();
    const hmacHeaders = await signDefault();
    const result = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: RPC_URL,
      headers: hmacHeaders,
      body: RPC_BODY,
      resolveKey: makeKeyResolver([{ keyId: "hmac-k1", scheme: "ed25519", key: keyPair.publicKey, status: "active", maybeExpiresAtMs: Option.none() }]),
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(result).toMatchObject({ status: "rejected", code: "scheme_mismatch" });
  });

  test("rejects missing and malformed headers", async () => {
    const baseHeaders = await signDefault();
    const resolveKey = makeKeyResolver([activeKey]);

    for (const headerName of Object.values(GATEWAY_HEADERS)) {
      const withoutHeader = Record.remove(baseHeaders, headerName);
      const res = await verifyGatewayRequest({
        expectedDirection: "org->gateway",
        method: "POST",
        url: RPC_URL,
        headers: withoutHeader,
        body: RPC_BODY,
        resolveKey,
        nonceStore: inMemoryGatewayNonceStore(),
        maybeNowMs: Option.some(BASE_TIME_MS),
        maybeMaxClockSkewMs: Option.none(),
        maybeNonceTtlMs: Option.none(),
      });
      expect(res).toMatchObject({ status: "rejected", code: "missing_header" });
    }

    const malformedCases: ReadonlyArray<{
      readonly name: string;
      readonly patch: Readonly<Record<string, string>>;
      readonly expectedCode: string;
    }> = [
      { name: "unsupported version", patch: { [GATEWAY_HEADERS.version]: "2" }, expectedCode: "unsupported_version" },
      { name: "unsupported scheme", patch: { [GATEWAY_HEADERS.scheme]: "rsa-sha256" }, expectedCode: "unsupported_scheme" },
      { name: "non-UUID org id", patch: { [GATEWAY_HEADERS.orgId]: "not-a-uuid" }, expectedCode: "invalid_org_id" },
      { name: "uppercase UUID org id", patch: { [GATEWAY_HEADERS.orgId]: ORG_UUID.toUpperCase() }, expectedCode: "invalid_org_id" },
      { name: "invalid key id", patch: { [GATEWAY_HEADERS.keyId]: "bad key\nid" }, expectedCode: "invalid_key_id" },
      { name: "non-numeric timestamp", patch: { [GATEWAY_HEADERS.timestamp]: "abc" }, expectedCode: "invalid_timestamp" },
      { name: "negative timestamp", patch: { [GATEWAY_HEADERS.timestamp]: "-100" }, expectedCode: "invalid_timestamp" },
      { name: "short nonce", patch: { [GATEWAY_HEADERS.nonce]: "short" }, expectedCode: "invalid_nonce" },
      { name: "invalid nonce chars", patch: { [GATEWAY_HEADERS.nonce]: "invalid nonce with spaces!" }, expectedCode: "invalid_nonce" },
      {
        name: "uppercase body hash",
        patch: { [GATEWAY_HEADERS.bodySha256]: baseHeaders[GATEWAY_HEADERS.bodySha256].toUpperCase() },
        expectedCode: "invalid_body_hash",
      },
      { name: "short body hash", patch: { [GATEWAY_HEADERS.bodySha256]: "deadbeef" }, expectedCode: "invalid_body_hash" },
      {
        name: "padded signature",
        patch: { [GATEWAY_HEADERS.signature]: `${baseHeaders[GATEWAY_HEADERS.signature]}=` },
        expectedCode: "invalid_signature_format",
      },
      { name: "wrong-length signature", patch: { [GATEWAY_HEADERS.signature]: "AAAA" }, expectedCode: "invalid_signature_format" },
    ];

    for (const entry of malformedCases) {
      const result = await verifyGatewayRequest({
        expectedDirection: "org->gateway",
        method: "POST",
        url: RPC_URL,
        headers: { ...baseHeaders, ...entry.patch },
        body: RPC_BODY,
        resolveKey,
        nonceStore: inMemoryGatewayNonceStore(),
        maybeNowMs: Option.some(BASE_TIME_MS),
        maybeMaxClockSkewMs: Option.none(),
        maybeNonceTtlMs: Option.none(),
      });
      expect({ case: entry.name, status: result.status, code: result.status === "rejected" ? result.code : "" }).toEqual({
        case: entry.name,
        status: "rejected",
        code: entry.expectedCode,
      });
    }
  });

  test("signGatewayRequest validates inputs up front", async () => {
    await expect(
      signGatewayRequest({
        direction: "org->gateway",
        method: "POST",
        url: RPC_URL,
        orgUuid: "not-a-uuid",
        body: RPC_BODY,
        signingKey,
        maybeTimestampMs: Option.some(BASE_TIME_MS),
        maybeNonce: Option.some(TEST_NONCE),
      }),
    ).rejects.toThrow("Invalid organization UUID");

    await expect(
      signGatewayRequest({
        direction: "org->gateway",
        method: "POST",
        url: RPC_URL,
        orgUuid: ORG_UUID,
        body: RPC_BODY,
        signingKey: { keyId: "bad key", scheme: "hmac-sha256", key: HMAC_SECRET },
        maybeTimestampMs: Option.some(BASE_TIME_MS),
        maybeNonce: Option.some(TEST_NONCE),
      }),
    ).rejects.toThrow("Invalid signing key ID");

    await expect(
      signGatewayRequest({
        direction: "org->gateway",
        method: "POST",
        url: RPC_URL,
        orgUuid: ORG_UUID,
        body: RPC_BODY,
        signingKey: { keyId: "hmac-empty", scheme: "hmac-sha256", key: new Uint8Array(0) },
        maybeTimestampMs: Option.some(BASE_TIME_MS),
        maybeNonce: Option.some(TEST_NONCE),
      }),
    ).rejects.toThrow("must not be empty");
  });
});
