import { beforeEach, describe, expect, test } from "bun:test";
import { createHash, createPublicKey, verify } from "node:crypto";
import { actionGeneric, createFunctionHandle } from "convex/server";
import { v } from "convex/values";
import { Array as Arr, Effect, Option, Schema, Struct, flow, pipe } from "effect";
import { Base64Url } from "effect/encoding";
import { defineProvider, defineResourceType, segmentedId } from "jive-abstract-resource-provider";
import {
  JOB,
  ORGANIZATION,
  action,
  callsOn,
  connectedIn,
  importable,
  may,
  mutation,
  query,
  startBackend,
  withSampleSystem,
  type Backend,
} from "../../testing/backend";
import {
  REPOSITORIES,
  SAMPLE_SITE,
  behaviour,
  codedFailure,
  ending,
  failure,
  lasting,
  sampleHost,
  samplePasskeyStep,
  sampleSecondToken,
  sampleSystem,
  sampleToken,
  usual,
} from "../../testing/sample/system";
import { defineConnector, reachIncludes } from "./connector";
import { buildOrganizationPasskeyAssertion, recordSetupStep, signWithOrganizationPasskey } from "./passkeys";
import type { ResourcePickerSessionDescriptor } from "./resource-picker";
import { organizationSshKeyStep } from "./ssh-key-step";
import { signInExpired, type ConnectorSystem, type OrganizationSshKeyAutomation, type ResourcePickerSetupStep } from "./system";

/** What an organization is told about each account: its status, what changes it, and how a setup step is completed. */

const connectorWith = (setupSteps: typeof sampleSystem.setupSteps) =>
  defineConnector({ providers: [sampleHost], system: { ...sampleSystem, setupSteps }, requireAccountActivation: () => false });
const connector = connectorWith([samplePasskeyStep]);

const SIGNER_KEY = "the-connector's-own-key";

/** What the organization's server was asked to sign, and the bytes of each. */
const signed: Array<unknown> = [];
const signedBytesSeen: Array<Uint8Array> = [];

/** The organization's passkey in these tests: a P-256 key the server signs with as WebCrypto does, `r || s`. */
const passkey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const passkeyPublicKey = createPublicKey({ key: await crypto.subtle.exportKey("jwk", passkey.publicKey), format: "jwk" });
const signedByPasskey = (bytes: ArrayBuffer): Promise<ArrayBuffer> => crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, passkey.privateKey, bytes);
/** What the server answers with; a test may make it answer what no passkey gives. */
const server = { signature: signedByPasskey };

const serverModule = {
  sign: actionGeneric({
    args: { key: v.string(), rpId: v.string(), credentialId: v.optional(v.string()), signedBytes: v.bytes() },
    handler: async (_ctx, { signedBytes, ...asked }) => {
      signed.push(asked);
      signedBytesSeen.push(new Uint8Array(signedBytes));
      if (asked.rpId !== SAMPLE_SITE) throw new Error(`refused ${asked.key}`);
      return { credentialId: "credential", signature: await server.signature(signedBytes) };
    },
  }),
  handle: actionGeneric({ args: {}, handler: async () => await createFunctionHandle(action("server:sign")) }),
};

withSampleSystem();
let t: Backend;
let on: ReturnType<typeof callsOn>;
const use = (backend: Backend) => {
  t = backend;
  on = callsOn(t);
};
beforeEach(() => {
  signed.length = 0;
  signedBytesSeen.length = 0;
  server.signature = signedByPasskey;
  use(startBackend({}));
});

/** The sample connector whose accounts have a setup step, beside an organization's server that signs. */
const useSetupStep = () =>
  use(
    startBackend({
      "/convex/connection.ts": async () => connector.connection,
      "/convex/repositories.ts": async () => connector.resourceType("repository"),
      "/convex/server.ts": async () => serverModule,
    }),
  );

const connect = async (code = "lasting"): Promise<string> => await on.connect(code);

const Accounts = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ connection: Schema.String, status: Schema.Unknown, setup: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })),
);
const accounts = async (organization = "org") => Accounts(await t.query(query("connection:forOrganization"), { organization }));
/** The account `connection` names in the organization's list; throws when it isn't there. */
const accountOf = async (connection: string, organization = "org") =>
  Option.getOrThrow(Arr.findFirst(await accounts(organization), (one) => one.connection === connection));
const statusOf = async (connection: string, organization = "org") => (await accountOf(connection, organization)).status;
const setupOf = async (connection: string) => Option.getOrThrow(Arr.head((await accountOf(connection)).setup));
const sealedNow = async () => (await on.stored()).sealed;
const completedSteps = () => t.run((ctx) => ctx.db.query("completedSetupSteps").withIndex("by_creation_time").take(256));

const EXPIRED = { _tag: "SignInExpired" };
const CONNECTED = { _tag: "Connected" };
const INCOMPLETE = { _tag: "SetupIncomplete", missing: ["passkey"] };
const expire = () => Effect.fail(signInExpired);

