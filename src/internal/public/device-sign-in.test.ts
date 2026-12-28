import { describe, expect, test } from "bun:test";
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { CONNECTION_KEY, action, query } from "../../testing/backend";
import { DeviceVerification, defineDeviceSignIn, deviceSignInTable, type DeviceCodeGrant, type DeviceSignInAttempt } from "./device-sign-in";

const deviceSchema = defineSchema({ deviceSignIns: deviceSignInTable });
const REQUESTED = [{ provider: "observability", resourceType: "monitor" }];
/** The pages a grant names, each of which it may leave out. */
type Pages = Pick<DeviceCodeGrant, "maybeVerificationUrl" | "maybeVerificationUrlComplete">;
const page = (url: string): Pages => ({ maybeVerificationUrl: Option.some(url), maybeVerificationUrlComplete: Option.none() });
const completePage = (url: string): Pages => ({ maybeVerificationUrl: Option.none(), maybeVerificationUrlComplete: Option.some(url) });
const noPages: Pages = { maybeVerificationUrl: Option.none(), maybeVerificationUrlComplete: Option.none() };

const onOrigins = (...origins: ReadonlyArray<string>) => DeviceVerification.Origins({ origins, maybeDefaultUrl: Option.none() });
const requestIdIn = (reply: unknown) => Schema.decodeUnknownSync(Schema.Struct({ requestId: Schema.String }))(reply).requestId;

type Approve = (input: { readonly deviceCode: string; readonly requested: ReadonlyArray<{ provider: string; resourceType: string }> }) => DeviceSignInAttempt;
const approved: Approve = () => ({ status: "connected", account: "Maple US", maybeConnectionId: Option.some("conn-1"), maybePreviousNotEnded: Option.none() });

function setup(verification: DeviceVerification, pages: Pages, approve = approved) {
  const deviceSignIn = defineDeviceSignIn({
    system: "maple",
    name: "Maple",
    verification,
    maybeSealingKey: () => Option.some(CONNECTION_KEY),
    begin: async () => ({
      status: "granted",
      grant: { userCode: "ABCD-1234", deviceCode: "secret-device-code", expiresAt: Date.now() + 600_000, intervalMs: 1_000, ...pages },
    }),
    approve: async (_ctx, input) => approve(input),
  });
  return convexTest(deviceSchema, {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/deviceSignIn.ts": async () => deviceSignIn,
  });
}

describe("defineDeviceSignIn on one page", () => {
  test("accepts matching-origin URLs, and shows the page itself when the grant names none", async () => {
    const t = setup(DeviceVerification.Page({ url: "https://github.com/login/device" }), completePage("https://github.com/login/device?user_code=ABCD-1234"));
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
      requestId: requestIdIn(started),
    });
    expect(shown).toMatchObject({ status: "started", verificationUrl: "https://github.com/login/device" });
  });

  test("rejects unapproved origin and cancels reservation leaving no stored row", async () => {
    const t = setup(DeviceVerification.Page({ url: "https://github.com/login/device" }), page("https://evil.example/login/device"));
    const result = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(result).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
    expect(await t.run((ctx) => ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256))).toEqual([]);
  });
});

