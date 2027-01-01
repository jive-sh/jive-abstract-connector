import { describe, expect, test } from "bun:test";
import { Option, Result, Schema } from "effect";
import { carries, isRefused } from "./answers";
import { bindingOf } from "./core-engine";
import { CONNECTOR_OAUTH_CALLBACK_PATH } from "./declaration";
import {
  ConnectorOAuthDeclarationSchema,
  createInMemoryOAuthClientSecretsStore,
  createOAuthClientManager,
  decodeConnectorOAuthDeclaration,
  encodeConnectorOAuthDeclaration,
  OAUTH_CLIENTS_SCHEMA_SQL,
  oauthClientBindingOf,
  oauthClientSecretsOf,
  oauthClientSetupStep,
  openOAuthClientCredentials,
  sealOAuthClientCredentials,
  validateConnectorOAuthDeclaration,
  type ConnectorOAuthDeclaration,
} from "./oauth-clients";
import { openCredential, sealCredential } from "./sealing";

const expectEqual = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);

const TEST_KEY_V1 = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(11)))}`;
const TEST_KEY_V2 = `2:${btoa(String.fromCharCode(...new Uint8Array(32).fill(22)))}`;

const googleOAuthDeclaration: ConnectorOAuthDeclaration = {
  method: "oauth",
  label: "Google Workspace",
  redirectPaths: [CONNECTOR_OAUTH_CALLBACK_PATH],
  docsUrl: "https://console.cloud.google.com/apis/credentials",
  requiresClientSecret: true,
  setupInstructions: "Create an OAuth 2.0 Web application client in Google Cloud Console and add the redirect URI.",
};

const publicPkceDeclaration: ConnectorOAuthDeclaration = {
  method: "public-pkce",
  label: "Public PKCE",
  redirectPaths: [CONNECTOR_OAUTH_CALLBACK_PATH, "/connectors/oauth/callback/public"],
  docsUrl: "https://developers.example.com/oauth/pkce",
  requiresClientSecret: false,
  setupInstructions: "Register a public OAuth 2.0 PKCE client without a client secret.",
};

describe("ConnectorOAuthDeclarationSchema", () => {
  test("accepts and round-trips valid confidential and public PKCE declarations", () => {
    for (const declaration of [googleOAuthDeclaration, publicPkceDeclaration]) {
      const validated = validateConnectorOAuthDeclaration(declaration);
      expect(validated).toEqual(Result.succeed(declaration));
      const decoded = decodeConnectorOAuthDeclaration(declaration);
      expectEqual(decoded, declaration);
      const encoded = encodeConnectorOAuthDeclaration(decoded);
      expectEqual(encoded, declaration);
      expect(Schema.is(ConnectorOAuthDeclarationSchema)(encoded)).toBe(true);
    }
  });

  describe("rejects invalid declarations", () => {
    test.each([
      {
        name: "non-HTTPS http:// docsUrl",
        candidate: { ...googleOAuthDeclaration, docsUrl: "http://console.cloud.google.com/apis/credentials" },
      },
      {
        name: "javascript: docsUrl",
        candidate: { ...googleOAuthDeclaration, docsUrl: "javascript:alert(1)" },
      },
      {
        name: "HTTPS docsUrl with embedded credentials",
        candidate: { ...googleOAuthDeclaration, docsUrl: "https://user:pass@console.cloud.google.com/apis/credentials" },
      },
      {
        name: "malformed docsUrl",
        candidate: { ...googleOAuthDeclaration, docsUrl: "not-a-url" },
      },
      {
        name: "redirectPath missing leading slash",
        candidate: { ...googleOAuthDeclaration, redirectPaths: ["connectors/oauth/callback"] },
      },
      {
        name: "protocol-relative // redirectPath",
        candidate: { ...googleOAuthDeclaration, redirectPaths: ["//evil.example.com/callback"] },
      },
      {
        name: "redirectPath with parent traversal",
        candidate: { ...googleOAuthDeclaration, redirectPaths: ["/connectors/../admin"] },
      },
      {
        name: "redirectPath with query string",
        candidate: { ...googleOAuthDeclaration, redirectPaths: ["/connectors/oauth/callback?next=1"] },
      },
      {
        name: "empty redirectPaths array",
        candidate: { ...googleOAuthDeclaration, redirectPaths: [] },
      },
      {
        name: "duplicate redirectPaths entries",
        candidate: { ...googleOAuthDeclaration, redirectPaths: [CONNECTOR_OAUTH_CALLBACK_PATH, CONNECTOR_OAUTH_CALLBACK_PATH] },
      },
      {
        name: "uppercase method slug",
        candidate: { ...googleOAuthDeclaration, method: "OAuth" },
      },
      {
        name: "underscore method slug",
        candidate: { ...googleOAuthDeclaration, method: "oauth_client" },
      },
      {
        name: "empty method slug",
        candidate: { ...googleOAuthDeclaration, method: "" },
      },
      {
        name: "blank label",
        candidate: { ...googleOAuthDeclaration, label: "   " },
      },
      {
        name: "blank setupInstructions",
        candidate: { ...googleOAuthDeclaration, setupInstructions: " \n\t " },
      },
    ])("rejects $name", ({ candidate }) => {
      expect(Result.isFailure(validateConnectorOAuthDeclaration(candidate))).toBe(true);
      expect(Schema.is(ConnectorOAuthDeclarationSchema)(candidate)).toBe(false);
      expect(() => decodeConnectorOAuthDeclaration(candidate)).toThrow();
    });
  });
});

describe("sealOAuthClientCredentials and openOAuthClientCredentials", () => {
  test("round-trips confidential credentials with clientSecret and public PKCE credentials without clientSecret", async () => {
    const confidentialSecret = "GOCSPX-super-secret-value-12345";
    const confidentialSealed = await sealOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "org-alpha",
      system: "google",
      method: "oauth",
      credentials: { clientId: "google-client-id.apps.googleusercontent.com", maybeClientSecret: Option.some(confidentialSecret) },
      requiresClientSecret: true,
    });
    expect(isRefused(confidentialSealed)).toBe(false);
    if (isRefused(confidentialSealed)) return;

    expect(confidentialSealed.clientId).toBe("google-client-id.apps.googleusercontent.com");
    expect(confidentialSealed.hasClientSecret).toBe(true);
    expect(confidentialSealed.keyVersion).toBe(1);
    expect(carries(confidentialSealed, [confidentialSecret])).toBe(false);

    const confidentialOpened = await openOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "org-alpha",
      system: "google",
      method: "oauth",
      value: { sealed: confidentialSealed.sealed, keyVersion: confidentialSealed.keyVersion },
    });
    expect(isRefused(confidentialOpened)).toBe(false);
    if (isRefused(confidentialOpened)) return;

    expectEqual(confidentialOpened, {
      clientId: "google-client-id.apps.googleusercontent.com",
      maybeClientSecret: Option.some(confidentialSecret),
    });
    expect(oauthClientSecretsOf(confidentialOpened)).toEqual([confidentialSecret]);

    const publicSealed = await sealOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "org-alpha",
      system: "google",
      method: "public-pkce",
      credentials: { clientId: "public-pkce-client-id", maybeClientSecret: Option.none() },
      requiresClientSecret: false,
    });
    expect(isRefused(publicSealed)).toBe(false);
    if (isRefused(publicSealed)) return;

    expect(publicSealed.hasClientSecret).toBe(false);
    const publicOpened = await openOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "org-alpha",
      system: "google",
      method: "public-pkce",
      value: { sealed: publicSealed.sealed, keyVersion: publicSealed.keyVersion },
    });
    expect(isRefused(publicOpened)).toBe(false);
    if (isRefused(publicOpened)) return;

    expectEqual(publicOpened, {
      clientId: "public-pkce-client-id",
      maybeClientSecret: Option.none(),
    });
    expect(oauthClientSecretsOf(publicOpened)).toEqual([]);
  });

  test("enforces cryptographic AAD isolation across organization, system, method, and regular user connection blobs", async () => {
    expect(oauthClientBindingOf("orgA", "google", "oauth")).toBe(JSON.stringify(["oauth-client", "orgA", "google", "oauth"]));
    expect(oauthClientBindingOf("orgA", "google", "oauth")).not.toBe(bindingOf("orgA", "google"));

    const sealed = await sealOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "orgA",
      system: "google",
      method: "oauth",
      credentials: { clientId: "client-a", maybeClientSecret: Option.some("secret-a") },
      requiresClientSecret: true,
    });
    expect(isRefused(sealed)).toBe(false);
    if (isRefused(sealed)) return;

    const wrongOrg = await openOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "orgB",
      system: "google",
      method: "oauth",
      value: sealed,
    });
    expect(isRefused(wrongOrg)).toBe(true);

    const wrongSystem = await openOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "orgA",
      system: "jira",
      method: "oauth",
      value: sealed,
    });
    expect(isRefused(wrongSystem)).toBe(true);

    const wrongMethod = await openOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "orgA",
      system: "google",
      method: "public-pkce",
      value: sealed,
    });
    expect(isRefused(wrongMethod)).toBe(true);

    const openedAsUserConnection = await openCredential(
      Option.some(TEST_KEY_V1),
      { sealed: sealed.sealed, keyVersion: sealed.keyVersion },
      bindingOf("orgA", "google"),
    );
    expect(openedAsUserConnection).toBe("unreadable");

    // Reverse direction: a regular user connection blob cannot open as an OAuth client blob.
    const userConnectionBlob = await sealCredential(
      Option.some(TEST_KEY_V1),
      JSON.stringify({ clientId: "spoofed", clientSecret: "spoofed-secret" }),
      bindingOf("orgA", "google"),
    );
    expect(typeof userConnectionBlob).toBe("object");
    if (typeof userConnectionBlob === "string") return;

    const openedAsOAuthClient = await openOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "orgA",
      system: "google",
      method: "oauth",
      value: userConnectionBlob,
    });
    expect(isRefused(openedAsOAuthClient)).toBe(true);

    // Key version mismatch refuses cleanly without leaking secret.
    const wrongVersion = await openOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V2),
      organization: "orgA",
      system: "google",
      method: "oauth",
      value: sealed,
    });
    expect(isRefused(wrongVersion)).toBe(true);
    expect(carries(wrongVersion, ["secret-a"])).toBe(false);
  });

  test("refuses missing key or malformed credentials with secret-free refusals", async () => {
    const secret = "super-sensitive-oauth-secret-xyz";
    const missingKey = await sealOAuthClientCredentials({
      maybeConnectionKey: Option.none(),
      organization: "orgA",
      system: "google",
      method: "oauth",
      credentials: { clientId: "client-a", maybeClientSecret: Option.some(secret) },
      requiresClientSecret: true,
    });
    expect(isRefused(missingKey)).toBe(true);
    expect(carries(missingKey, [secret])).toBe(false);

    const untrimmedSecret = await sealOAuthClientCredentials({
      maybeConnectionKey: Option.some(TEST_KEY_V1),
      organization: "orgA",
      system: "google",
      method: "oauth",
      credentials: { clientId: "client-a", maybeClientSecret: Option.some(` ${secret} `) },
      requiresClientSecret: true,
    });
    expect(isRefused(untrimmedSecret)).toBe(true);
    expect(carries(untrimmedSecret, [secret])).toBe(false);
  });
});

describe("createOAuthClientManager", () => {
  test("manages lifecycle: status before/after configure, secret-free status, resolveForRuntime, rotation, and remove", async () => {
    const store = createInMemoryOAuthClientSecretsStore();
    let nowMs = 1_700_000_000_000;
    const manager = createOAuthClientManager(
      {
        system: "google",
        declarations: [googleOAuthDeclaration, publicPkceDeclaration],
        store,
        maybeConnectionKey: () => Option.some(TEST_KEY_V1),
      },
      () => nowMs,
    );

    const initialStatus = await manager.status({ organization: "org-1", method: "oauth" });
    expectEqual(initialStatus, { configured: false });

    const maybeBeforeConfigure = await manager.resolveForRuntime({ organization: "org-1", method: "oauth" });
    expectEqual(maybeBeforeConfigure, Option.none());

    const secretOne = "GOCSPX-org1-initial-secret";
    const configured = await manager.configure({
      organization: "org-1",
      method: "oauth",
      clientId: "org1-client-id-v1",
      maybeClientSecret: Option.some(secretOne),
    });
    expectEqual(configured, {
      configured: true,
      clientId: "org1-client-id-v1",
      hasClientSecret: true,
      updatedAt: 1_700_000_000_000,
    });
    expect(carries(configured, [secretOne])).toBe(false);
    expect("clientSecret" in configured).toBe(false);
    expect("maybeClientSecret" in configured).toBe(false);

    const statusAfter = await manager.status({ organization: "org-1", method: "oauth" });
    expectEqual(statusAfter, {
      configured: true,
      clientId: "org1-client-id-v1",
      hasClientSecret: true,
      updatedAt: 1_700_000_000_000,
    });
    expect(carries(statusAfter, [secretOne])).toBe(false);
    expect("clientSecret" in statusAfter).toBe(false);
    expect("sealed" in statusAfter).toBe(false);

    // Other organizations remain unconfigured.
    expectEqual(await manager.status({ organization: "org-2", method: "oauth" }), { configured: false });

    const maybeResolved = await manager.resolveForRuntime({ organization: "org-1", method: "oauth" });
    expectEqual(
      maybeResolved,
      Option.some({
        clientId: "org1-client-id-v1",
        maybeClientSecret: Option.some(secretOne),
      }),
    );

    // Rotate credentials and verify updated status + opened values.
    nowMs = 1_700_000_060_000;
    const secretTwo = "GOCSPX-org1-rotated-secret";
    const rotated = await manager.configure({
      organization: "org-1",
      method: "oauth",
      clientId: "org1-client-id-v2",
      maybeClientSecret: Option.some(secretTwo),
    });
    expectEqual(rotated, {
      configured: true,
      clientId: "org1-client-id-v2",
      hasClientSecret: true,
      updatedAt: 1_700_000_060_000,
    });
    expect(carries(rotated, [secretOne, secretTwo])).toBe(false);
    expectEqual(
      await manager.resolveForRuntime({ organization: "org-1", method: "oauth" }),
      Option.some({
        clientId: "org1-client-id-v2",
        maybeClientSecret: Option.some(secretTwo),
      }),
    );

    // Remove clears credentials cleanly.
    expectEqual(await manager.remove({ organization: "org-1", method: "oauth" }), { removed: true });
    expectEqual(await manager.remove({ organization: "org-1", method: "oauth" }), { removed: false });
    expectEqual(await manager.status({ organization: "org-1", method: "oauth" }), { configured: false });
    expectEqual(await manager.resolveForRuntime({ organization: "org-1", method: "oauth" }), Option.none());
  });

  test("refuses missing clientSecret when requiresClientSecret is true and rejects empty whitespace secrets", async () => {
    const store = createInMemoryOAuthClientSecretsStore();
    const manager = createOAuthClientManager({
      system: "google",
      declarations: [googleOAuthDeclaration, publicPkceDeclaration],
      store,
      maybeConnectionKey: () => Option.some(TEST_KEY_V1),
    });

    const missingSecret = await manager.configure({
      organization: "org-1",
      method: "oauth",
      clientId: "org1-client-id",
      maybeClientSecret: Option.none(),
    });
    expect(isRefused(missingSecret)).toBe(true);
    if (isRefused(missingSecret)) {
      expect(missingSecret.reason).toContain("secret is required");
    }

    for (const invalidSecret of ["", "   ", "\t\n", " leading-space", "trailing-space "]) {
      const rejected = await manager.configure({
        organization: "org-1",
        method: "oauth",
        clientId: "org1-client-id",
        maybeClientSecret: Option.some(invalidSecret),
      });
      expect(isRefused(rejected)).toBe(true);
      if (invalidSecret.trim().length > 0) {
        expect(carries(rejected, [invalidSecret.trim()])).toBe(false);
      }

      const rejectedOnPublic = await manager.configure({
        organization: "org-1",
        method: "public-pkce",
        clientId: "public-client-id",
        maybeClientSecret: Option.some(invalidSecret),
      });
      expect(isRefused(rejectedOnPublic)).toBe(true);
    }

    // Empty or untrimmed clientId is refused.
    for (const invalidClientId of ["", "   ", " client-id", "client-id "]) {
      const rejected = await manager.configure({
        organization: "org-1",
        method: "public-pkce",
        clientId: invalidClientId,
        maybeClientSecret: Option.none(),
      });
      expect(isRefused(rejected)).toBe(true);
    }

    // Public PKCE method succeeds with Option.none() clientSecret.
    const publicConfigured = await manager.configure({
      organization: "org-1",
      method: "public-pkce",
      clientId: "public-client-id",
      maybeClientSecret: Option.none(),
    });
    expect(isRefused(publicConfigured)).toBe(false);
    if (!isRefused(publicConfigured)) {
      expect(publicConfigured.hasClientSecret).toBe(false);
    }
    expectEqual(
      await manager.resolveForRuntime({ organization: "org-1", method: "public-pkce" }),
      Option.some({ clientId: "public-client-id", maybeClientSecret: Option.none() }),
    );
  });

  test("refuses unknown methods and tampered stored records", async () => {
    const store = createInMemoryOAuthClientSecretsStore();
    const manager = createOAuthClientManager({
      system: "google",
      declarations: [googleOAuthDeclaration],
      store,
      maybeConnectionKey: () => Option.some(TEST_KEY_V1),
    });

    expect(isRefused(await manager.status({ organization: "org-1", method: "unknown-method" }))).toBe(true);
    expect(isRefused(await manager.remove({ organization: "org-1", method: "unknown-method" }))).toBe(true);
    expect(isRefused(await manager.resolveForRuntime({ organization: "org-1", method: "unknown-method" }))).toBe(true);

    const configured = await manager.configure({
      organization: "org-1",
      method: "oauth",
      clientId: "real-client-id",
      maybeClientSecret: Option.some("real-secret"),
    });
    expect(isRefused(configured)).toBe(false);

    // Tamper with stored clientId metadata while keeping original sealed blob.
    const maybeStored = await store.read("org-1", "google", "oauth");
    expect(Option.isSome(maybeStored)).toBe(true);
    if (Option.isNone(maybeStored)) return;
    await store.upsert({ ...maybeStored.value, clientId: "tampered-client-id" });

    const maybeTampered = await manager.resolveForRuntime({ organization: "org-1", method: "oauth" });
    expect(isRefused(maybeTampered)).toBe(true);
  });

  test("rejects duplicate method declarations on manager construction", () => {
    const store = createInMemoryOAuthClientSecretsStore();
    expect(() =>
      createOAuthClientManager({
        system: "google",
        declarations: [googleOAuthDeclaration, googleOAuthDeclaration],
        store,
        maybeConnectionKey: () => Option.some(TEST_KEY_V1),
      }),
    ).toThrow('duplicate OAuth client declaration for method "oauth"');
  });
});

describe("oauthClientSetupStep and OAUTH_CLIENTS_SCHEMA_SQL", () => {
  test("builds flat setup step descriptor compatible with setup-flow", () => {
    const step = oauthClientSetupStep(googleOAuthDeclaration);
    expectEqual(step, {
      id: "oauth-client",
      kind: "oauth-client",
      title: "Configure Google Workspace OAuth client",
      doneTitle: "Google Workspace OAuth client configured",
      description: googleOAuthDeclaration.setupInstructions,
      method: "oauth",
      redirectPaths: [CONNECTOR_OAUTH_CALLBACK_PATH],
      docsUrl: "https://console.cloud.google.com/apis/credentials",
      requiresClientSecret: true,
      setupInstructions: googleOAuthDeclaration.setupInstructions,
    });

    expect(() => oauthClientSetupStep({ ...googleOAuthDeclaration, docsUrl: "http://insecure.example.com" })).toThrow();
  });

  test("defines D1/Workers SQL table connector_oauth_clients without any plaintext client_secret column", () => {
    expect(OAUTH_CLIENTS_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS connector_oauth_clients");
    expect(OAUTH_CLIENTS_SCHEMA_SQL).toContain("PRIMARY KEY (organization, system, method)");
    expect(OAUTH_CLIENTS_SCHEMA_SQL).toContain("sealed TEXT NOT NULL");
    expect(OAUTH_CLIENTS_SCHEMA_SQL).toContain("has_client_secret INTEGER NOT NULL");
    expect(OAUTH_CLIENTS_SCHEMA_SQL).not.toMatch(/^\s*client_secret\b/m);
  });
});
