import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { Array as Arr, Option } from "effect";
import { CONNECTION_KEY, action, mutation, query } from "../../testing/backend";
import { untyped } from "../../testing/sample/system";
import { DeviceVerification, defineDeviceSignIn, deviceSignInTable, type DeviceCodeGrant, type DeviceSignInAttempt } from "./device-sign-in";

/** Who may see, claim, finish or replace a device sign-in, and when: each check its other tests pass without. */

const START = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
const OWNER = "account-1";
const REQUESTED = [{ provider: "observability", resourceType: "monitor" }];
const OTHER_REQUESTED = [{ provider: "observability", resourceType: "dashboard" }];
const UNAVAILABLE = { status: "refused", reason: "This Maple sign-in is unavailable to this account." };
const BUSY = { status: "refused", reason: "A Maple sign-in is already in progress for this account." };
const COULD_NOT_START = { status: "refused", reason: "Maple couldn't start authorization. Try again." };

let now = START;
const at = (time: number) => {
  now = time;
  setSystemTime(new Date(time));
};
beforeEach(() => at(START));
afterEach(() => {
  setSystemTime();
});

const usualGrant = (): DeviceCodeGrant => ({
  userCode: "ABCD-1234",
  deviceCode: "device-code",
  expiresAt: now + 10 * MINUTE,
  intervalMs: 1000,
  maybeVerificationUrl: Option.none(),
  maybeVerificationUrlComplete: Option.none(),
});
const connected: DeviceSignInAttempt = { status: "connected", account: "Maple", maybeConnectionId: Option.none(), maybePreviousNotEnded: Option.none() };

/** The fields of a grant that a test is about, over the usual ones. */
type Changes = Readonly<Record<string, unknown>>;

function deviceBackend(input: { readonly grant: Changes; readonly attempt: DeviceSignInAttempt; readonly maybeKey: Option.Option<string> }) {
  const functions = defineDeviceSignIn({
    system: "maple",
    name: "Maple",
    verification: DeviceVerification.Page({ url: "https://app.maple.dev/device" }),
    maybeSealingKey: () => input.maybeKey,
    begin: async () => ({ status: "granted", grant: untyped({ ...usualGrant(), ...input.grant }) }),
    approve: async () => input.attempt,
  });
  const t = convexTest(defineSchema({ deviceSignIns: deviceSignInTable }), {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/deviceSignIn.ts": async () => functions,
  });
  const call = (name: string, args: Record<string, unknown>) => t.mutation(mutation(`deviceSignIn:${name}`), { owner: OWNER, ...args });
  const rows = () => t.run((ctx) => ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256));
  return {
    rows,
    /** The one sign-in stored; throws when there is none. */
    row: async () => Option.getOrThrow(Arr.head(await rows())),
    start: (organization = "org-1", requested = REQUESTED) => t.action(action("deviceSignIn:start"), { owner: OWNER, organization, requested }),
    poll: (requestId: string) => t.action(action("deviceSignIn:poll"), { owner: OWNER, requestId, uses: [{ organization: "org-1", reach: ["*"] }] }),
    present: (requestId: string) => t.query(query("deviceSignIn:present"), { owner: OWNER, organization: "org-1", requestId }),
    reserve: (requestId: string) => call("reserve", { organization: "org-1", requestId, requested: REQUESTED }),
    cancelStart: (requestId: string) => call("cancelStart", { requestId }),
    activate: (requestId: string) => call("activate", { requestId, userCode: "A", intervalMs: 1000, expiresAt: now + MINUTE, sealed: "x.y", keyVersion: 1 }),
    claim: (requestId: string, claimId: string) => call("claim", { requestId, claimId, organizations: ["org-1"] }),
    finish: (requestId: string, claimId: string) => call("finishPoll", { requestId, claimId, result: { status: "retry", extraMs: 0 } }),
  };
}
const usual = { grant: {}, attempt: connected, maybeKey: Option.some(CONNECTION_KEY) };

