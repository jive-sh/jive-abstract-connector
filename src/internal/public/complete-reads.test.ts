import { beforeEach, describe, expect, test } from "bun:test";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { callsOn, connectedIn, query, startBackendWithConvexLimits, withSampleSystem, type Backend } from "../../testing/backend";
import { connector as sampleConnector } from "../../testing/sample/connector";
import { REPOSITORIES, behaviour, calls, exchanges, lasting, sampleHost, sampleSecondToken, sampleSystem, sampleToken } from "../../testing/sample/system";
import { MOST_ROWS, defineConnector } from "./connector";

/**
 * The reads that decide who keeps or loses access read every row or refuse the call, on an in-memory Convex held to Convex's
 * own transaction limits. Before 0.31.1 they stopped at 256 rows and went on as if they had them all.
 */

withSampleSystem();
let t: Backend;
beforeEach(() => {
  t = startBackendWithConvexLimits({});
});

/** More than the 256 rows those reads took, so that the rows past the 256th are the cases they missed. */
const MANY = 300;
const organizationNumbered = (number: number) => `org-${String(number).padStart(3, "0")}`;
const organizationsUpTo = (count: number) => Arr.map(Arr.range(0, count - 1), organizationNumbered);
const servingAcme = (served: ReadonlyArray<string>) => served.map((organization) => ({ organization, reach: ["acme"] }));

/** More rows than any test here makes, so each of these reads a whole table. */
const ROWS = 10_000;
const connectionsNow = () => t.run((ctx) => ctx.db.query("connections").withIndex("by_creation_time").take(ROWS));
const usesNow = () => t.run((ctx) => ctx.db.query("connectionUses").withIndex("by_creation_time").take(ROWS));

describe("a shared sign-in serving more than 256 organizations", () => {
  const organizations = organizationsUpTo(MANY);
  /** Signs in once for every organization. */
  const shareWithEach = async () => connectedIn(await callsOn(t).share("lasting", servingAcme(organizations), "owner")).connection;
  const getOwn = (id: string, organization: string) => callsOn(t).get(id, `acme/${organization}`, organization);

  test("taken off all but two of them, revokes access from the rest, past the 256th too", async () => {
    const id = await shareWithEach();
    const first = organizationNumbered(0);
    const last = organizationNumbered(MANY - 1);
    const takenOff = organizationNumbered(280);
    expect(await getOwn(id, takenOff)).toMatchObject({ status: "found" });

    expect(connectedIn(await callsOn(t).share("lasting", servingAcme([first, last]), "owner")).connection).toBe(id);
    expect((await usesNow()).map(({ organization }) => organization)).toEqual([first, last]);
    expect(await getOwn(id, takenOff)).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    const recorded = (organization: string) => ({ connection: id, organization, resourceType: "repository", id: `acme/${organization}` });
    const cleanup = (organization: string) => t.action((ctx) => sampleConnector.maintainStoredResource(ctx, recorded(organization), () => Effect.void));
    expect(await cleanup(takenOff)).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(await cleanup(last)).toEqual({ status: "maintained" });

    // Served again, it can use the connection once reattached.
    expect(connectedIn(await callsOn(t).share("lasting", servingAcme([first, last, takenOff]), "owner")).connection).toBe(id);
    expect(await getOwn(id, takenOff)).toMatchObject({ status: "found" });
    expect(await getOwn(id, last)).toMatchObject({ status: "found" });
  });

  test("keeps the organizations still on it and gives them the reach they are given now", async () => {
    const id = await shareWithEach();
    const first = organizationNumbered(0);
    const middle = organizationNumbered(150);
    const last = organizationNumbered(MANY - 1);
    const isKept = (organization: string) => [first, middle, last].includes(organization);
    const usesBefore = (await usesNow()).filter((use) => isKept(use.organization));

    await callsOn(t).share("lasting", [...servingAcme([first, middle]), { organization: last, reach: ["acme", "more"] }], "owner");

    expect(await usesNow()).toEqual(usesBefore.map((use) => (use.organization === last ? { ...use, reach: ["acme", "more"] } : use)));
    calls.length = 0;
    expect(await callsOn(t).get(id, "more/site", last)).toMatchObject({ status: "found" });
    expect(await callsOn(t).get(id, "more/site", middle)).toMatchObject({ status: "refused", reason: 'the connection doesn\'t reach "more"' });
    expect(await getOwn(id, middle)).toMatchObject({ status: "found" });
  });

  test("lets an organization past the 256th use the connection", async () => {
    const id = await shareWithEach();
    expect(await callsOn(t).get(id, "acme/site", organizationNumbered(MANY - 1))).toMatchObject({ status: "found" });
  });

  test("is exported with every organization it serves", async () => {
    const id = await shareWithEach();
    expect(await t.query(query("connection:exportSealed"), { connection: id, organization: organizationNumbered(0) })).toMatchObject({
      uses: servingAcme(organizations),
    });
  });
});

