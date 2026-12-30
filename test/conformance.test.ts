import { afterEach, describe, expect, test } from "bun:test";
import { defineSchema, getFunctionName } from "convex/server";
import { convexTest } from "convex-test";
import { Array as Arr, Effect, Option, Result, Schema } from "effect";
import { connectionTables, defineConnector, guardLoopbackOnlyFetch, runConnectorConformance, signInExpired, type ConnectorConformanceSpec } from "../src/index";
import { action, connectedIn, withSampleSystem } from "../src/testing/backend";
import { REPOSITORIES, behaviour, calls, sampleHost, samplePasskeyStep, sampleSystem } from "../src/testing/sample/system";

withSampleSystem();

const schema = defineSchema({ ...connectionTables });

function makeSampleBackend(setupSteps = [samplePasskeyStep]) {
  const connector = defineConnector({
    providers: [sampleHost],
    system: { ...sampleSystem, setupSteps },
    connectionOptions: ["organization", "personal"].map((id) => ({
      id,
      label: id,
      description: id,
      declaration: { inputs: [], steps: [{ kind: "done" }] as const },
    })),
    requireAccountActivation: () => false,
  });
  const t = convexTest(schema, {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/connection.ts": async () => connector.connection,
    "/convex/repositories.ts": async () => connector.resourceType("repository"),
    "/convex/issueTrackers.ts": async () => connector.resourceType("issueTracker"),
  });
  return {
    t,
    backend: {
      action: t.action.bind(t),
      mutation: t.mutation.bind(t),
      query: t.query.bind(t),
      maybeStoredRows: Option.some(() => t.run((ctx) => ctx.db.query("connections").withIndex("by_creation_time").take(256))),
    },
  };
}

function makeSpec(t: ReturnType<typeof makeSampleBackend>["t"], backend: ReturnType<typeof makeSampleBackend>["backend"]): ConnectorConformanceSpec {
  return {
    backend,
    httpCallCount: () => calls.length,
    secrets: () => ["token-for-lasting", "token-for-personal"],
    accountKinds: [
      {
        kind: "organization",
        method: "organization",
        organization: "org-acme",
        otherOrganization: "org-other",
        holder: "repository:1",
        requested: [REPOSITORIES],
        connect: async () =>
          connectedIn(
            await t.action(action("connection:connect"), {
              organization: "org-acme",
              reach: ["acme"],
              requested: [REPOSITORIES],
              method: "organization",
              blob: JSON.stringify({ code: "lasting" }),
            }),
          ).connection,
        grants: [
          {
            resourceType: "repository",
            instance: "acme/site",
            permission: "read",
            maybeImmutableId: Option.none(),
          },
        ],
        callProtectedResource: ({ connection, organization, holder }) =>
          t.action(action("repositories:get"), {
            connection,
            caller: { organization, holder },
            id: "acme/site",
          }),
        verifyAuthorizedCall: async ({ connection, organization, holder }) => {
          const reply = await t.action(action("repositories:get"), {
            connection,
            caller: { organization, holder },
            id: "acme/site",
          });
          expect(reply).toMatchObject({
            status: "found",
            resource: { id: "acme/site" },
          });
          return reply;
        },
        maybeSetupStep: Option.some({
          step: "passkey",
          completeArgs: {},
          prepareIncomplete: async () => {
            behaviour.prove = () =>
              Effect.fail({
                _tag: "SystemFailure",
                message: "passkey not registered yet",
                maybeCode: Option.none(),
              });
          },
          prepareComplete: async () => {
            behaviour.prove = () => Effect.void;
          },
        }),
        maybeExpiryFlow: Option.some({
          nonExpiryErrors: [
            {
              name: "transient-503",
              trigger: async () => {
                behaviour.get = () =>
                  Effect.fail({
                    _tag: "SystemFailure",
                    message: "HTTP 503",
                    maybeCode: Option.none(),
                  });
              },
              restore: async () => {
                behaviour.get = () =>
                  Effect.succeed({
                    status: "found",
                    resource: { id: "acme/site", name: "site" },
                  });
              },
            },
          ],
          triggerExpiry: async () => {
            behaviour.get = () => Effect.fail(signInExpired);
          },
          restoreAfterExpiry: async () => {
            behaviour.get = () =>
              Effect.succeed({
                status: "found",
                resource: { id: "acme/site", name: "site" },
              });
          },
          reconnect: async () =>
            connectedIn(
              await t.action(action("connection:connect"), {
                organization: "org-acme",
                reach: ["acme"],
                requested: [REPOSITORIES],
                method: "organization",
                blob: JSON.stringify({ code: "lasting" }),
              }),
            ).connection,
        }),
        maybeVerifyDisconnected: Option.some(async () => {
          expect(calls.some((call) => call.name === "end")).toBe(true);
        }),
      },
      {
        kind: "personal",
        method: "personal",
        organization: "org-personal",
        otherOrganization: "org-other",
        holder: "repository:2",
        requested: [REPOSITORIES],
        connect: async () =>
          connectedIn(
            await t.action(action("connection:connect"), {
              organization: "org-personal",
              reach: ["acme"],
              requested: [REPOSITORIES],
              method: "personal",
              blob: JSON.stringify({ code: "personal" }),
            }),
          ).connection,
        grants: [
          {
            resourceType: "repository",
            instance: "acme/site",
            permission: "read",
            maybeImmutableId: Option.none(),
          },
        ],
        callProtectedResource: ({ connection, organization, holder }) =>
          t.action(action("repositories:get"), {
            connection,
            caller: { organization, holder },
            id: "acme/site",
          }),
        verifyAuthorizedCall: async ({ connection, organization, holder }) => {
          const reply = await t.action(action("repositories:get"), {
            connection,
            caller: { organization, holder },
            id: "acme/site",
          });
          expect(reply).toMatchObject({
            status: "found",
            resource: { id: "acme/site" },
          });
          return reply;
        },
        maybeSetupStep: Option.none(),
        maybeExpiryFlow: Option.none(),
        maybeVerifyDisconnected: Option.none(),
      },
    ],
  };
}