describe("a sign-in the system no longer accepts", () => {
  test("found by a call marks the account expired, and answers in fixed words that hold nothing of it", async () => {
    const id = await connect();
    expect(await statusOf(id)).toEqual(CONNECTED);
    behaviour.get = expire;
    const answer = await on.get(id);
    expect(answer).toEqual({ status: "refused", reason: "get on the repository failed: the account's sign-in is no longer accepted; sign in again" });
    expect(await statusOf(id)).toEqual(EXPIRED);
    expect(JSON.stringify([answer, await accounts()])).not.toContain(sampleToken);
  });

  test("found by a credential for a job, or by a cleanup, marks it too", async () => {
    const id = await connect();
    behaviour.issue = expire;
    const asked = { connection: id, organization: ORGANIZATION, grant: may("read", "acme/site"), job: JOB };
    expect(await t.action(action("connection:issue"), asked)).toMatchObject({ status: "refused" });
    expect(await statusOf(id)).toEqual(EXPIRED);
    await connect();
    expect(await statusOf(id)).toEqual(CONNECTED);
    const cleaned = await t.action((ctx) =>
      connector.maintainStoredResource(ctx, { connection: id, organization: "org", resourceType: "repository", id: "acme/site" }, expire),
    );
    expect(cleaned).toMatchObject({ status: "refused" });
    expect(await statusOf(id)).toEqual(EXPIRED);
  });

  test("found by a renewal marks it, and a later renewal the system accepts clears it", async () => {
    const id = await connect("expiring");
    behaviour.refresh = expire;
    expect(await on.get(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await statusOf(id)).toEqual(EXPIRED);
    behaviour.refresh = usual.refresh;
    expect(await on.get(id)).toMatchObject({ status: "found" });
    expect(await statusOf(id)).toEqual(CONNECTED);
  });

  test("is cleared by signing in to the same account again, which keeps the rest of the connection", async () => {
    const id = await connect();
    const before = await on.stored();
    behaviour.get = expire;
    await on.get(id);
    expect(await statusOf(id)).toEqual(EXPIRED);
    expect(await connect()).toBe(id);
    expect(await statusOf(id)).toEqual(CONNECTED);
    expect(await on.stored()).toEqual({ ...before, sealed: expect.any(String), connectedAt: expect.any(Number) });
  });

  test("leaves the organization's other accounts as they are", async () => {
    const first = await connect();
    const second = await connect("second");
    behaviour.get = ({ token }) => (token === sampleToken ? expire() : Effect.succeed({ status: "missing" }));
    await on.get(first);
    await on.get(second);
    expect(await statusOf(first)).toEqual(EXPIRED);
    expect(await statusOf(second)).toEqual(CONNECTED);
  });
});

describe("a failure that says nothing of the sign-in", () => {
  test.each([
    { name: "a failure in the system's words", make: () => Effect.fail(failure("it answered 403")) },
    { name: "a failure whose code names an expiry", make: () => Effect.fail(codedFailure("no", "SignInExpired")) },
    {
      name: "a throw",
      make: () => {
        throw new Error("SignInExpired");
      },
    },
    { name: "a defect", make: () => Effect.die(signInExpired) },
    { name: "an answer shaped like an expiry", make: () => Effect.succeed(signInExpired) },
  ])("keeps the account connected after $name, on a call and on a renewal", async ({ make }) => {
    const once = await connect();
    behaviour.get = make;
    expect(await on.get(once)).toMatchObject({ status: "refused" });
    expect(await statusOf(once)).toEqual(CONNECTED);
    behaviour.get = usual.get;
    const renewable = await connect("expiring");
    behaviour.refresh = make;
    expect(await on.get(renewable)).toMatchObject({ status: "refused" });
    expect(await statusOf(renewable)).toEqual(CONNECTED);
  });
});

describe("a late failure of an older credential", () => {
  test("never marks a sign-in stored while the call was under way", async () => {
    const id = await connect();
    const was = await sealedNow();
    behaviour.get = () =>
      Effect.gen(function* () {
        // The owner signs in to the same account while the call with the old credential is still running.
        behaviour.exchange = () =>
          Effect.succeed({ covers: [REPOSITORIES], account: { id: "account-of-lasting", name: "Sample" }, credential: lasting(sampleSecondToken) });
        expect(yield* Effect.promise(() => connect("second"))).toBe(id);
        return yield* expire();
      });
    expect(await on.get(id)).toMatchObject({ status: "refused" });
    expect(await sealedNow()).not.toBe(was);
    expect(await statusOf(id)).toEqual(CONNECTED);
  });

  test("never marks a credential renewed since", async () => {
    const id = await connect("expiring");
    const was = await sealedNow();
    expect(await on.get(id)).toMatchObject({ status: "found" });
    expect(await sealedNow()).not.toBe(was);
    await t.mutation(mutation("connection:expireSignIn"), { connection: id, was });
    expect(await statusOf(id)).toEqual(CONNECTED);
    await t.mutation(mutation("connection:expireSignIn"), { connection: id, was: await sealedNow() });
    expect(await statusOf(id)).toEqual(EXPIRED);
  });
});

describe("a setup step", () => {
  beforeEach(useSetupStep);
  const complete = (connection: string, organization = "org", step = "passkey") =>
    t.action(action("connection:completeSetupStep"), { connection, organization, step });
  const prove = () => {
    behaviour.prove = () => Effect.void;
  };

  test("is named in the status, with what the person does, until it is proven", async () => {
    const id = await connect();
    expect(await statusOf(id)).toEqual(INCOMPLETE);
    expect(await setupOf(id)).toEqual({
      _tag: "OrganizationPasskey",
      step: "passkey",
      rpId: SAMPLE_SITE,
      instructions: "Add org's key",
      url: `https://${SAMPLE_SITE}/keys`,
      signerConfigured: false,
    });
    prove();
    expect(await complete(id)).toEqual({ status: "completed" });
    expect(await statusOf(id)).toEqual(CONNECTED);
    expect(await setupOf(id)).toMatchObject({ completedAt: expect.any(Number) });
  });

  test("has no url where the account has no page", async () => {
    expect("url" in (await setupOf(await connect("pageless")))).toBe(false);
  });

  test("stays incomplete when the system shows no proof, whoever asks", async () => {
    const id = await connect();
    expect(await complete(id)).toEqual({ status: "refused", reason: "the sample has no such key" });
    behaviour.prove = ({ token }) => Effect.fail(failure(`it said ${token}`));
    expect(await complete(id)).toEqual({ status: "refused", reason: "checking the setup step failed" });
    expect(await statusOf(id)).toEqual(INCOMPLETE);
  });

  test("is refused for a step the connector doesn't declare, and missing for another organization's account", async () => {
    const id = await connect();
    prove();
    expect(await complete(id, "org", "other")).toEqual({ status: "refused", reason: 'sample has no setup step "other"' });
    expect(await complete(id, "other-org")).toEqual({ status: "missing" });
    await t.mutation(mutation("connection:recordSetupStep"), { connection: id, organization: "other-org", step: "passkey" });
    await t.mutation(mutation("connection:recordSetupStep"), { connection: id, organization: "org", step: "other" });
    expect(await completedSteps()).toEqual([]);
    expect(await statusOf(id)).toEqual(INCOMPLETE);
  });

  test("never advertises or runs SSH automation on a passkey step", async () => {
    const connection = await connect();
    expect("canAutomate" in (await setupOf(connection))).toBe(false);
    const args = { connection, organization: "org", step: "passkey", sshPublicKey: "unused" };
    const refused = { status: "refused", reason: 'the setup step "passkey" does not support automated setup' };
    expect(await t.action(action("connection:startSetupStep"), args)).toEqual(refused);
    expect(await t.action(action("connection:pollSetupStep"), { ...args, requestId: "request" })).toEqual(refused);
    expect(await completedSteps()).toEqual([]);
  });

  test("an expired sign-in outranks a missing step, and is found by the check itself", async () => {
    const id = await connect();
    behaviour.prove = expire;
    expect(await complete(id)).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await statusOf(id)).toEqual(EXPIRED);
  });

  test("stays done across a new sign-in, and is forgotten with the account", async () => {
    const id = await connect();
    prove();
    await complete(id);
    expect(await connect()).toBe(id);
    expect(await statusOf(id)).toEqual(CONNECTED);
    expect(await on.disconnect(id)).toEqual({ status: "disconnected" });
    expect(await completedSteps()).toEqual([]);
    expect(await statusOf(await connect())).toEqual(INCOMPLETE);
  });

  test("done by one organization isn't done for another sharing the sign-in, and is forgotten when that one leaves", async () => {
    const org = { organization: "org", reach: ["acme"] };
    const other = { organization: "other-org", reach: ["other"] };
    const { connection: id } = connectedIn(await on.share("lasting", [org, other], "owner"));
    prove();
    expect(await complete(id)).toEqual({ status: "completed" });
    expect(await statusOf(id)).toEqual(CONNECTED);
    expect(await statusOf(id, "other-org")).toEqual(INCOMPLETE);
    expect(await complete(id, "other-org")).toEqual({ status: "completed" });
    await on.disconnect(id);
    expect(await completedSteps()).toMatchObject([{ organization: "other-org" }]);
    await on.share("lasting", [org], "owner");
    expect(await completedSteps()).toEqual([]);
  });

  test("can be recorded by the connector's own proof, once", async () => {
    const id = await connect();
    const record = () => t.action((ctx) => Effect.runPromise(recordSetupStep(ctx, { connection: id, organization: "org", step: "passkey" })));
    await record();
    await record();
    expect(await statusOf(id)).toEqual(CONNECTED);
    expect(await completedSteps()).toHaveLength(1);
  });

  test("two of one name can't be declared", () => {
    expect(() => connectorWith([samplePasskeyStep, samplePasskeyStep])).toThrow("same name");
  });
});