describe("a shared sign-in", () => {
  test(`for more than ${MOST_ROWS} organizations is refused before anything is exchanged`, async () => {
    expect(await callsOn(t).share("lasting", servingAcme(organizationsUpTo(MOST_ROWS + 1)), "owner")).toEqual({
      status: "refused",
      reason: `a sign-in serves at most ${MOST_ROWS} organizations`,
    });
    expect(exchanges).toEqual([]);
  });

  test("that would take off more organizations than one Convex transaction can is refused, and changes nothing", async () => {
    // Each organization taken off reads an index range of completedSetupSteps and deletes its use, exceeding Convex's per-transaction limit at scale.
    const crowd = organizationsUpTo(4200);
    const first = organizationNumbered(0);
    const last = organizationNumbered(4199);
    const signedIn = (token: string) => Effect.succeed({ covers: [REPOSITORIES], account: { id: "42", name: "Same account" }, credential: lasting(token) });
    behaviour.exchange = () => signedIn(sampleToken);
    const id = connectedIn(await callsOn(t).share("first", servingAcme(crowd), "owner")).connection;
    const stored = async () => ({ connections: await connectionsNow(), uses: await usesNow() });
    const before = await stored();

    behaviour.exchange = () => signedIn(sampleSecondToken);
    calls.length = 0;
    expect(await callsOn(t).share("second", servingAcme([first]), "owner")).toEqual({ status: "refused", reason: "the connection couldn't be stored" });
    expect(await stored()).toEqual(before);
    expect(calls).toEqual([{ name: "end", token: sampleSecondToken, input: {} }]);
    expect(await callsOn(t).get(id, "acme/site", last)).toMatchObject({ status: "found" });
  });
});

describe("an organization with more than 256 accounts", () => {
  test("is shown every one, and may sign in to the last again while it admits no other", async () => {
    let gated = false;
    const connector = defineConnector({ providers: [sampleHost], system: sampleSystem, requireAccountActivation: () => gated });
    t = startBackendWithConvexLimits({ "/convex/connection.ts": async () => connector.connection });
    const codes = Arr.map(Arr.range(0, MANY - 1), (number) => `account-${number}`);
    const ids: Array<string> = [];
    for (const code of codes) ids.push(await callsOn(t).connect(code));
    const Listed = Schema.Array(Schema.Struct({ connection: Schema.String }));
    const listed = Schema.decodeUnknownSync(Listed)(await t.query(query("connection:forOrganization"), { organization: "org" }));
    expect(listed.map(({ connection }) => connection)).toEqual(ids);

    gated = true;
    expect(await callsOn(t).connect(`account-${MANY - 1}`)).toBe(Option.getOrThrow(Arr.last(ids)));
    expect(await callsOn(t).signIn("another-account", {})).toEqual({
      status: "refused",
      reason: "additional accounts are unavailable until activated for this organization",
    });
  });
});
