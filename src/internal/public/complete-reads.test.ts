import { beforeEach, describe, expect, test } from "bun:test";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { READER, callsOn, connectedIn, may, query, startBackendWithConvexLimits, withSampleSystem, type Backend } from "../../testing/backend";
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
const readerIn = (organization: string) => ({ ...READER, organization });

/** More rows than any test here makes, so each of these reads a whole table. */
const ROWS = 10_000;
const connectionsNow = () => t.run((ctx) => ctx.db.query("connections").withIndex("by_creation_time").take(ROWS));
const usesNow = () => t.run((ctx) => ctx.db.query("connectionUses").withIndex("by_creation_time").take(ROWS));
const grantsNow = () => t.run((ctx) => ctx.db.query("grants").withIndex("by_creation_time").take(ROWS));
const granteesNow = async () => Arr.getSomes((await grantsNow()).map((grant) => Option.fromUndefinedOr(grant.organization)));

describe("a shared sign-in serving more than 256 organizations", () => {
  const organizations = organizationsUpTo(MANY);
  /** Signs in once for every organization, and gives each one's reader a grant on a repository of its own. */
  const shareWithEach = async () => {
    const id = connectedIn(await callsOn(t).share("lasting", servingAcme(organizations), "owner")).connection;
    for (const organization of organizations) await callsOn(t).allow(id, [may("read", `acme/${organization}`)], organization);
    return id;
  };
  const getOwn = (id: string, organization: string) => callsOn(t).get(id, `acme/${organization}`, readerIn(organization));

  test("taken off all but two of them, takes every grant from the rest, past the 256th too", async () => {
    const id = await shareWithEach();
    const first = organizationNumbered(0);
    const last = organizationNumbered(MANY - 1);
    const takenOff = organizationNumbered(280);
    expect(await getOwn(id, takenOff)).toMatchObject({ status: "found" });

    expect(connectedIn(await callsOn(t).share("lasting", servingAcme([first, last]), "owner")).connection).toBe(id);
    expect((await usesNow()).map(({ organization }) => organization)).toEqual([first, last]);
    expect(await granteesNow()).toEqual([first, last]);
    expect(await getOwn(id, takenOff)).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    const recorded = (organization: string) => ({ connection: id, organization, resourceType: "repository", id: `acme/${organization}` });
    const cleanup = (organization: string) => t.action((ctx) => sampleConnector.maintainStoredResource(ctx, recorded(organization), () => Effect.void));
    expect(await cleanup(takenOff)).toEqual({ status: "refused", reason: "the connection doesn't exist" });
    expect(await cleanup(last)).toEqual({ status: "maintained" });

    // Served again, it starts with no grant: none was left behind to come back.
    expect(connectedIn(await callsOn(t).share("lasting", servingAcme([first, last, takenOff]), "owner")).connection).toBe(id);
    expect(await getOwn(id, takenOff)).toMatchObject({ status: "refused", reason: expect.stringContaining("has no grant") });
    expect(await getOwn(id, last)).toMatchObject({ status: "found" });
  });

  test("keeps exactly the grants of the organizations still on it, and gives them the reach they are given now", async () => {
    const id = await shareWithEach();
    const first = organizationNumbered(0);
    const middle = organizationNumbered(150);
    const last = organizationNumbered(MANY - 1);
    // A pinned grant and a second one, so that "exactly" covers all a grant holds.
    await callsOn(t).allow(id, [{ ...may("read", `acme/${last}`), immutableId: "lasting-id" }, may("read", "acme/elsewhere")], last);
    const isKept = (organization: string) => [first, middle, last].includes(organization);
    const grantsBefore = (await grantsNow()).filter((grant) => Option.exists(Option.fromUndefinedOr(grant.organization), isKept));
    const usesBefore = (await usesNow()).filter((use) => isKept(use.organization));

    await callsOn(t).share("lasting", [...servingAcme([first, middle]), { organization: last, reach: ["acme", "more"] }], "owner");

    expect(await grantsNow()).toEqual(grantsBefore);
    expect(await usesNow()).toEqual(usesBefore.map((use) => (use.organization === last ? { ...use, reach: ["acme", "more"] } : use)));
    calls.length = 0;
    expect(await getOwn(id, last)).toMatchObject({ status: "found" });
    expect(await getOwn(id, middle)).toMatchObject({ status: "found" });
    expect(calls).toMatchObject([{ input: { immutableIds: Option.some(["lasting-id"]) } }, { input: { immutableIds: Option.none() } }]);
  });

  test("lets an organization past the 256th use its grant, though its holder has the same grant in every other one", async () => {
    const id = connectedIn(await callsOn(t).share("lasting", servingAcme(organizations), "owner")).connection;
    for (const organization of organizations) await callsOn(t).allow(id, [may("read", "acme/site")], organization);
    expect(await callsOn(t).get(id, "acme/site", readerIn(organizationNumbered(MANY - 1)))).toMatchObject({ status: "found" });
  });

  test("is exported with every organization it serves", async () => {
    const id = connectedIn(await callsOn(t).share("lasting", servingAcme(organizations), "owner")).connection;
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
    // Each organization taken off reads at least two index ranges, of the 4,096 one transaction may read.
    const crowd = organizationsUpTo(2100);
    const first = organizationNumbered(0);
    const last = organizationNumbered(2099);
    const signedIn = (token: string) => Effect.succeed({ covers: [REPOSITORIES], account: { id: "42", name: "Same account" }, credential: lasting(token) });
    behaviour.exchange = () => signedIn(sampleToken);
    const id = connectedIn(await callsOn(t).share("first", servingAcme(crowd), "owner")).connection;
    await callsOn(t).allow(id, [may("read", "acme/site")], last);
    const stored = async () => ({ connections: await connectionsNow(), uses: await usesNow(), grants: await grantsNow() });
    const before = await stored();

    behaviour.exchange = () => signedIn(sampleSecondToken);
    calls.length = 0;
    expect(await callsOn(t).share("second", servingAcme([first]), "owner")).toEqual({ status: "refused", reason: "the connection couldn't be stored" });
    expect(await stored()).toEqual(before);
    expect(calls).toEqual([{ name: "end", token: sampleSecondToken, input: {} }]);
    expect(await callsOn(t).get(id, "acme/site", readerIn(last))).toMatchObject({ status: "found" });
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