describe("an organization SSH key setup step", () => {
  const SSH_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockOrganizationKeyData12345678901234567890 jive.sh";
  const seenKeys: Array<string> = [];
  let maybeAcceptedKey = Option.none<string>();

  const sshStep = organizationSshKeyStep<string>({
    step: "sshKey",
    host: SAMPLE_SITE,
    keyTitle: ({ organization }) => `Jive - ${organization}`,
    instructions: ({ organization }) => `Add ${organization}'s SSH key as auth and signing`,
    pagePathSegmentsOf: ({ account }) => (account.id === "account-of-pageless" ? Option.none() : Option.some(["settings", "ssh", "new"])),
    prove: ({ sshPublicKey }) =>
      Effect.suspend(() => {
        seenKeys.push(sshPublicKey);
        return Option.contains(maybeAcceptedKey, sshPublicKey) ? Effect.void : Effect.fail(failure("the sample is missing that SSH key"));
      }),
  });
  const sshConnector = connectorWith([sshStep]);

  beforeEach(() => {
    seenKeys.length = 0;
    maybeAcceptedKey = Option.none();
    use(
      startBackend({
        "/convex/connection.ts": async () => sshConnector.connection,
        "/convex/repositories.ts": async () => sshConnector.resourceType("repository"),
      }),
    );
  });

  const completeSsh = (connection: string, args: Readonly<Record<string, unknown>> = {}) =>
    t.action(action("connection:completeSetupStep"), { connection, organization: "org", step: "sshKey", ...args });

  const useAutomation = (automate: OrganizationSshKeyAutomation<string>) => {
    const automated = connectorWith([{ ...sshStep, automate }]);
    use(startBackend({ "/convex/connection.ts": async () => automated.connection }));
  };
  const argsFor = (connection: string) => ({ connection, organization: "org", step: "sshKey", sshPublicKey: SSH_KEY });
  const start = action("connection:startSetupStep");
  const poll = action("connection:pollSetupStep");
  const waiting = {
    status: "waiting",
    requestId: "public-request",
    step: {
      kind: "device-code",
      verificationUrl: "https://sample.example/activate",
      verificationUrlComplete: "https://sample.example/activate?code=ABCD",
      userCode: "ABCD",
      expiresAt: 2_000_000_000_000,
      pollAfterMs: 5000,
    },
  } as const;
  const completed = { status: "completed" } as const;

  test("refreshes before starting, keeps waiting through a poll, then records completion for this account", async () => {
    const calls: Array<unknown> = [];
    let approved = false;
    useAutomation({
      start: ({ ctx, ...input }) => {
        calls.push({ ...input, canQuery: typeof ctx.runQuery === "function" });
        return Effect.succeed(waiting);
      },
      poll: ({ ctx, ...input }) => {
        calls.push({ ...input, canQuery: typeof ctx.runQuery === "function" });
        return Effect.succeed(approved ? completed : waiting);
      },
    });
    const id = await connect("expiring");
    const args = argsFor(id);
    const polling = { ...args, requestId: waiting.requestId };
    expect(await setupOf(id)).toMatchObject({ canAutomate: true });
    expect(await t.action(start, args)).toEqual(waiting);
    expect(await t.action(poll, polling)).toEqual(waiting);
    expect(await statusOf(id)).toEqual({ _tag: "SetupIncomplete", missing: ["sshKey"] });
    expect(await completedSteps()).toEqual([]);
    approved = true;
    expect(await t.action(poll, polling)).toEqual(completed);
    const input = {
      connection: id,
      organization: "org",
      account: { id: "account-of-expiring", name: "Sample" },
      token: `${sampleToken}-renewed`,
      sshPublicKey: SSH_KEY,
      canQuery: true,
    };
    const polled = { ...input, requestId: waiting.requestId };
    expect(calls).toEqual([input, polled, polled]);
    expect(seenKeys).toEqual([]);
    expect(await statusOf(id)).toEqual(CONNECTED);
    expect(await setupOf(id)).toMatchObject({ canAutomate: true, completedAt: expect.any(Number) });
    expect(await completedSteps()).toMatchObject([{ connection: id, organization: "org", step: "sshKey" }]);
  });

  test("can complete on start and records the step once for only the requesting organization", async () => {
    useAutomation({ start: () => Effect.succeed(completed), poll: expire });
    const org = { organization: "org", reach: ["acme"] };
    const other = { organization: "other-org", reach: ["other"] };
    const { connection: id } = connectedIn(await on.share("lasting", [org, other], "owner"));
    expect(await t.action(start, argsFor(id))).toEqual(completed);
    expect(await t.action(start, argsFor(id))).toEqual(completed);
    expect(await completedSteps()).toHaveLength(1);
    expect(await statusOf(id)).toEqual(CONNECTED);
    expect(await statusOf(id, "other-org")).toEqual({ _tag: "SetupIncomplete", missing: ["sshKey"] });
  });

  test("returns public PKCE instructions and only declared reasons when the provider refuses", async () => {
    const oauth = {
      ...waiting,
      step: { kind: "oauth-pkce", authorizationUrl: "https://sample.example/authorize", expiresAt: waiting.step.expiresAt, pollAfterMs: 1000 },
    } as const;
    useAutomation({
      start: () => Effect.succeed(oauth),
      poll: () => Effect.fail(codedFailure("private temporary credential", "refused")),
    });
    const args = argsFor(await connect());
    expect(await t.action(start, args)).toEqual(oauth);
    expect(await t.action(poll, { ...args, requestId: oauth.requestId })).toEqual({
      status: "refused",
      reason: "automating the setup step failed: the account refused the credential",
    });
    expect(await completedSteps()).toEqual([]);
  });

  test("refuses unsupported steps, missing keys and another organization's connection before invoking automation", async () => {
    const manual = argsFor(await connect());
    expect("canAutomate" in (await setupOf(manual.connection))).toBe(false);
    const unsupported = { status: "refused", reason: 'the setup step "sshKey" does not support automated setup' };
    expect(await t.action(start, manual)).toEqual(unsupported);
    expect(await t.action(poll, { ...manual, requestId: "request" })).toEqual(unsupported);
    useAutomation({ start: expire, poll: expire });
    const id = await connect();
    const args = { connection: id, organization: "org", step: "sshKey" };
    const missingKey = { status: "refused", reason: "this setup step requires the organization's SSH public key" };
    expect(await t.action(start, args)).toEqual(missingKey);
    expect(await t.action(poll, { ...args, requestId: "request" })).toEqual(missingKey);
    expect(await t.action(poll, { ...args, requestId: "request", sshPublicKey: "  " })).toEqual(missingKey);
    const polling = { ...argsFor(id), requestId: "request" };
    expect(await t.action(poll, { ...polling, step: "unknown" })).toEqual({ status: "refused", reason: 'sample has no setup step "unknown"' });
    expect(await t.action(poll, { ...polling, organization: "other-org" })).toEqual({ status: "missing" });
    expect(await statusOf(id)).toEqual({ _tag: "SetupIncomplete", missing: ["sshKey"] });
    expect(await t.action(poll, polling)).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await statusOf(id)).toEqual(EXPIRED);
    expect(await completedSteps()).toEqual([]);
  });

  test("rejects unexpected fields, credential echoes and untrusted failure text before recording completion", async () => {
    const secret = "private temporary credential";
    const unsafe = [
      { ...waiting, step: { ...waiting.step, deviceCode: secret } },
      { ...waiting, requestId: sampleToken },
      { ...completed, token: secret },
    ];
    for (const outcome of unsafe) {
      useAutomation({ start: () => Effect.succeed(outcome), poll: () => Effect.fail(failure(secret)) });
      const args = argsFor(await connect());
      expect(await t.action(start, args)).toEqual({ status: "refused", reason: "automating the setup step gave an answer that can't be returned" });
      expect(await t.action(poll, { ...args, requestId: "request" })).toEqual({ status: "refused", reason: "automating the setup step failed" });
      expect(await completedSteps()).toEqual([]);
    }
  });

  test("lists key title, instructions and url, refuses missing or blank sshPublicKey before calling prove, and completes once proven", async () => {
    const id = await connect();
    expect(await statusOf(id)).toEqual({ _tag: "SetupIncomplete", missing: ["sshKey"] });
    expect(await setupOf(id)).toEqual({
      _tag: "OrganizationSshKey",
      step: "sshKey",
      keyTitle: "Jive - org",
      instructions: "Add org's SSH key as auth and signing",
      url: `https://${SAMPLE_SITE}/settings/ssh/new`,
    });
    expect(await completeSsh(id)).toEqual({ status: "refused", reason: "this setup step requires the organization's SSH public key" });
    expect(await completeSsh(id, { sshPublicKey: "   " })).toEqual({ status: "refused", reason: "this setup step requires the organization's SSH public key" });
    expect(seenKeys).toEqual([]);

    expect(await completeSsh(id, { sshPublicKey: SSH_KEY })).toEqual({ status: "refused", reason: "the sample is missing that SSH key" });
    expect(seenKeys).toEqual([SSH_KEY]);
    expect(await statusOf(id)).toEqual({ _tag: "SetupIncomplete", missing: ["sshKey"] });

    maybeAcceptedKey = Option.some(SSH_KEY);
    expect(await completeSsh(id, { sshPublicKey: SSH_KEY })).toEqual({ status: "completed" });
    expect(await statusOf(id)).toEqual(CONNECTED);
    expect(await setupOf(id)).toMatchObject({ _tag: "OrganizationSshKey", completedAt: expect.any(Number) });
  });

  test("omits url when the account has no page, and isolates completion per organization on shared connections", async () => {
    expect("url" in (await setupOf(await connect("pageless")))).toBe(false);
    const org = { organization: "org", reach: ["acme"] };
    const other = { organization: "other-org", reach: ["other"] };
    const { connection: id } = connectedIn(await on.share("lasting", [org, other], "owner"));
    maybeAcceptedKey = Option.some(SSH_KEY);
    expect(await completeSsh(id, { organization: "org", sshPublicKey: SSH_KEY })).toEqual({ status: "completed" });
    expect(await statusOf(id, "org")).toEqual(CONNECTED);
    expect(await statusOf(id, "other-org")).toEqual({ _tag: "SetupIncomplete", missing: ["sshKey"] });
  });

  test("scopes setup steps by connection method across forOrganization, completeSetupStep, startSetupStep, pollSetupStep, and recordSetupStep", async () => {
    const methodOptions = [
      {
        id: "personal-account",
        label: "Personal account",
        description: "Personal OAuth sign-in",
        declaration: { inputs: [], steps: [{ kind: "device-code" as const }, { kind: "done" as const }] },
      },
      {
        id: "jive-app",
        label: "Jive App",
        description: "App installation",
        declaration: { inputs: [], steps: [{ kind: "oauth-pkce" as const }, { kind: "done" as const }] },
      },
    ] as const;

    let automationCalls = 0;
    const scopedSshStep = organizationSshKeyStep<string>({
      step: "sshKey",
      host: SAMPLE_SITE,
      keyTitle: ({ organization }) => `Jive - ${organization}`,
      instructions: ({ organization }) => `Add ${organization}'s SSH key`,
      pagePathSegmentsOf: () => Option.some(["settings", "ssh", "new"]),
      methods: ["personal-account"],
      prove: ({ sshPublicKey }) =>
        Effect.suspend(() => {
          seenKeys.push(sshPublicKey);
          return Option.contains(maybeAcceptedKey, sshPublicKey) ? Effect.void : Effect.fail(failure("missing key"));
        }),
      automate: {
        start: () =>
          Effect.sync(() => {
            automationCalls += 1;
            return completed;
          }),
        poll: () =>
          Effect.sync(() => {
            automationCalls += 1;
            return completed;
          }),
      },
    });

    expect(() =>
      defineConnector({
        providers: [sampleHost],
        connectionOptions: methodOptions,
        system: { ...sampleSystem, setupSteps: [{ ...sshStep, methods: ["unknown-option"] }] },
        requireAccountActivation: () => false,
      }),
    ).toThrow('unknown connection option "unknown-option"');

    expect(() =>
      defineConnector({
        providers: [sampleHost],
        connectionOptions: methodOptions,
        system: { ...sampleSystem, setupSteps: [{ ...sshStep, methods: [] }] },
        requireAccountActivation: () => false,
      }),
    ).toThrow("non-empty array");

    const scopedConnector = defineConnector({
      providers: [sampleHost],
      connectionOptions: methodOptions,
      system: { ...sampleSystem, setupSteps: [scopedSshStep] },
      requireAccountActivation: () => false,
    });
    use(startBackend({ "/convex/connection.ts": async () => scopedConnector.connection }));

    const personalId = await on.connect("lasting", { method: "personal-account" });
    const appId = await on.connect("second", { method: "jive-app" });

    expect(await statusOf(personalId)).toEqual({ _tag: "SetupIncomplete", missing: ["sshKey"] });
    expect((await accountOf(personalId)).setup).toHaveLength(1);
    expect(await statusOf(appId)).toEqual(CONNECTED);
    expect((await accountOf(appId)).setup).toEqual([]);

    const inapplicable = { status: "refused", reason: 'the setup step "sshKey" does not apply to this connection' };
    expect(await completeSsh(appId, { sshPublicKey: SSH_KEY })).toEqual(inapplicable);
    expect(await t.action(start, argsFor(appId))).toEqual(inapplicable);
    expect(await t.action(poll, { ...argsFor(appId), requestId: "req-1" })).toEqual(inapplicable);
    expect(seenKeys).toEqual([]);
    expect(automationCalls).toBe(0);

    await t.mutation(mutation("connection:recordSetupStep"), { connection: appId, organization: "org", step: "sshKey" });
    expect(await completedSteps()).toEqual([]);

    maybeAcceptedKey = Option.some(SSH_KEY);
    expect(await completeSsh(personalId, { sshPublicKey: SSH_KEY })).toEqual(completed);
    expect(seenKeys).toEqual([SSH_KEY]);
    expect(await statusOf(personalId)).toEqual(CONNECTED);
  });
});