describe("runConnectorConformance", () => {
  test("passes full multi-account-kind lifecycle including setup step, transient vs expiry errors, secret checks, and disconnect", async () => {
    const { t, backend } = makeSampleBackend();
    const report = await Effect.runPromise(runConnectorConformance(makeSpec(t, backend)));
    expect(report).toEqual({
      resourceTypesCount: 2,
      schemaProviders: ["sample-host"],
      verifiedAccountKinds: ["organization", "personal"],
    });
  });

  test("fails when connection:schema has a provider with no resource types or connection:types count disagrees", async () => {
    const { t, backend } = makeSampleBackend([]);
    const emptyTypesResult = await Effect.runPromise(
      Effect.result(
        runConnectorConformance({
          ...makeSpec(t, backend),
          backend: {
            ...backend,
            query: async (reference, args) =>
              getFunctionName(reference) === "connection:schema" ? [{ provider: "sample-host", resourceTypes: [] }] : await backend.query(reference, args),
          },
        }),
      ),
    );
    expect(Result.isFailure(emptyTypesResult)).toBe(true);
    if (Result.isFailure(emptyTypesResult)) expect(emptyTypesResult.failure.step).toBe("discovery:schema");

    const mismatchResult = await Effect.runPromise(
      Effect.result(
        runConnectorConformance({
          ...makeSpec(t, backend),
          backend: {
            ...backend,
            query: async (reference, args) => (getFunctionName(reference) === "connection:types" ? [] : await backend.query(reference, args)),
          },
        }),
      ),
    );
    expect(Result.isFailure(mismatchResult)).toBe(true);
    if (Result.isFailure(mismatchResult)) expect(mismatchResult.failure.step).toBe("discovery:types");
  });

  test("fails when the connected account reports a different method from the one requested", async () => {
    const { t, backend } = makeSampleBackend([]);
    const spec = makeSpec(t, backend);
    const personal = Option.getOrThrow(Arr.get(spec.accountKinds, 1));
    const result = await Effect.runPromise(Effect.result(runConnectorConformance({ ...spec, accountKinds: [{ ...personal, method: "organization" }] })));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure.step).toBe("accountKind:personal:method");
  });

  test("fails when accountKinds is empty", async () => {
    const { t, backend } = makeSampleBackend([]);
    const result = await Effect.runPromise(Effect.result(runConnectorConformance({ ...makeSpec(t, backend), accountKinds: [] })));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure.step).toBe("accountKinds");
  });

  test("fails when a reply leaks a connector secret", async () => {
    const { t, backend } = makeSampleBackend([]);
    const personalKind = Option.getOrThrow(Arr.get(makeSpec(t, backend).accountKinds, 1));
    const spec: ConnectorConformanceSpec = {
      ...makeSpec(t, backend),
      secrets: () => ["acme/site"],
      accountKinds: [personalKind],
    };
    const result = await Effect.runPromise(Effect.result(runConnectorConformance(spec)));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure.reason).toContain("leaked a connector secret");
  });

  test("fails when an ungranted call reaches the external provider boundary", async () => {
    const { t, backend } = makeSampleBackend([]);
    let fakeHttpCalls = 0;
    const baseKind = Option.getOrThrow(Arr.get(makeSpec(t, backend).accountKinds, 1));
    const result = await Effect.runPromise(
      Effect.result(
        runConnectorConformance({
          backend,
          httpCallCount: () => fakeHttpCalls,
          secrets: () => ["token-for-personal"],
          accountKinds: [
            {
              ...baseKind,
              callProtectedResource: async (input) => {
                fakeHttpCalls += 1;
                return await baseKind.callProtectedResource(input);
              },
            },
          ],
        }),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure.step).toBe("accountKind:personal:gate:ungranted");
  });

  test("fails when a transient non-expiry error falsely marks SignInExpired", async () => {
    const { t, backend } = makeSampleBackend([]);
    const baseKind = Option.getOrThrow(Arr.get(makeSpec(t, backend).accountKinds, 1));
    const result = await Effect.runPromise(
      Effect.result(
        runConnectorConformance({
          backend,
          httpCallCount: () => calls.length,
          secrets: () => ["token-for-personal"],
          accountKinds: [
            {
              ...baseKind,
              maybeExpiryFlow: Option.some({
                nonExpiryErrors: [
                  {
                    name: "403-mishandled-as-expired",
                    trigger: async () => {
                      behaviour.get = () => Effect.fail(signInExpired);
                    },
                    restore: async () => {
                      behaviour.get = () =>
                        Effect.succeed({
                          status: "found",
                          resource: { id: "acme/site", name: "site" },
                        });
                    },
                  },
                ],
                triggerExpiry: async () => {},
                restoreAfterExpiry: async () => {},
                reconnect: async () => "",
              }),
            },
          ],
        }),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure.reason).toContain("falsely marked SignInExpired");
  });
});

