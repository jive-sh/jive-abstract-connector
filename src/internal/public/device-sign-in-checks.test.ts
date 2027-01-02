import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Array as Arr, Effect, Option, Struct } from "effect";
import { CONNECTION_KEY, action, mutation, query, sampleModules, withSampleSystem } from "../../testing/backend";
import { REPOSITORIES, behaviour, codedFailure, untyped } from "../../testing/sample/system";
import {
  DeviceVerification,
  defineDeviceSignIn,
  deviceSignInTable,
  type DeviceCodeGrant,
  type DeviceSignInAttempt,
  type DeviceSignInMethodHandler,
} from "./device-sign-in";
import type { ConnectorConnectionApi } from "./provider-schema";
import type { SystemFailure } from "./system";
import { connectionTables } from "./tables";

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

type Retry = Extract<DeviceSignInAttempt, { status: "retry" }>;

function deviceBackend(input: {
  readonly grant: Changes;
  readonly attempt: DeviceSignInAttempt | DeviceSignInMethodHandler["approve"];
  readonly maybeKey: Option.Option<string>;
}) {
  const { attempt } = input;
  const functions = defineDeviceSignIn({
    system: "maple",
    name: "Maple",
    verification: DeviceVerification.Page({ url: "https://app.maple.dev/device" }),
    maybeSealingKey: () => input.maybeKey,
    begin: async () => ({ status: "granted", grant: untyped({ ...usualGrant(), ...input.grant }) }),
    approve: typeof attempt === "function" ? attempt : async () => attempt,
  });
  const t = convexTest(defineSchema({ ...connectionTables, deviceSignIns: deviceSignInTable }), {
    ...sampleModules,
    "/convex/deviceSignIn.ts": async () => functions,
  });
  const call = (name: string, args: Record<string, unknown>) => t.mutation(mutation(`deviceSignIn:${name}`), { owner: OWNER, ...args });
  const rows = () => t.run((ctx) => ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256));
  const row = async () => Option.getOrThrow(Arr.head(await rows()));
  return {
    rows,
    row,
    waiting: async () => {
      const { state } = await row();
      return Option.getOrThrow(state.status === "waiting" ? Option.some(state) : Option.none());
    },
    start: (organization = "org-1", requested = REQUESTED) => t.action(action("deviceSignIn:start"), { owner: OWNER, organization, requested }),
    poll: (requestId: string) => t.action(action("deviceSignIn:poll"), { owner: OWNER, requestId, uses: [{ organization: "org-1", reach: ["*"] }] }),
    present: (requestId: string) => t.query(query("deviceSignIn:present"), { owner: OWNER, organization: "org-1", requestId }),
    reserve: (requestId: string) => call("reserve", { organization: "org-1", requestId, requested: REQUESTED }),
    cancelStart: (requestId: string) => call("cancelStart", { requestId }),
    activate: (requestId: string) => call("activate", { requestId, userCode: "A", intervalMs: 1000, expiresAt: now + MINUTE, sealed: "x.y", keyVersion: 1 }),
    claim: (requestId: string, claimId: string) => call("claim", { requestId, claimId, organizations: ["org-1"] }),
    finish: (requestId: string, claimId: string, result: Retry = { status: "retry", extraMs: 0 }) =>
      call("finishPoll", { requestId, claimId, result }),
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

describe("retrying a device sign-in", () => {
  withSampleSystem();

  test("each exchange delay applies once, and an early poll never reaches the system", async () => {
    type Connect = ConnectorConnectionApi["connect"];
    const connect = makeFunctionReference<"action", Connect["_args"], Connect["_returnType"]>("connection:connect");
    const attempts: Array<string> = [];
    const pending = codedFailure("private message", "refused");
    let failure: SystemFailure = pending;
    behaviour.exchange = ({ blob }) => {
      attempts.push(blob);
      return Effect.fail(failure);
    };
    const device = deviceBackend({
      ...usual,
      attempt: async (ctx, { organization, deviceCode, requested }): Promise<DeviceSignInAttempt> => {
        const reply = await ctx.runAction(connect, { organization, requested, reach: ["acme"], blob: JSON.stringify({ code: deviceCode }) });
        if (reply.status !== "refused") return connected;
        return { status: "retry", extraMs: 0, ...Struct.pick(reply, ["retryAfterMs"]) };
      },
    });
    expect(await device.start("org-1", [REPOSITORIES])).toMatchObject({ status: "started" });
    const { requestId } = await device.row();
    const code = JSON.stringify({ code: usualGrant().deviceCode });
    for (const step of [
      { outcome: { ...pending, retryAfterMs: 8000 }, delay: 8000, prior: [] },
      { outcome: { ...pending, retryAfterMs: 3000 }, delay: 3000, prior: [code] },
      { outcome: pending, delay: 1000, prior: [code, code] },
      { outcome: pending, delay: 1000, prior: [code, code, code] },
    ]) {
      failure = step.outcome;
      const { pollAt, intervalMs } = await device.waiting();
      expect(intervalMs).toBe(1000);
      at(pollAt - 250);
      expect(await device.poll(requestId)).toMatchObject({ status: "pending" });
      expect(attempts).toEqual(step.prior);
      at(pollAt);
      expect(await device.poll(requestId)).toEqual({ status: "pending", pollAfterMs: step.delay });
      expect(attempts).toEqual([...step.prior, code]);
      expect((await device.waiting()).pollAt).toBeGreaterThanOrEqual(pollAt + step.delay);
    }
  });

  test.each([
    { name: "zero", hint: { retryAfterMs: 0 }, delay: 1000, interval: 1000 },
    { name: "a shorter hint", hint: { retryAfterMs: 500 }, delay: 1000, interval: 1000 },
    { name: "a longer hint", hint: { retryAfterMs: 3750 }, delay: 3750, interval: 1000 },
    { name: "no hint", hint: {}, delay: 6000, interval: 6000 },
    { name: "a negative hint", hint: { retryAfterMs: -1 }, delay: 6000, interval: 6000 },
    { name: "a fractional hint", hint: { retryAfterMs: 3750.5 }, delay: 6000, interval: 6000 },
    { name: "an unsafe hint", hint: { retryAfterMs: Number.MAX_SAFE_INTEGER + 1 }, delay: 6000, interval: 6000 },
    { name: "NaN", hint: { retryAfterMs: Number.NaN }, delay: 6000, interval: 6000 },
    { name: "infinity", hint: { retryAfterMs: Number.POSITIVE_INFINITY }, delay: 6000, interval: 6000 },
  ])("uses the correct delay and subsequent interval for $name", async ({ hint, delay, interval }) => {
    const device = deviceBackend({ ...usual, attempt: { status: "retry", extraMs: 5000, ...hint } });
    await device.start();
    const { requestId } = await device.row();
    at((await device.waiting()).pollAt);
    expect(await device.poll(requestId)).toEqual({ status: "pending", pollAfterMs: delay });
    const { pollAt, intervalMs } = await device.waiting();
    expect(intervalMs).toBe(interval);
    expect(pollAt).toBeGreaterThanOrEqual(now + delay);
    at(pollAt - 250);
    expect(await device.claim(requestId, "early")).toMatchObject({ status: "pending" });
    at(pollAt);
    expect(await device.claim(requestId, "due")).toMatchObject({ status: "claimed" });
    expect(await device.finish(requestId, "due")).toEqual({ status: "pending", pollAfterMs: interval });
  });

  test("a terminal refusal from approve keeps only the declared reason", async () => {
    const refusal = { status: "refused", reason: "Authorization declined" } satisfies DeviceSignInAttempt;
    const attempt = { ...refusal, retryAfterMs: 5000, headers: { "Retry-After": "private header" } };
    const device = deviceBackend({ ...usual, attempt });
    await device.start();
    const { requestId } = await device.row();
    at((await device.waiting()).pollAt);
    expect(await device.poll(requestId)).toEqual(refusal);
    expect((await device.row()).state).toEqual({ status: "finished", result: refusal });
  });

  test("a replaced claim cannot change the next poll or the base interval", async () => {
    const device = deviceBackend(usual);
    await device.start();
    const { requestId } = await device.row();
    at((await device.waiting()).pollAt);
    expect(await device.claim(requestId, "old")).toMatchObject({ status: "claimed" });
    const leaseEnd = Option.getOrThrow(Option.fromUndefinedOr((await device.waiting()).lockedUntil));
    at(leaseEnd - 250);
    expect(await device.claim(requestId, "early")).toMatchObject({ status: "pending" });
    at(leaseEnd);
    expect(await device.claim(requestId, "current")).toMatchObject({ status: "claimed" });
    const claimed = await device.row();
    expect(await device.finish(requestId, "old", { status: "retry", extraMs: 5000, retryAfterMs: 9000 })).toEqual(UNAVAILABLE);
    expect(await device.row()).toEqual(claimed);
    at(leaseEnd + 1000);
    const current = await device.finish(requestId, "current", { status: "retry", extraMs: 5000, retryAfterMs: 3500 });
    expect(current).toEqual({ status: "pending", pollAfterMs: 3500 });
    expect(await device.waiting()).toMatchObject({ intervalMs: 1000, pollAt: now + 3500 });
  });

  test.each([
    { name: "a one-time delay", extraMs: 5000, retryAfterMs: Number.MAX_SAFE_INTEGER, intervalMs: 1000 },
    { name: "an additive slowdown", extraMs: Number.MAX_SAFE_INTEGER, retryAfterMs: -1, intervalMs: Number.MAX_SAFE_INTEGER },
  ])("$name cannot overflow the clock or extend the grant", async ({ extraMs, retryAfterMs, intervalMs }) => {
    const device = deviceBackend({ ...usual, grant: { expiresAt: START + MINUTE } });
    await device.start();
    const { requestId, expiresAt } = await device.row();
    at((await device.waiting()).pollAt);
    expect(await device.claim(requestId, "first")).toMatchObject({ status: "claimed" });
    at(now + 1000);
    const retry: Retry = { status: "retry", extraMs, retryAfterMs };
    expect(await device.finish(requestId, "first", retry)).toEqual({ status: "pending", pollAfterMs: expiresAt - now });
    expect(await device.row()).toMatchObject({ expiresAt, state: { status: "waiting", intervalMs, pollAt: expiresAt } });
    at(expiresAt - 250);
    expect(await device.poll(requestId)).toMatchObject({ status: "pending" });
    at(expiresAt);
    expect(await device.poll(requestId)).toEqual({ status: "expired" });
    expect((await device.row()).state).toEqual({ status: "finished", result: { status: "expired" } });
    expect(await device.poll(requestId)).toEqual({ status: "expired" });
  });

  test("the initial poll cannot overflow the grant deadline", async () => {
    const device = deviceBackend({ ...usual, grant: { intervalMs: Number.MAX_SAFE_INTEGER } });
    await device.start();
    const { expiresAt, requestId } = await device.row();
    expect((await device.waiting()).pollAt).toBe(expiresAt);
    at(expiresAt - 250);
    expect(await device.poll(requestId)).toMatchObject({ status: "pending" });
    at(expiresAt);
    expect(await device.poll(requestId)).toEqual({ status: "expired" });
  });

  test("a one-time delay preserves an earlier additive slowdown", async () => {
    const device = deviceBackend(usual);
    await device.start();
    const { requestId } = await device.row();
    at((await device.waiting()).pollAt);
    expect(await device.claim(requestId, "slow")).toMatchObject({ status: "claimed" });
    expect(await device.finish(requestId, "slow", { status: "retry", extraMs: 5000 })).toEqual({ status: "pending", pollAfterMs: 6000 });
    at((await device.waiting()).pollAt);
    expect(await device.claim(requestId, "hint")).toMatchObject({ status: "claimed" });
    const result = await device.finish(requestId, "hint", { status: "retry", extraMs: 5000, retryAfterMs: 2500 });
    expect(result).toEqual({ status: "pending", pollAfterMs: 6000 });
    expect((await device.waiting()).intervalMs).toBe(6000);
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

  test.each([
    { name: "without a hint", result: { status: "retry", extraMs: 0 } satisfies Retry },
    { name: "with a hint", result: { status: "retry", extraMs: 5000, retryAfterMs: 9000 } satisfies Retry },
  ])("a retry $name that finishes at expiry is terminal", async ({ result }) => {
    const device = deviceBackend({ ...usual, grant: { expiresAt: START + MINUTE } });
    await device.start();
    const { requestId, expiresAt } = await device.row();
    at(expiresAt - 500);
    expect(await device.claim(requestId, "first")).toMatchObject({ status: "claimed" });
    at(expiresAt);
    expect(await device.finish(requestId, "first", result)).toEqual({ status: "expired" });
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