describe("defineDeviceSignIn on one origin", () => {
  test("allows grants matching the single approved origin", async () => {
    const t = setup(onOrigins("https://app.maple.dev"), {
      maybeVerificationUrl: Option.some("https://app.maple.dev/device"),
      maybeVerificationUrlComplete: Option.some("https://app.maple.dev/device?user_code=ABCD-1234"),
    });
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

  test("rejects other origins, and a grant that names no page when there is no default one", async () => {
    for (const pages of [page("https://app.eu.maple.dev/device"), page("http://app.maple.dev/device"), noPages]) {
      const t = setup(onOrigins("https://app.maple.dev"), pages);
      const result = await t.action(action("deviceSignIn:start"), {
        owner: "user-1",
        organization: "org-1",
        requested: REQUESTED,
      });
      expect(result).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
      expect(await t.run((ctx) => ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256))).toEqual([]);
    }
  });
});

describe("defineDeviceSignIn multi-origin support (US and EU)", () => {
  const MAPLE_ORIGINS = ["https://app.maple.dev", "https://app.eu.maple.dev"] as const;

  test.each([
    {
      name: "US origin with verificationUrlComplete",
      verificationUrl: "https://app.maple.dev/device",
      maybeComplete: Option.some("https://app.maple.dev/device?user_code=US-CODE"),
    },
    {
      name: "EU origin with verificationUrlComplete",
      verificationUrl: "https://app.eu.maple.dev/device",
      maybeComplete: Option.some("https://app.eu.maple.dev/device?user_code=EU-CODE"),
    },
    {
      name: "EU origin without verificationUrlComplete",
      verificationUrl: "https://app.eu.maple.dev/oauth/device",
      maybeComplete: Option.none<string>(),
    },
  ])("allows $name", async ({ verificationUrl, maybeComplete }) => {
    const approvedCalls: Array<unknown> = [];
    const t = setup(onOrigins(...MAPLE_ORIGINS), { ...page(verificationUrl), maybeVerificationUrlComplete: maybeComplete }, ({ deviceCode, requested }) => {
      approvedCalls.push({ deviceCode, requested });
      return { status: "connected", account: "Maple Account", maybeConnectionId: Option.some("conn-maple"), maybePreviousNotEnded: Option.none() };
    });

    const started = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(started).toMatchObject({
      status: "started",
      verificationUrl,
      ...Option.match(maybeComplete, { onNone: () => ({}), onSome: (verificationUrlComplete) => ({ verificationUrlComplete }) }),
    });

    // Advance pollAt into the past so poll claims immediately and verifies end-to-end sealing/opening.
    await t.run(async (ctx) => {
      for (const { _id, state } of await ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256)) {
        if (state.status === "waiting") await ctx.db.patch(_id, { state: { ...state, pollAt: Date.now() - 1 } });
      }
    });
    const polled = await t.action(action("deviceSignIn:poll"), {
      owner: "user-1",
      requestId: requestIdIn(started),
      organization: "org-1",
      uses: [{ organization: "org-1", reach: ["acme"] }],
    });
    expect(polled).toEqual({ status: "connected", account: "Maple Account", connectionId: "conn-maple" });
    expect(approvedCalls).toEqual([{ deviceCode: "secret-device-code", requested: REQUESTED }]);
  });

  test("shows the default page beside its origins when the grant names none", async () => {
    const t = setup(
      DeviceVerification.Origins({ origins: MAPLE_ORIGINS, maybeDefaultUrl: Option.some("https://app.maple.dev/device") }),
      completePage("https://app.eu.maple.dev/device?code=1"),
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
    { name: "unapproved third region", verificationUrl: "https://app.ap.maple.dev/device", maybeComplete: Option.none<string>() },
    { name: "unrelated https origin", verificationUrl: "https://evil.example/device", maybeComplete: Option.none<string>() },
    { name: "subdomain suffix spoof", verificationUrl: "https://app.maple.dev.evil.example/device", maybeComplete: Option.none<string>() },
    { name: "hyphenated prefix spoof", verificationUrl: "https://evil-app.maple.dev/device", maybeComplete: Option.none<string>() },
    { name: "non-https US origin", verificationUrl: "http://app.maple.dev/device", maybeComplete: Option.none<string>() },
    { name: "non-https EU origin", verificationUrl: "http://app.eu.maple.dev/device", maybeComplete: Option.none<string>() },
    { name: "javascript scheme", verificationUrl: "javascript:alert(1)", maybeComplete: Option.none<string>() },
    { name: "data scheme", verificationUrl: "data:text/html,hi", maybeComplete: Option.none<string>() },
    { name: "URL with username", verificationUrl: "https://user@app.maple.dev/device", maybeComplete: Option.none<string>() },
    { name: "URL with username and password", verificationUrl: "https://user:pass@app.eu.maple.dev/device", maybeComplete: Option.none<string>() },
    { name: "non-default port on approved host", verificationUrl: "https://app.maple.dev:8443/device", maybeComplete: Option.none<string>() },
    {
      name: "approved verificationUrl with unapproved verificationUrlComplete",
      verificationUrl: "https://app.maple.dev/device",
      maybeComplete: Option.some("https://evil.example/complete"),
    },
    {
      name: "approved verificationUrl with non-https verificationUrlComplete",
      verificationUrl: "https://app.eu.maple.dev/device",
      maybeComplete: Option.some("http://app.eu.maple.dev/complete"),
    },
    {
      name: "approved verificationUrl with credentials in verificationUrlComplete",
      verificationUrl: "https://app.maple.dev/device",
      maybeComplete: Option.some("https://u:p@app.maple.dev/complete"),
    },
    { name: "empty verificationUrl", verificationUrl: "", maybeComplete: Option.none<string>() },
  ])("strictly rejects $name", async ({ verificationUrl, maybeComplete }) => {
    const t = setup(onOrigins(...MAPLE_ORIGINS), { ...page(verificationUrl), maybeVerificationUrlComplete: maybeComplete });
    const result = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(result).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
    expect(await t.run((ctx) => ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test.each([
    { name: "empty origins array", verification: onOrigins() },
    { name: "one non-https entry in origins", verification: onOrigins("https://app.maple.dev", "http://app.eu.maple.dev") },
    { name: "malformed URL in origins", verification: onOrigins("https://app.maple.dev", "not-a-url") },
    { name: "credentials in origins", verification: onOrigins("https://user@app.maple.dev") },
    {
      name: "default page outside approved origins",
      verification: DeviceVerification.Origins({ origins: ["https://app.maple.dev"], maybeDefaultUrl: Option.some("https://other.dev/device") }),
    },
    { name: "page that isn't https", verification: DeviceVerification.Page({ url: "http://app.maple.dev/device" }) },
  ])("fails closed on misconfigured $name", async ({ verification }) => {
    const t = setup(verification, page("https://app.maple.dev/device"));
    const result = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
    });
    expect(result).toEqual({ status: "refused", reason: "Maple couldn't start authorization. Try again." });
    expect(await t.run((ctx) => ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256))).toEqual([]);
  });
});
