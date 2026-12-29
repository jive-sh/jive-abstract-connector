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

describe("defineDeviceSignIn multi-option support", () => {
  const OAUTH_URL = "https://github.com/login/device";
  const APP_URL = "https://github.com/apps/jive-sh/installations/new";

  function setupMultiOption() {
    const startedWith: Array<{
      readonly method: string;
      readonly owner: string;
      readonly organization: string;
      readonly inputs: Readonly<Record<string, string>>;
    }> = [];
    const approvedWith: Array<{ readonly method: string; readonly deviceCode: string; readonly organization: string }> = [];
    const deviceSignIn = defineDeviceSignIn({
      system: "github",
      name: "GitHub",
      maybeSealingKey: () => Option.some(CONNECTION_KEY),
      methods: {
        "personal-account": {
          verification: DeviceVerification.Page({ url: OAUTH_URL }),
          begin: async ({ owner, organization, inputs }) => {
            startedWith.push({ method: "personal-account", owner, organization, inputs });
            return {
              status: "granted",
              grant: {
                userCode: "OAUTH-1234",
                deviceCode: "oauth-device-code",
                expiresAt: Date.now() + 600_000,
                intervalMs: 1_000,
                maybeVerificationUrl: Option.none(),
                maybeVerificationUrlComplete: Option.none(),
              },
            };
          },
          approve: async (_ctx, { deviceCode, organization }) => {
            approvedWith.push({ method: "personal-account", deviceCode, organization });
            return { status: "connected", account: "octocat", maybeConnectionId: Option.some("conn-oauth"), maybePreviousNotEnded: Option.none() };
          },
        },
        "jive-app": {
          verification: DeviceVerification.Page({ url: APP_URL }),
          begin: async ({ owner, organization, inputs }) => {
            startedWith.push({ method: "jive-app", owner, organization, inputs });
            return {
              status: "granted",
              grant: {
                userCode: "",
                deviceCode: "app-install-state",
                expiresAt: Date.now() + 600_000,
                intervalMs: 1_000,
                maybeVerificationUrl: Option.some(APP_URL),
                maybeVerificationUrlComplete: Option.some(APP_URL),
              },
            };
          },
          approve: async (_ctx, { deviceCode, organization }) => {
            approvedWith.push({ method: "jive-app", deviceCode, organization });
            return { status: "connected", account: "jive-sh[bot] (acme)", maybeConnectionId: Option.some("conn-app"), maybePreviousNotEnded: Option.none() };
          },
        },
      },
    });
    const t = convexTest(deviceSchema, {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/deviceSignIn.ts": async () => deviceSignIn,
    });
    return { t, startedWith, approvedWith };
  }

  test("refuses missing or unknown method naming valid option IDs", async () => {
    const { t, startedWith } = setupMultiOption();
    expect(
      await t.action(action("deviceSignIn:start"), {
        owner: "user-1",
        organization: "org-1",
        requested: REQUESTED,
      }),
    ).toEqual({
      status: "refused",
      reason: "GitHub requires a connection option (method); valid options: personal-account, jive-app.",
    });
    expect(
      await t.action(action("deviceSignIn:start"), {
        owner: "user-1",
        organization: "org-1",
        requested: REQUESTED,
        method: "pat",
      }),
    ).toEqual({
      status: "refused",
      reason: 'GitHub has no connection option "pat"; valid options: personal-account, jive-app.',
    });
    expect(startedWith).toEqual([]);
  });

  test("dispatches start, present, and poll to the chosen option and distinguishes methods during concurrent starts", async () => {
    const { t, startedWith, approvedWith } = setupMultiOption();
    const appStart = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      inputs: { organization: "acme" },
      requested: REQUESTED,
      method: "jive-app",
    });
    expect(appStart).toMatchObject({
      status: "started",
      userCode: "",
      verificationUrl: APP_URL,
      verificationUrlComplete: APP_URL,
    });
    const appRequestId = requestIdIn(appStart);
    expect(startedWith).toEqual([{ method: "jive-app", owner: "user-1", organization: "org-1", inputs: { organization: "acme" } }]);

    // Re-starting the same method re-shows the existing sign-in; starting a different method is busy.
    expect(
      await t.action(action("deviceSignIn:start"), {
        owner: "user-1",
        organization: "org-1",
        requested: REQUESTED,
        method: "jive-app",
      }),
    ).toMatchObject({ status: "started", requestId: appRequestId, verificationUrl: APP_URL });
    expect(
      await t.action(action("deviceSignIn:start"), {
        owner: "user-1",
        organization: "org-1",
        requested: REQUESTED,
        method: "personal-account",
      }),
    ).toEqual({ status: "refused", reason: "A GitHub sign-in is already in progress for this account." });
    expect(
      await t.query(query("deviceSignIn:present"), {
        owner: "user-1",
        organization: "org-1",
        requestId: appRequestId,
      }),
    ).toMatchObject({ status: "started", requestId: appRequestId, verificationUrl: APP_URL, verificationUrlComplete: APP_URL });

    // Advance pollAt and verify poll dispatches to jive-app's approve handler.
    await t.run(async (ctx) => {
      for (const { _id, state } of await ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256)) {
        if (state.status === "waiting") await ctx.db.patch(_id, { state: { ...state, pollAt: Date.now() - 1 } });
      }
    });
    expect(
      await t.action(action("deviceSignIn:poll"), {
        owner: "user-1",
        requestId: appRequestId,
        organization: "org-1",
        uses: [{ organization: "org-1", reach: ["acme"] }],
      }),
    ).toEqual({ status: "connected", account: "jive-sh[bot] (acme)", connectionId: "conn-app" });
    expect(approvedWith).toEqual([{ method: "jive-app", deviceCode: "app-install-state", organization: "org-1" }]);

    // After finishing jive-app, personal-account can start and poll cleanly.
    const oauthStart = await t.action(action("deviceSignIn:start"), {
      owner: "user-1",
      organization: "org-1",
      requested: REQUESTED,
      method: "personal-account",
    });
    expect(oauthStart).toMatchObject({ status: "started", userCode: "OAUTH-1234", verificationUrl: OAUTH_URL });
    const oauthRequestId = requestIdIn(oauthStart);
    await t.run(async (ctx) => {
      for (const { _id, state } of await ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256)) {
        if (state.status === "waiting") await ctx.db.patch(_id, { state: { ...state, pollAt: Date.now() - 1 } });
      }
    });
    expect(
      await t.action(action("deviceSignIn:poll"), {
        owner: "user-1",
        requestId: oauthRequestId,
        organization: "org-1",
        uses: [{ organization: "org-1", reach: ["acme"] }],
      }),
    ).toEqual({ status: "connected", account: "octocat", connectionId: "conn-oauth" });
    expect(approvedWith).toEqual([
      { method: "jive-app", deviceCode: "app-install-state", organization: "org-1" },
      { method: "personal-account", deviceCode: "oauth-device-code", organization: "org-1" },
    ]);
  });

  test("single-option legacy defineDeviceSignIn accepts omitted or default method and refuses unknown method", async () => {
    const t = setup(DeviceVerification.Page({ url: OAUTH_URL }), noPages);
    expect(
      await t.action(action("deviceSignIn:start"), {
        owner: "user-1",
        organization: "org-1",
        requested: REQUESTED,
        method: "unknown",
      }),
    ).toEqual({ status: "refused", reason: 'Maple does not support connection option "unknown".' });
    expect(
      await t.action(action("deviceSignIn:start"), {
        owner: "user-1",
        organization: "org-1",
        requested: REQUESTED,
        method: "default",
      }),
    ).toMatchObject({ status: "started", verificationUrl: OAUTH_URL });
  });

  test("throws at startup on empty methods or invalid method slug", () => {
    expect(() =>
      defineDeviceSignIn({
        system: "github",
        name: "GitHub",
        maybeSealingKey: () => Option.some(CONNECTION_KEY),
        methods: {},
      }),
    ).toThrow("must declare at least one method");
    expect(() =>
      defineDeviceSignIn({
        system: "github",
        name: "GitHub",
        maybeSealingKey: () => Option.some(CONNECTION_KEY),
        methods: {
          InvalidSlug: {
            verification: DeviceVerification.Page({ url: OAUTH_URL }),
            begin: async () => ({ status: "failed" }),
            approve: async () => ({ status: "expired" }),
          },
        },
      }),
    ).toThrow('invalid method id "InvalidSlug"');
  });
});