describe("starting", () => {
  test("holds no place once the code can't be sealed", async () => {
    const device = deviceBackend({ ...usual, maybeKey: Option.none() });
    expect(await device.start()).toEqual({ status: "refused", reason: "Jive couldn't protect the Maple authorization request." });
    expect(await device.rows()).toEqual([]);
  });

  test("again shows the same sign-in only to its organization, for the same resources", async () => {
    const device = deviceBackend(usual);
    expect(await device.start()).toMatchObject({ status: "started" });
    const { requestId } = await device.row();
    expect(await device.start("org-2")).toEqual(BUSY);
    expect(await device.start("org-1", OTHER_REQUESTED)).toEqual(BUSY);
    expect(await device.start("org-1", [...REQUESTED, ...OTHER_REQUESTED])).toEqual(BUSY);
    expect(await device.start()).toMatchObject({ status: "started", requestId });
  });

  test("doesn't replace an expired sign-in while a poll holds it", async () => {
    const device = deviceBackend({ ...usual, grant: { expiresAt: START + MINUTE } });
    await device.start();
    const { requestId } = await device.row();
    at(START + MINUTE - 1);
    expect(await device.claim(requestId, "claim")).toMatchObject({ status: "claimed" });
    at(START + MINUTE + 1);
    expect(await device.start()).toEqual(BUSY);
    at(START + 4 * MINUTE);
    expect(await device.reserve("next")).toEqual({ status: "reserved" });
  });

  test("is cancelled only for its own request, and only until it has started", async () => {
    const device = deviceBackend(usual);
    await device.reserve("mine");
    await device.cancelStart("another");
    expect(await device.row()).toMatchObject({ requestId: "mine", state: { status: "starting" } });
    expect(await device.activate("mine")).toMatchObject({ status: "started" });
    await device.cancelStart("mine");
    expect(await device.row()).toMatchObject({ requestId: "mine", state: { status: "waiting" } });
  });

  test("is activated only for its own request, and once", async () => {
    const device = deviceBackend(usual);
    await device.reserve("mine");
    expect(await device.activate("another")).toEqual(UNAVAILABLE);
    expect(await device.activate("mine")).toMatchObject({ status: "started" });
    expect(await device.activate("mine")).toEqual(UNAVAILABLE);
  });

  test.each([
    { name: "no device code", grant: { deviceCode: "" } },
    { name: "neither a user code nor a complete page", grant: { userCode: "" } },
    { name: "an interval under a second", grant: { intervalMs: 999 } },
    { name: "an interval that is no whole number", grant: { intervalMs: 1000.5 } },
    { name: "an end that has passed", grant: { expiresAt: START } },
    { name: "an end that is no whole number", grant: { expiresAt: START + MINUTE + 0.5 } },
    { name: "a page with only a password", grant: { maybeVerificationUrl: Option.some("https://:secret@app.maple.dev/device") } },
    { name: "a page with only a user", grant: { maybeVerificationUrl: Option.some("https://user@app.maple.dev/device") } },
  ])("refuses a grant with $name, and holds no place", async ({ grant }) => {
    const device = deviceBackend({ ...usual, grant });
    expect(await device.start()).toEqual(COULD_NOT_START);
    expect(await device.rows()).toEqual([]);
  });

  const elsewhere = "https://other.example/device";
  test.each([
    { name: "names a page the old way", grant: { verificationUrl: elsewhere } },
    { name: "names a complete page the old way", grant: { verificationUrlComplete: elsewhere } },
    { name: "doesn't say whether it names a page", grant: { maybeVerificationUrl: elsewhere } },
    { name: "doesn't say whether it names a complete page", grant: { maybeVerificationUrlComplete: elsewhere } },
  ])("refuses a grant that $name, since no check read that page, and holds no place", async ({ grant }) => {
    const device = deviceBackend({ ...usual, grant });
    expect(await device.start()).toEqual(COULD_NOT_START);
    expect(await device.rows()).toEqual([]);
  });

  test("takes a grant without a user code that has a complete page", async () => {
    const device = deviceBackend({ ...usual, grant: { userCode: "", maybeVerificationUrlComplete: Option.some("https://app.maple.dev/device?code=1") } });
    expect(await device.start()).toMatchObject({ status: "started", userCode: "", verificationUrlComplete: "https://app.maple.dev/device?code=1" });
  });
});

describe("polling", () => {
  test("is only for the sign-in's own request, once it has started", async () => {
    const device = deviceBackend(usual);
    await device.reserve("mine");
    expect(await device.claim("mine", "claim")).toEqual(UNAVAILABLE);
    await device.activate("mine");
    at(START + 2000);
    expect(await device.claim("another", "claim")).toEqual(UNAVAILABLE);
    expect(await device.claim("mine", "claim")).toMatchObject({ status: "claimed", sealed: "x.y" });
  });

  test("is one at a time, however often it is asked", async () => {
    const device = deviceBackend({ ...usual, grant: {} });
    await device.start();
    const { requestId } = await device.row();
    at(START + 2000);
    expect(await device.claim(requestId, "first")).toMatchObject({ status: "claimed" });
    // Long after the interval, and still within the first one's hold.
    at(START + MINUTE);
    expect(await device.claim(requestId, "second")).toEqual({ status: "pending", pollAfterMs: 1000 });
    expect(await device.row()).toMatchObject({ state: { claim: "first" } });
  });

  test("is finished only by its own claim, for its own request", async () => {
    const device = deviceBackend(usual);
    await device.start();
    const { requestId } = await device.row();
    at(START + 2000);
    await device.claim(requestId, "first");
    expect(await device.finish("another", "first")).toEqual(UNAVAILABLE);
    expect(await device.finish(requestId, "second")).toEqual(UNAVAILABLE);
    expect(await device.row()).toMatchObject({ state: { claim: "first" } });
    expect(await device.finish(requestId, "first")).toEqual({ status: "pending", pollAfterMs: 1000 });
  });

  test("again after the sign-in expired is over", async () => {
    const device = deviceBackend({ ...usual, grant: { expiresAt: START + MINUTE } });
    await device.start();
    const { requestId } = await device.row();
    at(START + MINUTE - 1);
    await device.claim(requestId, "first");
    at(START + MINUTE);
    expect(await device.finish(requestId, "first")).toEqual({ status: "expired" });
    expect(await device.row()).toMatchObject({ state: { status: "finished", result: { status: "expired" } } });
  });
});

test("a connected sign-in is stored with what it says and nothing else the connector put there", async () => {
  const device = deviceBackend({ ...usual, attempt: untyped({ ...connected, connectionId: "unread" }) });
  await device.start();
  const { requestId } = await device.row();
  at(START + 2000);
  expect(await device.poll(requestId)).toEqual({ status: "connected", account: "Maple" });
  expect(await device.row()).toMatchObject({ state: { status: "finished", result: { status: "connected", account: "Maple" } } });
});

describe("showing a sign-in", () => {
  test("is only for its own request, until it expires", async () => {
    const device = deviceBackend({ ...usual, grant: { expiresAt: START + MINUTE } });
    await device.start();
    const { requestId } = await device.row();
    expect(await device.present(requestId)).toMatchObject({ status: "started", requestId });
    expect(JSON.stringify(await device.present("another"))).toBe("null");
    at(START + MINUTE);
    expect(JSON.stringify(await device.present(requestId))).toBe("null");
  });
});
