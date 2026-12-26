import { beforeEach, describe, expect, test } from "bun:test";
import { actionGeneric, createFunctionHandle } from "convex/server";
import { v } from "convex/values";
import { Array as Arr, Effect, Option, Schema, pipe } from "effect";
import { JOB, READER, action, callsOn, connectedIn, may, mutation, query, startBackend, withSampleSystem, type Backend } from "../../testing/backend";
import {
  REPOSITORIES,
  SAMPLE_SITE,
  behaviour,
  codedFailure,
  failure,
  lasting,
  sampleHost,
  samplePasskeyStep,
  sampleSecondToken,
  sampleSystem,
  sampleToken,
  usual,
} from "../../testing/sample/system";
import { defineConnector } from "./connector";
import { recordSetupStep, signWithOrganizationPasskey } from "./passkeys";
import { signInExpired } from "./system";

/** What an organization is told about each account: its status, what changes it, and how a setup step is completed. */

const connectorWith = (setupSteps: typeof sampleSystem.setupSteps) =>
  defineConnector({ providers: [sampleHost], system: { ...sampleSystem, setupSteps }, requireAccountActivation: () => false });
const connector = connectorWith([samplePasskeyStep]);

const SIGNER_KEY = "the-connector's-own-key";

/** What the organization's server was asked to sign. */
const signed: Array<unknown> = [];

const serverModule = {
  sign: actionGeneric({
    args: { key: v.string(), rpId: v.string(), credentialId: v.optional(v.string()), signedBytes: v.bytes() },
    handler: async (_ctx, { signedBytes: _signedBytes, ...asked }) => {
      signed.push(asked);
      if (asked.rpId !== SAMPLE_SITE) throw new Error(`refused ${asked.key}`);
      return { credentialId: "credential", signature: new Uint8Array(64).buffer };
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

const connect = async (code = "lasting"): Promise<string> => {
  const id = await on.connect(code);
  await on.allow(id, [may("read", "*")]);
  return id;
};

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
const completedSteps = () => t.run((ctx) => ctx.db.query("completedSetupSteps").collect());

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
    const asked = { connection: id, caller: READER, grant: may("read", "acme/site"), job: JOB };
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