describe("guardLoopbackOnlyFetch", () => {
  let restore = () => {};
  afterEach(() => {
    restore();
    restore = () => {};
  });

  test("blocks off-machine hosts by default and permits 127.0.0.1 and explicitly allowed live hosts", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ ok: true }),
    });
    try {
      restore = guardLoopbackOnlyFetch();
      const local = await fetch(`${server.url.origin}/health`);
      expect(Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Boolean }))(await local.json())).toEqual({ ok: true });
      await expect(fetch("https://api.github.com/users/ozyman42/repos")).rejects.toThrow("which isn't this machine");
      restore();

      const seen: Array<string> = [];
      const prior = globalThis.fetch;
      globalThis.fetch = Object.assign(async (...[input]: Parameters<typeof fetch>) => {
        seen.push(new URL(input instanceof Request ? input.url : input).hostname);
        return Response.json({ allowed: true });
      }, prior);
      try {
        const unguard = guardLoopbackOnlyFetch({
          allowedLiveHosts: ["api.github.com"],
        });
        try {
          await fetch("https://api.github.com/users/ozyman42/repos");
          expect(seen).toEqual(["api.github.com"]);
          await expect(fetch("https://registry.npmjs.org/jive-connector-npm")).rejects.toThrow("which isn't this machine");
        } finally {
          unguard();
        }
      } finally {
        globalThis.fetch = prior;
      }
    } finally {
      await server.stop(true);
    }
  });
});