describe("the organization's passkey", () => {
  beforeEach(useSetupStep);
  const configure = (signer: unknown, key: string) => t.mutation(mutation("connection:configurePasskeySigner"), { organization: "org", signer, key });
  const handle = () => t.action(action("server:handle"), {});
  const sign = (rpId: string, maybeCredentialId: Option.Option<string> = Option.none()) =>
    t.action((ctx) =>
      Effect.runPromise(
        pipe(
          signWithOrganizationPasskey(ctx, { organization: "org", rpId, maybeCredentialId, signedBytes: new Uint8Array(69).buffer }),
          Effect.match({ onFailure: ({ message }) => ({ refused: message }), onSuccess: ({ credentialId }) => ({ credentialId }) }),
        ),
      ),
    );
  const NO_SIGNER = { refused: "the organization's server gave this connector no passkey signer" };

  test("is used through the server's own function, with the connector's key", async () => {
    expect(await sign(SAMPLE_SITE)).toEqual(NO_SIGNER);
    await configure(await handle(), "an-older-key");
    await configure(await handle(), SIGNER_KEY);
    expect(await sign(SAMPLE_SITE, Option.some("credential"))).toEqual({ credentialId: "credential" });
    expect(signed).toEqual([{ key: SIGNER_KEY, rpId: SAMPLE_SITE, credentialId: "credential" }]);
    const id = await connect();
    expect(await setupOf(id)).toMatchObject({ signerConfigured: true });
    expect(JSON.stringify(await accounts())).not.toContain(SIGNER_KEY);
  });

  test("isn't used through text that is no function's handle", async () => {
    await configure("server:sign", SIGNER_KEY);
    expect(await sign(SAMPLE_SITE)).toEqual(NO_SIGNER);
    expect(signed).toEqual([]);
  });

  test("refusal by the server never repeats what the server threw", async () => {
    await configure(await handle(), SIGNER_KEY);
    expect(await sign("other.test")).toEqual({ refused: "the organization's passkey for other.test couldn't sign" });
  });
});

