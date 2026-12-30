import { describe, expect, test } from "bun:test";
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { CONNECTION_KEY, action, callsOn, connectedIn, importable, query, startBackend, withSampleSystem } from "../../testing/backend";
import { REPOSITORIES, exchanges, sampleHost, sampleSystem } from "../../testing/sample/system";
import { defineConnector } from "./connector";
import { DEFAULT_CONNECTION_OPTION_ID, type ConnectorConnectionOption } from "./declaration";
import { defineDeviceSignIn, deviceSignInTable, DeviceVerification, type DeviceSignInMethodHandler } from "./device-sign-in";
import { connectionTables } from "./tables";

withSampleSystem();

const option = (id: string): ConnectorConnectionOption => ({
  id,
  label: id,
  description: id,
  declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
});
const base = { providers: [sampleHost], system: sampleSystem, requireAccountActivation: () => false } as const;
const multi = { ...base, connectionOptions: [option("personal-account"), option("jive-app")] };
const organization = "org";
const owner = "owner";
const uses = [{ organization, reach: ["acme"] }];
const requested = [REPOSITORIES];
const accounts = query("connection:forOrganization");

describe("connection method", () => {
  test("exchange receives the sign-in owner and method with the original blob and requested types", async () => {
    type ExchangeInput = Parameters<typeof sampleSystem.exchange>[0];
    const seen: Array<ExchangeInput> = [];
    const connector = defineConnector({
      ...multi,
      system: {
        ...sampleSystem,
        exchange: (input: ExchangeInput) => {
          seen.push(input);
          return sampleSystem.exchange(input);
        },
      },
    });
    const t = startBackend({ "/convex/connection.ts": async () => connector.connection });
    const { connect } = callsOn(t);
    await connect("lasting", { method: "personal-account" });
    await connect("second");
    const blob = JSON.stringify({ code: "shared" });
    connectedIn(await t.action(action("connection:connectShared"), { owner, uses, requested, blob, method: "jive-app" }));
    expect(seen).toEqual([
      { organization, maybeMethod: Option.some("personal-account"), requested, blob: JSON.stringify({ code: "lasting" }) },
      { organization, maybeMethod: Option.none(), requested, blob: JSON.stringify({ code: "second" }) },
      { organization: `account:${owner}`, maybeMethod: Option.some("jive-app"), requested, blob },
    ]);
  });

  test("connect stores the selected option, superseding the legacy inference and any previous method", async () => {
    const inferred: Array<{ readonly id: string; readonly name: string }> = [];
    const connector = defineConnector({
      ...multi,
      legacyMethod: (account) => {
        inferred.push(account);
        return Option.some("personal-account");
      },
    });
    const t = startBackend({ "/convex/connection.ts": async () => connector.connection });
    const { connect, stored } = callsOn(t);
    const connection = await connect("lasting", { method: "jive-app" });
    expect(await stored()).toMatchObject({ method: "jive-app" });
    expect(await t.query(accounts, { organization })).toMatchObject([{ connection, method: "jive-app" }]);
    expect(inferred).toEqual([]);

    expect(await connect("lasting")).toBe(connection);
    expect(await stored()).not.toHaveProperty("method");
    expect(await t.query(accounts, { organization })).toMatchObject([{ connection, method: "personal-account" }]);
    expect(inferred).toEqual([{ id: "account-of-lasting", name: "Sample" }]);
    expect(await stored()).not.toHaveProperty("method");
  });

  test.each([DEFAULT_CONNECTION_OPTION_ID, "personal-account"])("a single declared option supplies %s on an older connection", async (id) => {
    const connector = defineConnector({ ...base, connectionOptions: [option(id)] });
    const t = startBackend({ "/convex/connection.ts": async () => connector.connection });
    const { connect, stored } = callsOn(t);
    const connection = await connect("lasting");
    expect(await stored()).not.toHaveProperty("method");
    expect(await t.query(accounts, { organization })).toMatchObject([{ connection, method: id }]);
  });

  test("ambiguous legacy accounts stay unclassified, including when the resolver returns None", async () => {
    for (const connector of [defineConnector(multi), defineConnector({ ...base, connectionOptions: [option("only")], legacyMethod: () => Option.none() })]) {
      const t = startBackend({ "/convex/connection.ts": async () => connector.connection });
      await callsOn(t).connect("lasting");
      const listed = await t.query(accounts, { organization });
      expect(listed).toHaveLength(1);
      expect(listed).not.toHaveProperty("0.method");
    }
  });

  test("importSealed keeps the organization and target method without exchanging the credential again", async () => {
    const source = startBackend({});
    const connection = await callsOn(source).connect("lasting");
    const exported = await source.query(query("connection:exportSealed"), { connection, organization });
    const connector = defineConnector(multi);
    const target = startBackend({ "/convex/connection.ts": async () => connector.connection });
    const imported = connectedIn(
      await target.action(action("connection:importSealed"), {
        ...importable(exported),
        fromSystem: sampleSystem.system,
        method: "personal-account",
      }),
    );
    expect(exchanges).toEqual(["lasting"]);
    expect(await callsOn(target).stored()).toMatchObject({ organization, method: "personal-account" });
    expect(await target.query(accounts, { organization })).toMatchObject([{ connection: imported.connection, method: "personal-account" }]);
  });

  test("device approval carries the pending option through connectShared and store to the organization's account", async () => {
    const connector = defineConnector(multi);
    const handler: DeviceSignInMethodHandler = {
      verification: DeviceVerification.Page({ url: "https://example.test/device" }),
      begin: async () => ({
        status: "granted",
        grant: {
          deviceCode: "lasting",
          userCode: "ABCD",
          expiresAt: Date.now() + 60_000,
          intervalMs: 1000,
          maybeVerificationUrl: Option.none(),
          maybeVerificationUrlComplete: Option.none(),
        },
      }),
      approve: async (ctx, { owner, uses, requested, deviceCode, method }) => {
        const answer = connectedIn(
          await ctx.runAction(action("connection:connectShared"), { owner, uses, requested, blob: JSON.stringify({ code: deviceCode }), method }),
        );
        return { status: "connected", account: "Sample", maybeConnectionId: Option.some(answer.connection), maybePreviousNotEnded: Option.none() };
      },
    };
    const device = defineDeviceSignIn({
      system: sampleSystem.system,
      name: "Sample",
      maybeSealingKey: () => Option.some(CONNECTION_KEY),
      methods: { "personal-account": handler, "jive-app": handler },
    });
    const t = convexTest(defineSchema({ ...connectionTables, deviceSignIns: deviceSignInTable }), {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connection.ts": async () => connector.connection,
      "/convex/deviceSignIn.ts": async () => device,
    });
    const started = await t.action(action("deviceSignIn:start"), { owner, organization, requested, method: "jive-app" });
    const { requestId } = Schema.decodeUnknownSync(Schema.Struct({ requestId: Schema.String }))(started);
    await t.run(async ({ db }) => {
      const row = Option.getOrThrow(
        Option.fromNullOr(
          await db
            .query("deviceSignIns")
            .withIndex("by_owner", (q) => q.eq("owner", owner))
            .unique(),
        ),
      );
      expect(row).toMatchObject({ method: "jive-app" });
      if (row.state.status === "waiting") await db.patch(row._id, { state: { ...row.state, pollAt: Date.now() - 1 } });
    });
    const polled = await t.action(action("deviceSignIn:poll"), { owner, organization, requestId, uses });
    const { connectionId } = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connectionId: Schema.String }))(polled);
    const row = Option.getOrThrow(Option.fromNullOr(await t.run(({ db }) => db.query("connections").withIndex("by_creation_time").first())));
    expect(row).toMatchObject({ _id: connectionId, method: "jive-app" });
    expect(await t.query(accounts, { organization })).toMatchObject([{ connection: connectionId, method: "jive-app" }]);
  });
});
