import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { defineSchema, makeFunctionReference } from "convex/server";
import { defineDeviceSignIn, deviceSignInTable, type DeviceCodeGrant, type DeviceSignInOptions } from "./device-sign-in";

const deviceSchema = defineSchema({ deviceSignIns: deviceSignInTable });
const CONNECTION_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`;
const REQUESTED = [{ provider: "observability", resourceType: "monitor" }];
const action = (name: string) => makeFunctionReference<"action">(name);
const query = (name: string) => makeFunctionReference<"query">(name);

const futureGrant = (overrides: Partial<DeviceCodeGrant> = {}): DeviceCodeGrant => ({
  userCode: "ABCD-1234",
  deviceCode: "secret-device-code",
  expiresAt: Date.now() + 600_000,
  intervalMs: 1_000,
  ...overrides,
});

function setup(
  originConfig:
    | { readonly verificationUrl: string; readonly origins?: ReadonlyArray<string> }
    | { readonly origin: string; readonly verificationUrl?: string }
    | { readonly origins: ReadonlyArray<string>; readonly verificationUrl?: string },
  begin: DeviceSignInOptions["begin"],
  approve: DeviceSignInOptions["approve"] = async () => ({
    status: "connected",
    account: "Maple US",
    connectionId: "conn-1",
  }),
) {
  const deviceSignIn = defineDeviceSignIn({
    system: "maple",
    name: "Maple",
    sealingKey: () => CONNECTION_KEY,
    begin,
    approve,
    ...originConfig,
  });
  return convexTest(deviceSchema, {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/deviceSignIn.ts": async () => deviceSignIn,
  });
}

describe("defineDeviceSignIn single verificationUrl (backward compatible)", () => {
  test("accepts matching-origin URLs and default fallback when grant omits verificationUrl", async () => {
    const t = setup(
      { verificationUrl: "https://github.com/login/device" },
      async () => futureGrant({ verificationUrlComplete: "https://github.com/login/device?user_code=ABCD-1234" }),
    );
    const started = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(started).toMatchObject({
      status: "started",
      userCode: "ABCD-1234",
      verificationUrl: "https://github.com/login/device",
      verificationUrlComplete: "https://github.com/login/device?user_code=ABCD-1234",
    });
    const shown = await t.query(query("deviceSignIn:present"), {
      owner: "user-1",
      organization: "org-1",
      requestId: started.requestId,
    });
    expect(shown).toMatchObject({ status: "started", verificationUrl: "https://github.com/login/device" });
  });

  test("rejects unapproved origin and cancels reservation leaving no stored row", async () => {
    const t = setup(
      { verificationUrl: "https://github.com/login/device" },
      async () => futureGrant({ verificationUrl: "https://evil.example/login/device" }),
    );
    const result = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(result).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
    expect(await t.run((ctx) => ctx.db.query("deviceSignIns").collect())).toEqual([]);
  });
});

describe("defineDeviceSignIn single origin option", () => {
  test("allows grants matching the single approved origin", async () => {
    const t = setup(
      { origin: "https://app.maple.dev" },
      async () => futureGrant({
        verificationUrl: "https://app.maple.dev/device",
        verificationUrlComplete: "https://app.maple.dev/device?user_code=ABCD-1234",
      }),
    );
    const started = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(started).toMatchObject({
      status: "started",
      verificationUrl: "https://app.maple.dev/device",
      verificationUrlComplete: "https://app.maple.dev/device?user_code=ABCD-1234",
    });
  });

  test("rejects other origins and missing grant.verificationUrl when no fallback verificationUrl is set", async () => {
    for (const grant of [
      futureGrant({ verificationUrl: "https://app.eu.maple.dev/device" }),
      futureGrant({ verificationUrl: "http://app.maple.dev/device" }),
      futureGrant(),
    ]) {
      const t = setup({ origin: "https://app.maple.dev" }, async () => grant);
      const result = await t.action(action("deviceSignIn:start"), {
        owner: "user-1",
        organization: "org-1",
        requested: REQUESTED,
      });
      expect(result).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
      expect(await t.run((ctx) => ctx.db.query("deviceSignIns").collect())).toEqual([]);
    }
  });
});

describe("defineDeviceSignIn multi-origin support (US and EU)", () => {
  const MAPLE_ORIGINS = ["https://app.maple.dev", "https://app.eu.maple.dev"] as const;

  test.each([
    {
      name: "US origin with verificationUrlComplete",
      verificationUrl: "https://app.maple.dev/device",
      verificationUrlComplete: "https://app.maple.dev/device?user_code=US-CODE",
    },
    {
      name: "EU origin with verificationUrlComplete",
      verificationUrl: "https://app.eu.maple.dev/device",
      verificationUrlComplete: "https://app.eu.maple.dev/device?user_code=EU-CODE",
    },
    {
      name: "EU origin without verificationUrlComplete",
      verificationUrl: "https://app.eu.maple.dev/oauth/device",
      verificationUrlComplete: undefined,
    },
  ])("allows $name", async ({ verificationUrl, verificationUrlComplete }) => {
    const approvedCalls: Array<{ deviceCode: string; requested: ReadonlyArray<{ provider: string; resourceType: string }> }> = [];
    const t = setup(
      { origins: MAPLE_ORIGINS },
      async () => futureGrant({ verificationUrl, ...(verificationUrlComplete === undefined ? {} : { verificationUrlComplete }) }),
      async (_ctx, input) => {
        approvedCalls.push({ deviceCode: input.deviceCode, requested: input.requested });
        return { status: "connected", account: "Maple Account", connectionId: "conn-maple" };
      },
    );

    const started = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(started).toMatchObject({
      status: "started",
      verificationUrl,
      ...(verificationUrlComplete === undefined ? {} : { verificationUrlComplete }),
    });

    // Advance pollAt into the past so poll claims immediately and verifies end-to-end sealing/opening.
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("deviceSignIns").first())!;
      if (row.state.status === "waiting") {
        await ctx.db.patch(row._id, { state: { ...row.state, pollAt: Date.now() - 1 } });
      }
    });
    const polled = await t.action(action("deviceSignIn:poll"), {
      owner: "user-1",
      requestId: started.requestId,
      organization: "org-1",
      uses: [{ organization: "org-1", reach: ["acme"] }],
    });
    expect(polled).toEqual({ status: "connected", account: "Maple Account", connectionId: "conn-maple" });
    expect(approvedCalls).toEqual([{ deviceCode: "secret-device-code", requested: REQUESTED }]);
  });

  test("allows fallback verificationUrl when supplied alongside origins", async () => {
    const t = setup(
      { verificationUrl: "https://app.maple.dev/device", origins: MAPLE_ORIGINS },
      async () => futureGrant({ verificationUrlComplete: "https://app.eu.maple.dev/device?code=1" }),
    );
    const started = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(started).toMatchObject({
      status: "started",
      verificationUrl: "https://app.maple.dev/device",
      verificationUrlComplete: "https://app.eu.maple.dev/device?code=1",
    });
  });

  test.each([
    { name: "unapproved third region", verificationUrl: "https://app.ap.maple.dev/device", verificationUrlComplete: undefined },
    { name: "unrelated https origin", verificationUrl: "https://evil.example/device", verificationUrlComplete: undefined },
    { name: "subdomain suffix spoof", verificationUrl: "https://app.maple.dev.evil.example/device", verificationUrlComplete: undefined },
    { name: "hyphenated prefix spoof", verificationUrl: "https://evil-app.maple.dev/device", verificationUrlComplete: undefined },
    { name: "non-https US origin", verificationUrl: "http://app.maple.dev/device", verificationUrlComplete: undefined },
    { name: "non-https EU origin", verificationUrl: "http://app.eu.maple.dev/device", verificationUrlComplete: undefined },
    { name: "javascript scheme", verificationUrl: "javascript:alert(1)", verificationUrlComplete: undefined },
    { name: "data scheme", verificationUrl: "data:text/html,hi", verificationUrlComplete: undefined },
    { name: "URL with username", verificationUrl: "https://user@app.maple.dev/device", verificationUrlComplete: undefined },
    { name: "URL with username and password", verificationUrl: "https://user:pass@app.eu.maple.dev/device", verificationUrlComplete: undefined },
    { name: "non-default port on approved host", verificationUrl: "https://app.maple.dev:8443/device", verificationUrlComplete: undefined },
    { name: "approved verificationUrl with unapproved verificationUrlComplete", verificationUrl: "https://app.maple.dev/device", verificationUrlComplete: "https://evil.example/complete" },
    { name: "approved verificationUrl with non-https verificationUrlComplete", verificationUrl: "https://app.eu.maple.dev/device", verificationUrlComplete: "http://app.eu.maple.dev/complete" },
    { name: "approved verificationUrl with credentials in verificationUrlComplete", verificationUrl: "https://app.maple.dev/device", verificationUrlComplete: "https://u:p@app.maple.dev/complete" },
    { name: "empty verificationUrl", verificationUrl: "", verificationUrlComplete: undefined },
  ])("strictly rejects $name", async ({ verificationUrl, verificationUrlComplete }) => {
    const t = setup(
      { origins: MAPLE_ORIGINS },
      async () => futureGrant({
        verificationUrl,
        ...(verificationUrlComplete === undefined ? {} : { verificationUrlComplete }),
      }),
    );
    const result = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(result).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
    expect(await t.run((ctx) => ctx.db.query("deviceSignIns").collect())).toEqual([]);
  });

  test.each([
    { name: "empty origins array", config: { origins: [] } },
    { name: "one non-https entry in origins", config: { origins: ["https://app.maple.dev", "http://app.eu.maple.dev"] } },
    { name: "malformed URL in origins", config: { origins: ["https://app.maple.dev", "not-a-url"] } },
    { name: "credentials in origins", config: { origins: ["https://user@app.maple.dev"] } },
    { name: "fallback verificationUrl outside approved origins", config: { verificationUrl: "https://other.dev/device", origins: ["https://app.maple.dev"] } },
  ])("fails closed on misconfigured $name", async ({ config }) => {
    const t = setup(config, async () => futureGrant({ verificationUrl: "https://app.maple.dev/device" }));
    const result = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(result).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
    expect(await t.run((ctx) => ctx.db.query("deviceSignIns").collect())).toEqual([]);
  });
});