describe("an assertion of the organization's passkey", () => {
  beforeEach(useSetupStep);
  const ORIGIN = `https://${SAMPLE_SITE}`;
  const CHALLENGE = Uint8Array.from({ length: 32 }, (_, index) => (index * 37) % 256);
  const configure = async () =>
    t.mutation(mutation("connection:configurePasskeySigner"), { organization: "org", signer: await t.action(action("server:handle"), {}), key: SIGNER_KEY });
  /** The assertion, each part as plain bytes, or the refusal's words. */
  const assertion = (
    asked: { readonly rpId: string; readonly origin: string; readonly maybeCredentialId: Option.Option<string> } = {
      rpId: SAMPLE_SITE,
      origin: ORIGIN,
      maybeCredentialId: Option.none(),
    },
  ) =>
    t.action((ctx) =>
      Effect.runPromise(
        pipe(
          buildOrganizationPasskeyAssertion(ctx, { organization: "org", challenge: CHALLENGE, ...asked }),
          Effect.match({
            onFailure: ({ message }) => ({ refused: message }),
            onSuccess: ({ credentialId, clientDataJSON, authenticatorData, signature }) => ({
              credentialId,
              clientDataJSON: new TextDecoder().decode(clientDataJSON),
              authenticatorData: [...authenticatorData],
              signature: [...signature],
            }),
          }),
        ),
      ),
    );
  const Built = Schema.decodeUnknownSync(
    Schema.Struct({
      credentialId: Schema.String,
      clientDataJSON: Schema.String,
      authenticatorData: Schema.Array(Schema.Number),
      signature: Schema.Array(Schema.Number),
    }),
  );
  const sha256 = (bytes: Uint8Array | string): Array<number> => [...createHash("sha256").update(bytes).digest()];
  const clientDataOf = (origin: string) => `{"type":"webauthn.get","challenge":"${Base64Url.encode(CHALLENGE)}","origin":"${origin}","crossOrigin":false}`;

  test("answers the site as a browser at its origin would, signed by the passkey through the server's own function", async () => {
    await configure();
    const built = Built(await assertion());
    expect(built.credentialId).toBe("credential");
    expect(built.clientDataJSON).toBe(clientDataOf(ORIGIN));
    expect(built.authenticatorData).toEqual([...sha256(SAMPLE_SITE), 0x05, 0, 0, 0, 0]);
    const signedBytes = Uint8Array.from([...built.authenticatorData, ...sha256(built.clientDataJSON)]);
    expect(signedBytesSeen).toEqual([signedBytes]);
    expect(signed).toEqual([{ key: SIGNER_KEY, rpId: SAMPLE_SITE }]);
    expect(verify("sha256", signedBytes, { key: passkeyPublicKey, dsaEncoding: "der" }, Uint8Array.from(built.signature))).toBe(true);
  });

  test("is signed by the credential the connector names, for an origin on a subdomain of the site", async () => {
    await configure();
    const origin = `https://login.${SAMPLE_SITE}`;
    const built = Built(await assertion({ rpId: SAMPLE_SITE, origin, maybeCredentialId: Option.some("credential") }));
    expect(built.clientDataJSON).toBe(clientDataOf(origin));
    expect(built.authenticatorData.slice(0, 32)).toEqual(sha256(SAMPLE_SITE));
    expect(signed).toEqual([{ key: SIGNER_KEY, rpId: SAMPLE_SITE, credentialId: "credential" }]);
  });

  test.each([
    { name: "plain http", origin: `http://${SAMPLE_SITE}` },
    { name: "another host", origin: "https://evil.test" },
    { name: "a host that only starts with the site's name", origin: `https://${SAMPLE_SITE}.evil.test` },
    { name: "a page rather than an origin", origin: `${ORIGIN}/keys` },
    { name: "a user part hiding another host", origin: `https://${SAMPLE_SITE}@evil.test` },
  ])("is refused before the server is asked, for $name", async ({ origin }) => {
    await configure();
    expect(await assertion({ rpId: SAMPLE_SITE, origin, maybeCredentialId: Option.none() })).toEqual({
      refused: `${origin} is no https origin of ${SAMPLE_SITE}`,
    });
    expect(signed).toEqual([]);
  });

  test("is refused by the server for a site the connector doesn't declare, in words of its own", async () => {
    await configure();
    expect(await assertion({ rpId: "other.test", origin: "https://other.test", maybeCredentialId: Option.none() })).toEqual({
      refused: "the organization's passkey for other.test couldn't sign",
    });
    expect(signed).toEqual([{ key: SIGNER_KEY, rpId: "other.test" }]);
  });

  test("is refused while the server gave no signer", async () => {
    expect(await assertion()).toEqual({ refused: "the organization's server gave this connector no passkey signer" });
  });

  test("is refused when the server's answer is no P-256 signature", async () => {
    await configure();
    server.signature = async () => new Uint8Array(63).buffer;
    expect(await assertion()).toEqual({ refused: `the organization's passkey for ${SAMPLE_SITE} gave no P-256 signature` });
  });
});

describe("a resource picker setup step", () => {
  const DOC_ONE = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
  const DOC_TWO = "2CykNWt1YSB6oGNeLwCeCakhoVVrqumct85PhwF3vqnt";
  const DOC_UPPER = "ABC";
  const DOC_LOWER = "abc";

  const fileId = segmentedId({
    parts: [{ name: "fileId", allowed: /^[A-Za-z0-9_-]+$/ }],
    ignoresCase: false,
    reach: "fileId",
  });

  const driveProvider = defineProvider({
    kind: "cloud-drive",
    resourceTypes: {
      document: defineResourceType({
        module: "documents",
        label: "Documents",
        description: "Google Drive documents",
        spec: v.object({ fileId: v.string() }),
        resource: v.object({ id: v.string(), title: v.string() }),
        changes: v.object({}),
        parent: v.object({}),
        id: fileId,
        createdIn: {
          id: fileId,
          readId: flow(Struct.get("fileId"), fileId.parseId),
          write: (spec, { parts }) => ({ ...spec, ...parts }),
        },
        listedIn: "everything",
        idAfterChanges: () => "unchanged",
        permissions: ["read"],
        requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
        operations: {},
      }),
    },
  });

  const DOCUMENTS = { provider: "cloud-drive", resourceType: "document" } as const;
  const DRIVE_OPTIONS = [
    {
      id: "google-oauth",
      label: "Google OAuth (drive.file)",
      description: "Pick individual Google Docs",
      declaration: { inputs: [], steps: [{ kind: "oauth-pkce" as const }, { kind: "done" as const }] },
    },
    {
      id: "service-account",
      label: "Service account",
      description: "Non-picker connection",
      declaration: { inputs: [], steps: [{ kind: "done" as const }] },
    },
  ] as const;

  const defaultSession: ResourcePickerSessionDescriptor = {
    pickerUrl: "https://docs.google.com/picker",
    maybeAccessToken: Option.some("ephemeral-picker-token"),
    maybeAppId: Option.some("123456789012"),
    maybeDeveloperKey: Option.some("AIzaSyBrowserPickerApiKey123"),
    allowedKinds: ["application/vnd.google-apps.document"],
    maxItems: 50,
  };

  const makeDriveConnector = (input: { readonly setupSteps: ReadonlyArray<ResourcePickerSetupStep<string>>; readonly getCalls: Array<string> }) => {
    const driveSystem: ConnectorSystem<readonly [typeof driveProvider], string> = {
      system: "google-drive",
      tokenOf: (blob) => blob,
      secretsOf: (token) => [token],
      refusals: { refused: "refused" },
      legacyResources: [DOCUMENTS],
      setupSteps: input.setupSteps,
      credentialFor: () => ({ request: { scopes: ["https://www.googleapis.com/auth/drive.file"], parameters: {} }, warning: "Can read chosen docs." }),
      exchange: ({ blob }) =>
        Effect.succeed({
          credential: blob === "expiring" ? ending(sampleToken, Date.now() + 10_000) : lasting(blob),
          account: { id: blob === sampleSecondToken ? "acct-2" : "acct-1", name: "Alice" },
          covers: [DOCUMENTS],
        }),
      end: () => Effect.void,
      refresh: ({ blob }) => Effect.succeed(ending(`${blob}-renewed`, Date.now() + 3_600_000)),
      issue: () => Effect.succeed({ status: "unavailable" as const, reason: "none" }),
      resources: {
        document: {
          create: ({ spec }) => Effect.succeed({ status: "ready" as const, resource: { id: spec.fileId, title: spec.fileId } }),
          get: ({ id }) =>
            Effect.sync(() => {
              input.getCalls.push(id);
              return { status: "found" as const, resource: { id, title: `Doc ${id}` } };
            }),
          list: () =>
            Effect.succeed([
              { id: DOC_ONE, title: "Picked One" },
              { id: DOC_ONE.toLowerCase(), title: "Wrong Case" },
              { id: DOC_TWO, title: "Picked Two" },
              { id: "unpickedId", title: "Unpicked" },
            ]),
          update: ({ id }) => Effect.succeed({ status: "ready" as const, resource: { id, title: id } }),
          remove: () => Effect.succeed({ status: "removed" as const }),
        },
      },
    };
    return defineConnector({
      providers: [driveProvider],
      connectionOptions: DRIVE_OPTIONS,
      system: driveSystem,
      requireAccountActivation: () => false,
    });
  };

  test("validates resourceType and maxItems at defineConnector time and serializes setupSteps/options", async () => {
    const pickerStep: ResourcePickerSetupStep<string> = {
      _tag: "ResourcePicker",
      step: "pickDocuments",
      resourceType: "document",
      label: "Choose Google Docs",
      instructions: "Select the Google Docs this connection may reach.",
      authorization: "connected-user-only",
      methods: ["google-oauth"],
      startPicker: () => Effect.succeed(defaultSession),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    };

    expect(() => makeDriveConnector({ setupSteps: [{ ...pickerStep, resourceType: "unknownType" }], getCalls: [] })).toThrow(
      'unknown resource type "unknownType"',
    );
    expect(() => makeDriveConnector({ setupSteps: [{ ...pickerStep, maxItems: 0 }], getCalls: [] })).toThrow("maxItems");

    const driveConnector = makeDriveConnector({ setupSteps: [pickerStep], getCalls: [] });
    use(
      startBackend({
        "/convex/connection.ts": async () => driveConnector.connection,
        "/convex/documents.ts": async () => driveConnector.resourceType("document"),
      }),
    );

    const expectedDescriptor = {
      _tag: "ResourcePicker",
      step: "pickDocuments",
      resourceType: "document",
      label: "Choose Google Docs",
      instructions: "Select the Google Docs this connection may reach.",
      authorization: "connected-user-only",
      methods: ["google-oauth"],
    };
    expect(await t.query(query("connection:setupSteps"), {})).toEqual([expectedDescriptor]);
    expect(await t.query(query("connection:options"), {})).toEqual([
      {
        id: "google-oauth",
        label: "Google OAuth (drive.file)",
        description: "Pick individual Google Docs",
        inputs: [],
        steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
        setupSteps: [expectedDescriptor],
      },
      {
        id: "service-account",
        label: "Service account",
        description: "Non-picker connection",
        inputs: [],
        steps: [{ kind: "done" }],
      },
    ]);
  });

  test("enforces empty reach, connected-user-only actor, additive picks, case-sensitive Drive IDs, and connectedBy persistence", async () => {
    const getCalls: Array<string> = [];
    let startCalls = 0;
    let confirmCalls = 0;
    const pickerStep: ResourcePickerSetupStep<string> = {
      _tag: "ResourcePicker",
      step: "pickDocuments",
      resourceType: "document",
      label: "Choose Google Docs",
      instructions: "Select the Google Docs this connection may reach.",
      authorization: "connected-user-only",
      methods: ["google-oauth"],
      startPicker: () =>
        Effect.sync(() => {
          startCalls += 1;
          return defaultSession;
        }),
      confirmPicked: ({ picked }) =>
        Effect.sync(() => {
          confirmCalls += 1;
          return picked;
        }),
    };

    const driveConnector = makeDriveConnector({ setupSteps: [pickerStep], getCalls });
    use(
      startBackend({
        "/convex/connection.ts": async () => driveConnector.connection,
        "/convex/documents.ts": async () => driveConnector.resourceType("document"),
      }),
    );

    // Non-picker method still refuses empty reach [].
    expect(
      await t.action(action("connection:connect"), {
        organization: ORGANIZATION,
        reach: [],
        blob: sampleToken,
        requested: [DOCUMENTS],
        method: "service-account",
      }),
    ).toMatchObject({ status: "refused" });

    // Picker-backed method accepts empty starting reach [] and stores connectedBy.
    const connectionId = connectedIn(
      await t.action(action("connection:connect"), {
        organization: ORGANIZATION,
        reach: [],
        blob: "expiring",
        requested: [DOCUMENTS],
        method: "google-oauth",
        connectedBy: "user_alice",
      }),
    ).connection;

    // Before picking, status is SetupIncomplete, pickedCount is 0, and no document can be read.
    const beforeAccounts = await t.query(query("connection:forOrganization"), { organization: ORGANIZATION });
    expect(beforeAccounts).toEqual([
      {
        connection: connectionId,
        account: { id: "acct-1", name: "Alice" },
        method: "google-oauth",
        connectedBy: "user_alice",
        expiresAt: expect.any(Number),
        resources: [DOCUMENTS],
        status: { _tag: "SetupIncomplete", missing: ["pickDocuments"] },
        setup: [
          {
            _tag: "ResourcePicker",
            step: "pickDocuments",
            resourceType: "document",
            label: "Choose Google Docs",
            instructions: "Select the Google Docs this connection may reach.",
            authorization: "connected-user-only",
            pickedCount: 0,
          },
        ],
      },
    ]);
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_ONE })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("doesn't reach"),
    });
    expect(getCalls).toEqual([]);

    // completeSetupStep / startSetupStep / pollSetupStep refuse resource picker steps cleanly.
    const usePickerMsg = { status: "refused", reason: "use startResourcePicker and confirmResourcePicker for resource picker setup steps" };
    expect(await t.action(action("connection:completeSetupStep"), { connection: connectionId, organization: ORGANIZATION, step: "pickDocuments" })).toEqual(
      usePickerMsg,
    );
    expect(await t.action(action("connection:startSetupStep"), { connection: connectionId, organization: ORGANIZATION, step: "pickDocuments" })).toEqual(
      usePickerMsg,
    );
    expect(
      await t.action(action("connection:pollSetupStep"), { connection: connectionId, organization: ORGANIZATION, step: "pickDocuments", requestId: "req" }),
    ).toEqual(usePickerMsg);

    // connected-user-only refuses org admin, missing actor, and blank actor BEFORE opening credential or calling startPicker/confirmPicked.
    const onlyConnectedUser = { status: "refused", reason: 'only the user who connected this account may run resource picker step "pickDocuments"' };
    expect(await t.action(action("connection:startResourcePicker"), { connection: connectionId, organization: ORGANIZATION, step: "pickDocuments" })).toEqual(
      onlyConnectedUser,
    );
    expect(
      await t.action(action("connection:startResourcePicker"), { connection: connectionId, organization: ORGANIZATION, step: "pickDocuments", actor: "   " }),
    ).toEqual(onlyConnectedUser);
    expect(
      await t.action(action("connection:startResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        actor: "user_admin",
      }),
    ).toEqual(onlyConnectedUser);
    expect(
      await t.action(action("connection:confirmResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        picked: [{ id: DOC_ONE, label: "Q1 Roadmap" }],
        actor: "user_admin",
      }),
    ).toEqual(onlyConnectedUser);
    expect(startCalls).toBe(0);
    expect(confirmCalls).toBe(0);

    // Matching actor succeeds (also triggers token refresh on expiring credential while preserving connectedBy!).
    expect(
      await t.action(action("connection:startResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        actor: "user_alice",
      }),
    ).toEqual({
      status: "ready",
      session: {
        pickerUrl: "https://docs.google.com/picker",
        accessToken: "ephemeral-picker-token",
        appId: "123456789012",
        developerKey: "AIzaSyBrowserPickerApiKey123",
        allowedKinds: ["application/vnd.google-apps.document"],
        maxItems: 50,
      },
    });
    expect(startCalls).toBe(1);

    // connectedBy survived token refresh (reseal) and is preserved across exportSealed / importSealed.
    expect(Option.fromUndefinedOr((await on.stored()).connectedBy)).toEqual(Option.some("user_alice"));
    const exported = await t.query(query("connection:exportSealed"), { connection: connectionId, organization: ORGANIZATION });
    expect(exported).toMatchObject({ connectedBy: "user_alice", reach: [] });
    expect(
      await t.action(action("connection:importSealed"), {
        ...importable(exported),
        fromSystem: "google-drive",
        method: "google-oauth",
      }),
    ).toMatchObject({ status: "connected", connection: connectionId });
    expect(Option.fromUndefinedOr((await on.stored()).connectedBy)).toEqual(Option.some("user_alice"));

    // Rejects IDs that fail the target resource type's ID format.
    expect(
      await t.action(action("connection:confirmResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        picked: [{ id: "invalid/slash/id", label: "Bad ID" }],
        actor: "user_alice",
      }),
    ).toEqual({ status: "refused", reason: "that is no document id" });

    // 1st pick adds DOC_ONE and DOC_UPPER preserving exact case.
    expect(
      await t.action(action("connection:confirmResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        picked: [
          { id: DOC_ONE, label: "Q1 Roadmap", url: `https://docs.google.com/document/d/${DOC_ONE}/edit`, kind: "application/vnd.google-apps.document" },
          { id: DOC_UPPER, label: "Upper Doc" },
        ],
        actor: "user_alice",
      }),
    ).toEqual({
      status: "confirmed",
      picked: [
        { id: DOC_ONE, label: "Q1 Roadmap", url: `https://docs.google.com/document/d/${DOC_ONE}/edit`, kind: "application/vnd.google-apps.document" },
        { id: DOC_UPPER, label: "Upper Doc" },
      ],
      addedReach: [DOC_ONE, DOC_UPPER],
      reach: [DOC_ONE, DOC_UPPER],
    });
    expect(await statusOf(connectionId)).toEqual(CONNECTED);
    expect(await setupOf(connectionId)).toMatchObject({ _tag: "ResourcePicker", pickedCount: 2, completedAt: expect.any(Number) });

    // Case-sensitive reach enforcement: exact case succeeds, wrong case is refused!
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_ONE })).toEqual({
      status: "found",
      resource: { id: DOC_ONE, title: `Doc ${DOC_ONE}` },
    });
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_ONE.toLowerCase() })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("doesn't reach"),
    });
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_UPPER })).toEqual({
      status: "found",
      resource: { id: DOC_UPPER, title: `Doc ${DOC_UPPER}` },
    });
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_LOWER })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("doesn't reach"),
    });
    expect(getCalls).toEqual([DOC_ONE, DOC_UPPER]);

    // 2nd pick adds DOC_TWO WITHOUT removing DOC_ONE or DOC_UPPER!
    expect(
      await t.action(action("connection:confirmResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        picked: [{ id: DOC_TWO, label: "Q2 Roadmap" }],
        actor: "user_alice",
      }),
    ).toEqual({
      status: "confirmed",
      picked: [{ id: DOC_TWO, label: "Q2 Roadmap" }],
      addedReach: [DOC_TWO],
      reach: [DOC_ONE, DOC_UPPER, DOC_TWO],
    });
    expect(await setupOf(connectionId)).toMatchObject({ _tag: "ResourcePicker", pickedCount: 3 });

    // Both first and second picks remain readable, while an "everything"-scoped list stays refused on narrowed reach!
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_ONE })).toMatchObject({ status: "found" });
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_TWO })).toMatchObject({ status: "found" });
    expect(await t.action(action("documents:list"), { connection: connectionId, organization: ORGANIZATION, parent: {} })).toMatchObject({ status: "refused" });

    // Connection without connectedBy returns the distinct reconnect refusal on connected-user-only steps (fail closed).
    const reconnectRequired = {
      status: "refused",
      reason: 'this connection has no recorded user; reconnect this account before running resource picker step "pickDocuments"',
    };
    const legacyId = connectedIn(
      await t.action(action("connection:connect"), {
        organization: ORGANIZATION,
        reach: [],
        blob: sampleSecondToken,
        requested: [DOCUMENTS],
        method: "google-oauth",
      }),
    ).connection;
    expect(
      await t.action(action("connection:startResourcePicker"), {
        connection: legacyId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        actor: "user_alice",
      }),
    ).toEqual(reconnectRequired);
    expect(
      await t.action(action("connection:confirmResourcePicker"), {
        connection: legacyId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        picked: [{ id: DOC_ONE, label: "Q1 Roadmap" }],
        actor: "user_alice",
      }),
    ).toEqual(reconnectRequired);

    // Case-sensitivity helper behavior check.
    expect(reachIncludes([DOC_UPPER], DOC_LOWER, false)).toBe(false);
    expect(reachIncludes([DOC_UPPER], DOC_UPPER, false)).toBe(true);
    expect(reachIncludes([DOC_UPPER], DOC_LOWER, true)).toBe(true);
    expect(reachIncludes([DOC_UPPER], DOC_LOWER)).toBe(true);
  });

  test("fails closed when organization-admin picker returns browser accessToken, allows tokenless admin picker, and handles SignInExpired", async () => {
    let returnAccessToken = true;
    let shouldExpire = false;
    const adminPickerStep: ResourcePickerSetupStep<string> = {
      _tag: "ResourcePicker",
      step: "pickDocuments",
      resourceType: "document",
      label: "Choose Google Docs",
      instructions: "Pick documents.",
      authorization: "organization-admin",
      methods: ["google-oauth"],
      startPicker: () => {
        if (shouldExpire) return Effect.fail(signInExpired);
        return Effect.succeed({
          ...defaultSession,
          maybeAccessToken: returnAccessToken ? Option.some("should-be-refused") : Option.none(),
        });
      },
      confirmPicked: ({ picked }) => (shouldExpire ? Effect.fail(signInExpired) : Effect.succeed(picked)),
    };

    const driveConnector = makeDriveConnector({ setupSteps: [adminPickerStep], getCalls: [] });
    use(
      startBackend({
        "/convex/connection.ts": async () => driveConnector.connection,
        "/convex/documents.ts": async () => driveConnector.resourceType("document"),
      }),
    );

    const connectionId = connectedIn(
      await t.action(action("connection:connect"), {
        organization: ORGANIZATION,
        reach: [],
        blob: sampleToken,
        requested: [DOCUMENTS],
        method: "google-oauth",
      }),
    ).connection;

    // Refused when organization-admin picker attempts to return a browser access token.
    expect(
      await t.action(action("connection:startResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
      }),
    ).toEqual({
      status: "refused",
      reason: "a resource picker that returns a browser access token must require connected-user-only authorization",
    });

    // Allowed when organization-admin picker returns no browser access token.
    returnAccessToken = false;
    expect(
      await t.action(action("connection:startResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
      }),
    ).toEqual({
      status: "ready",
      session: {
        pickerUrl: "https://docs.google.com/picker",
        appId: "123456789012",
        developerKey: "AIzaSyBrowserPickerApiKey123",
        allowedKinds: ["application/vnd.google-apps.document"],
        maxItems: 50,
      },
    });

    // SignInExpired from startPicker marks the account expired.
    shouldExpire = true;
    expect(
      await t.action(action("connection:startResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
      }),
    ).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await statusOf(connectionId)).toEqual(EXPIRED);
  });

  test("refuses wildcard reach on picker-backed methods while allowing it on non-picker methods, and removes picked resources cleanly", async () => {
    const getCalls: Array<string> = [];
    const pickerStep: ResourcePickerSetupStep<string> = {
      _tag: "ResourcePicker",
      step: "pickDocuments",
      resourceType: "document",
      label: "Choose Google Docs",
      instructions: "Select the Google Docs this connection may reach.",
      authorization: "connected-user-only",
      methods: ["google-oauth"],
      startPicker: () => Effect.succeed(defaultSession),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    };

    const driveConnector = makeDriveConnector({ setupSteps: [pickerStep], getCalls });
    use(
      startBackend({
        "/convex/connection.ts": async () => driveConnector.connection,
        "/convex/documents.ts": async () => driveConnector.resourceType("document"),
      }),
    );

    const wildcardRefused = {
      status: "refused",
      reason: 'connections using a resource picker cannot use wildcard "*" reach; start with an empty reach []',
    };

    // Picker-backed method refuses wildcard "*" reach on connect and connectShared.
    expect(
      await t.action(action("connection:connect"), {
        organization: ORGANIZATION,
        reach: ["*"],
        blob: sampleToken,
        requested: [DOCUMENTS],
        method: "google-oauth",
        connectedBy: "user_alice",
      }),
    ).toEqual(wildcardRefused);
    expect(
      await t.action(action("connection:connectShared"), {
        owner: "owner",
        uses: [{ organization: ORGANIZATION, reach: ["*"] }],
        blob: sampleToken,
        requested: [DOCUMENTS],
        method: "google-oauth",
        connectedBy: "user_alice",
      }),
    ).toEqual(wildcardRefused);

    // Non-picker method still accepts wildcard "*" reach and serves documents.
    const serviceId = connectedIn(
      await t.action(action("connection:connect"), {
        organization: ORGANIZATION,
        reach: ["*"],
        blob: sampleSecondToken,
        requested: [DOCUMENTS],
        method: "service-account",
      }),
    ).connection;
    expect(await t.action(action("documents:get"), { connection: serviceId, organization: ORGANIZATION, id: DOC_ONE })).toMatchObject({ status: "found" });

    // Picker-backed method also refuses wildcard "*" reach on importSealed.
    const exportedService = await t.query(query("connection:exportSealed"), { connection: serviceId, organization: ORGANIZATION });
    expect(
      await t.action(action("connection:importSealed"), {
        ...importable(exportedService),
        fromSystem: "google-drive",
        method: "google-oauth",
      }),
    ).toEqual(wildcardRefused);

    // Connect picker-backed account with empty reach [] and pick DOC_ONE, DOC_UPPER, DOC_TWO.
    const connectionId = connectedIn(
      await t.action(action("connection:connect"), {
        organization: ORGANIZATION,
        reach: [],
        blob: sampleToken,
        requested: [DOCUMENTS],
        method: "google-oauth",
        connectedBy: "user_alice",
      }),
    ).connection;
    expect(
      await t.action(action("connection:confirmResourcePicker"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        picked: [
          { id: DOC_ONE, label: "Doc One" },
          { id: DOC_UPPER, label: "Upper Doc" },
          { id: DOC_TWO, label: "Doc Two" },
        ],
        actor: "user_alice",
      }),
    ).toMatchObject({ status: "confirmed", reach: [DOC_ONE, DOC_UPPER, DOC_TWO] });
    expect(await statusOf(connectionId)).toEqual(CONNECTED);
    expect(await setupOf(connectionId)).toMatchObject({ _tag: "ResourcePicker", pickedCount: 3, completedAt: expect.any(Number) });

    // Remove one picked doc while keeping others.
    expect(
      await t.mutation(mutation("connection:removePickedResources"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        ids: [DOC_TWO],
      }),
    ).toEqual({ status: "removed", reach: [DOC_ONE, DOC_UPPER] });
    expect(await statusOf(connectionId)).toEqual(CONNECTED);
    expect(await setupOf(connectionId)).toMatchObject({ _tag: "ResourcePicker", pickedCount: 2, completedAt: expect.any(Number) });
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_TWO })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("doesn't reach"),
    });
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_ONE })).toMatchObject({ status: "found" });

    // Refuses removing "*", empty ids, inapplicable method, unknown step, and returns missing for another organization.
    expect(
      await t.mutation(mutation("connection:removePickedResources"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        ids: ["*"],
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await t.mutation(mutation("connection:removePickedResources"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        ids: [],
      }),
    ).toMatchObject({ status: "refused" });
    expect(
      await t.mutation(mutation("connection:removePickedResources"), {
        connection: serviceId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        ids: [DOC_ONE],
      }),
    ).toEqual({ status: "refused", reason: 'the setup step "pickDocuments" does not apply to this connection' });
    expect(
      await t.mutation(mutation("connection:removePickedResources"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "unknown",
        ids: [DOC_ONE],
      }),
    ).toEqual({ status: "refused", reason: 'google-drive has no setup step "unknown"' });
    expect(
      await t.mutation(mutation("connection:removePickedResources"), {
        connection: connectionId,
        organization: "other-org",
        step: "pickDocuments",
        ids: [DOC_ONE],
      }),
    ).toEqual({ status: "missing" });

    // Preserves case-sensitivity: removing "abc" does not remove "ABC".
    expect(
      await t.mutation(mutation("connection:removePickedResources"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        ids: [DOC_LOWER],
      }),
    ).toEqual({ status: "removed", reach: [DOC_ONE, DOC_UPPER] });
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_UPPER })).toMatchObject({ status: "found" });

    // Removing the last picked docs transitions status back to SetupIncomplete with pickedCount: 0 and no completedAt.
    expect(
      await t.mutation(mutation("connection:removePickedResources"), {
        connection: connectionId,
        organization: ORGANIZATION,
        step: "pickDocuments",
        ids: [DOC_ONE, DOC_UPPER],
      }),
    ).toEqual({ status: "removed", reach: [] });
    expect(await statusOf(connectionId)).toEqual({ _tag: "SetupIncomplete", missing: ["pickDocuments"] });
    const afterEmptySetup = await setupOf(connectionId);
    expect(afterEmptySetup).toMatchObject({ _tag: "ResourcePicker", pickedCount: 0 });
    expect("completedAt" in afterEmptySetup).toBe(false);
    expect(await t.action(action("documents:get"), { connection: connectionId, organization: ORGANIZATION, id: DOC_ONE })).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("doesn't reach"),
    });
  });
});
