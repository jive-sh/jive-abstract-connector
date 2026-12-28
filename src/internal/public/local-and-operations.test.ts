import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable, type DataModelFromSchemaDefinition } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Effect, Option, Predicate, Result, Schema } from "effect";
import {
  connectionTables,
  defineConnector,
  defineResourceProvider,
  defineResourceType,
  OPERATION_DEFAULTS,
  segmentedId,
  validateResourceProvider,
  type ConnectorSystem,
  type LocalConnectorSystem,
  type ProviderDefinition,
  type ResourceProviderManifest,
  ResourceProviderManifestSchema,
  SerializedResourceTypeSchema,
} from "../../index";
import { action, CONNECTION_KEY, JOB, mutation, query, READER } from "../../testing/backend";
import { failure, sampleHost, sampleSystem, untyped } from "../../testing/sample/system";

/**
 * Tests for Convex-native `execution: "mutation"` and `execution: "query"` (`watchable: true`) resource operations
 * and org-local (`auth: "none"`) connectors, proving every authorization, reach, grant, idArgument, and answer
 * validation invariant holds across actions, mutations, and queries alike.
 */

const poolId = segmentedId({
  parts: [{ name: "pool", allowed: /^[A-Za-z0-9-]+$/ }],
  ignoresCase: true,
  reach: "pool",
});

const itemId = segmentedId({
  parts: [
    { name: "pool", allowed: /^[A-Za-z0-9-]+$/ },
    { name: "name", allowed: /^[A-Za-z0-9-]+$/ },
  ],
  ignoresCase: true,
  reach: "pool",
});

const workpoolProvider = defineResourceProvider({
  kind: "workpool",
  resourceTypes: {
    pool: defineResourceType({
      module: "pools",
      label: "Pools",
      description: "Worker pools",
      spec: v.object({ pool: v.string() }),
      resource: v.object({ id: v.string(), pool: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: poolId,
      createdIn: { id: poolId, readId: poolId.fromParts, write: (_spec, { parts }) => ({ pool: parts.pool }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "admin"],
      requires: { create: "admin", get: "read", list: "read", update: "admin", remove: "admin" },
      operations: {},
    }),
    task: defineResourceType({
      module: "tasks",
      label: "Tasks",
      description: "Workpool tasks",
      spec: v.object({ pool: v.string(), name: v.string() }),
      resource: v.object({ id: v.string(), status: v.string() }),
      changes: v.object({ status: v.optional(v.string()) }),
      parent: v.object({ pool: v.string() }),
      id: itemId,
      createdIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (spec, { parts }) => ({ ...spec, pool: parts.pool }),
      },
      listedIn: {
        id: poolId,
        readId: ({ pool }) => poolId.fromParts({ pool }),
        write: (_parent, { parts }) => ({ pool: parts.pool }),
      },
      idAfterChanges: () => "unchanged",
      permissions: ["read", "execute", "admin"],
      requires: { create: "admin", get: "read", list: "read", update: "admin", remove: "admin" },
      operations: {
        enqueue: {
          authorizeOn: "createdIn",
          execution: "mutation",
          args: { spec: v.object({ name: v.string() }), targetPool: v.optional(v.string()) },
          returns: v.object({ taskId: v.string(), state: v.string() }),
          requires: "admin",
          idArguments: [{ argument: "targetPool", resourceType: "pool", permission: "read" }],
        },
        claim: {
          ...OPERATION_DEFAULTS,
          execution: "mutation",
          args: { worker: v.string(), linkedPool: v.optional(v.string()) },
          returns: v.object({ claimed: v.boolean(), worker: v.string() }),
          requires: "execute",
          idArguments: [{ argument: "linkedPool", resourceType: "pool", permission: "read" }],
        },
        watch: {
          ...OPERATION_DEFAULTS,
          execution: "query",
          watchable: true,
          args: { limit: v.number() },
          returns: v.array(v.object({ taskId: v.string(), state: v.string(), worker: v.string() })),
          requires: "execute",
        },
        watchPool: {
          authorizeOn: "createdIn",
          execution: "query",
          watchable: true,
          args: { limit: v.number() },
          returns: v.array(v.object({ taskId: v.string(), state: v.string() })),
          requires: "read",
          idArguments: [],
        },
        pingAction: {
          ...OPERATION_DEFAULTS,
          execution: "action",
          args: { note: v.string() },
          returns: v.object({ ok: v.boolean(), hasToken: v.boolean(), note: v.string() }),
          requires: "read",
        },
      },
    }),
  },
});

const localSchema = defineSchema({
  ...connectionTables,
  workpoolTasks: defineTable({
    pool: v.string(),
    taskId: v.string(),
    state: v.string(),
    worker: v.string(),
  })
    .index("by_pool_task", ["pool", "taskId"])
    .index("by_pool_state", ["pool", "state"]),
});
type LocalDataModel = DataModelFromSchemaDefinition<typeof localSchema>;

const POOL_REF = { provider: "workpool", resourceType: "pool" } as const;
const TASK_REF = { provider: "workpool", resourceType: "task" } as const;

const makeLocalHarness = () => {
  const reached: Array<{ readonly op: string; readonly id: string; readonly caller: string }> = [];
  let mutationReplyMode: "normal" | "badShape" | "bytes" | "throw" | "fail" = "normal";
  let queryReplyMode: "normal" | "badShape" | "bytes" | "throw" | "fail" = "normal";

  const system: LocalConnectorSystem<readonly [typeof workpoolProvider], LocalDataModel> = {
    auth: "none",
    system: "workpool-convex",
    resources: {
      pool: {
        create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: spec.pool, pool: spec.pool } }),
        get: ({ id }) => Effect.succeed({ status: "found", resource: { id, pool: id } }),
        list: () => Effect.succeed([]),
        update: ({ id }) => Effect.succeed({ status: "ready", resource: { id, pool: id } }),
        remove: () => Effect.succeed({ status: "removed" }),
      },
      task: {
        create: ({ spec, caller }) => {
          reached.push({ op: "create", id: `${spec.pool}/${spec.name}`, caller: caller.holder });
          return Effect.succeed({ status: "ready", resource: { id: `${spec.pool}/${spec.name}`, status: "queued" } });
        },
        get: ({ id, caller }) => {
          reached.push({ op: "get", id, caller: caller.holder });
          return Effect.succeed({ status: "found", resource: { id, status: "queued" } });
        },
        list: ({ parent, caller }) => {
          reached.push({ op: "list", id: parent.pool, caller: caller.holder });
          return Effect.succeed([{ id: `${parent.pool}/t1`, status: "queued" }]);
        },
        update: ({ id, caller }) => {
          reached.push({ op: "update", id, caller: caller.holder });
          return Effect.succeed({ status: "ready", resource: { id, status: "updated" } });
        },
        remove: ({ id, caller }) => {
          reached.push({ op: "remove", id, caller: caller.holder });
          return Effect.succeed({ status: "removed" });
        },
        enqueue: ({ ctx, id, spec, caller }) =>
          Effect.tryPromise({
            try: async () => {
              reached.push({ op: "enqueue", id, caller: caller.holder });
              const taskId = `${id}/${spec.name}`;
              await ctx.db.insert("workpoolTasks", { pool: id, taskId, state: "queued", worker: "" });
              return { taskId, state: "queued" };
            },
            catch: (error) => failure(String(error)),
          }),
        claim: ({ ctx, id, worker, caller }) => {
          if (mutationReplyMode === "throw") throw new Error("raw-internal-error-must-not-leak");
          if (mutationReplyMode === "fail") return Effect.fail(failure("claim rejected by system"));
          if (mutationReplyMode === "badShape") return Effect.succeed(untyped({ wrong: true }));
          if (mutationReplyMode === "bytes") return Effect.succeed(untyped({ claimed: true, worker: new Uint8Array([1, 2]) }));
          return Effect.tryPromise({
            try: async () => {
              reached.push({ op: "claim", id, caller: caller.holder });
              const pool = id.slice(0, id.indexOf("/"));
              const maybeExisting = Option.fromNullOr(
                await ctx.db
                  .query("workpoolTasks")
                  .withIndex("by_pool_task", (q) => q.eq("pool", pool).eq("taskId", id))
                  .unique(),
              );
              if (Option.isNone(maybeExisting)) {
                await ctx.db.insert("workpoolTasks", { pool, taskId: id, state: "claimed", worker });
              } else {
                await ctx.db.patch(maybeExisting.value._id, { state: "claimed", worker });
              }
              return { claimed: true, worker };
            },
            catch: (error) => failure(String(error)),
          });
        },
        watch: ({ ctx, id, limit, caller }) => {
          if (queryReplyMode === "throw") throw new Error("raw-query-error-must-not-leak");
          if (queryReplyMode === "fail") return Effect.fail(failure("watch rejected by system"));
          if (queryReplyMode === "badShape") return Effect.succeed(untyped("not-an-array"));
          if (queryReplyMode === "bytes") return Effect.succeed(untyped([{ taskId: id, state: "claimed", worker: new Uint8Array([9]) }]));
          return Effect.tryPromise({
            try: async () => {
              reached.push({ op: "watch", id, caller: caller.holder });
              const pool = id.slice(0, id.indexOf("/"));
              const rows = await ctx.db
                .query("workpoolTasks")
                .withIndex("by_pool_task", (q) => q.eq("pool", pool).eq("taskId", id))
                .take(limit);
              return rows.map(({ taskId, state, worker }) => ({ taskId, state, worker }));
            },
            catch: (error) => failure(String(error)),
          });
        },
        watchPool: ({ ctx, id, limit, caller }) =>
          Effect.tryPromise({
            try: async () => {
              reached.push({ op: "watchPool", id, caller: caller.holder });
              const rows = await ctx.db
                .query("workpoolTasks")
                .withIndex("by_pool_state", (q) => q.eq("pool", id).eq("state", "queued"))
                .take(limit);
              return rows.map(({ taskId, state }) => ({ taskId, state }));
            },
            catch: (error) => failure(String(error)),
          }),
        pingAction: (call) => {
          reached.push({ op: "pingAction", id: call.id, caller: call.caller.holder });
          return Effect.succeed({ ok: true, hasToken: Predicate.hasProperty(call, "token"), note: call.note });
        },
      },
    },
  };

  const connector = defineConnector({
    providers: [workpoolProvider],
    system,
    requireAccountActivation: () => false,
  });

  const tasksModule = connector.resourceType("task");
  const poolsModule = connector.resourceType("pool");

  const t = convexTest(localSchema, {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/connection.ts": async () => connector.connection,
    "/convex/pools.ts": async () => poolsModule,
    "/convex/tasks.ts": async () => tasksModule,
  });

  return {
    t,
    connector,
    tasksModule,
    reached,
    setMutationReplyMode: (mode: typeof mutationReplyMode) => {
      mutationReplyMode = mode;
    },
    setQueryReplyMode: (mode: typeof queryReplyMode) => {
      queryReplyMode = mode;
    },
  };
};

describe("org-local connector (auth: none) with mutation and query operations", () => {
  test("compiles mutation, query, and action operations to their exact Convex function kinds", () => {
    const { tasksModule } = makeLocalHarness();
    expect("isMutation" in tasksModule.enqueue).toBe(true);
    expect("isMutation" in tasksModule.claim).toBe(true);
    expect("isQuery" in tasksModule.watch).toBe(true);
    expect("isQuery" in tasksModule.watchPool).toBe(true);
    expect("isAction" in tasksModule.pingAction).toBe(true);
    expect("isAction" in tasksModule.create).toBe(true);
    expect("isAction" in tasksModule.get).toBe(true);
  });

  test("connection.schema emits execution and watchable matching validateResourceProvider", async () => {
    const { t } = makeLocalHarness();
    const result = Schema.decodeUnknownSync(
      Schema.Array(Schema.Struct({ provider: Schema.String, resourceTypes: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) })),
    )(await t.query(query("connection:schema"), {}));

    const manifest: ResourceProviderManifest = Result.getOrThrow(
      validateResourceProvider({
        provider: workpoolProvider,
        exportName: "workpoolProvider",
        packageName: "jive-resource-provider-workpool",
        maybeConfiguredKind: Option.none(),
      }),
    );
    const encoded = Schema.encodeSync(ResourceProviderManifestSchema)(manifest);
    expect(result).toEqual([{ provider: "workpool", resourceTypes: encoded.resourceTypes }]);

    for (const providerEntry of result) {
      for (const rt of providerEntry.resourceTypes) {
        expect(() => Schema.decodeUnknownSync(SerializedResourceTypeSchema)(rt)).not.toThrow();
      }
    }
  });

  test("operates end-to-end without CONNECTION_KEY across connect, allow, mutation, query, action, and disconnect", async () => {
    const maybePreviousKey = Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
    delete process.env["CONNECTION_KEY"];
    try {
      const { t, reached } = makeLocalHarness();

      // request works without external credentials and rejects invalid requests.
      expect(await t.query(query("connection:request"), { requested: [POOL_REF, TASK_REF] })).toEqual({
        status: "ready",
        request: { scopes: [], parameters: {} },
        warning: "workpool-convex runs inside this organization's Convex deployment and requires no external credentials.",
      });
      expect(await t.query(query("connection:request"), { requested: [] })).toMatchObject({ status: "refused" });

      // connect succeeds without CONNECTION_KEY.
      const connected = Schema.decodeUnknownSync(
        Schema.Struct({
          status: Schema.Literal("connected"),
          connection: Schema.String,
          account: Schema.Struct({ id: Schema.String, name: Schema.String }),
        }),
      )(
        await t.action(action("connection:connect"), {
          organization: "org",
          reach: ["default"],
          blob: "",
          requested: [POOL_REF, TASK_REF],
        }),
      );
      expect(connected.account).toEqual({ id: "org", name: "org" });
      expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toEqual({
        status: "connected",
        connection: connected.connection,
      });

      // importSealed is refused on org-local connectors.
      expect(
        await t.action(action("connection:importSealed"), {
          organization: "org",
          fromSystem: "other",
          sealed: "x.y",
          keyVersion: 1,
          expiresAt: JSON.parse("null"),
          refreshable: false,
          account: { id: "org", name: "org" },
          reach: ["default"],
          resources: [TASK_REF],
        }),
      ).toEqual({ status: "refused", reason: "workpool-convex is an org-local connector and cannot import sealed external credentials" });

      // Grant permissions and exercise mutation -> query -> action end-to-end.
      await t.mutation(mutation("connection:allow"), {
        connection: connected.connection,
        organization: "org",
        holder: READER.holder,
        grants: [
          { resourceType: "pool", instance: "default", permission: "read" },
          { resourceType: "task", instance: "default", permission: "admin" },
          { resourceType: "task", instance: "default", permission: "read" },
          { resourceType: "task", instance: "default/t1", permission: "execute" },
          { resourceType: "task", instance: "default/t1", permission: "read" },
        ],
      });

      // Mutation (authorizeOn: "createdIn") inserts into component table atomically.
      expect(
        await t.mutation(mutation("tasks:enqueue"), {
          connection: connected.connection,
          caller: READER,
          id: "Default",
          spec: { name: "t1" },
          targetPool: "Default",
        }),
      ).toEqual({ taskId: "default/t1", state: "queued" });

      // Watchable query (authorizeOn: "createdIn") reads queued tasks directly from ctx.db.
      expect(
        await t.query(query("tasks:watchPool"), {
          connection: connected.connection,
          caller: READER,
          id: "default",
          limit: 10,
        }),
      ).toEqual([{ taskId: "default/t1", state: "queued" }]);

      // Mutation on resource updates component table row atomically.
      expect(
        await t.mutation(mutation("tasks:claim"), {
          connection: connected.connection,
          caller: READER,
          id: "Default/T1",
          worker: "worker-1",
          linkedPool: "default",
        }),
      ).toEqual({ claimed: true, worker: "worker-1" });

      // Watchable query on resource observes updated state.
      expect(
        await t.query(query("tasks:watch"), {
          connection: connected.connection,
          caller: READER,
          id: "default/t1",
          limit: 10,
        }),
      ).toEqual([{ taskId: "default/t1", state: "claimed", worker: "worker-1" }]);

      // Action on org-local connector runs without token property.
      expect(
        await t.action(action("tasks:pingAction"), {
          connection: connected.connection,
          caller: READER,
          id: "default/t1",
          note: "hello",
        }),
      ).toEqual({ ok: true, hasToken: false, note: "hello" });

      // connection.issue enforces authorization then reports unavailable for org-local connectors.
      expect(
        await t.action(action("connection:issue"), {
          connection: connected.connection,
          caller: READER,
          grant: { resourceType: "task", instance: "default/t1", permission: "read" },
          job: JOB,
        }),
      ).toEqual({ status: "unavailable", reason: "workpool-convex is an org-local connector and issues no external job credentials" });

      // disconnect removes the local connection and its grants without CONNECTION_KEY.
      expect(await t.action(action("connection:disconnect"), { connection: connected.connection, organization: "other-org" })).toEqual({ status: "missing" });
      expect(await t.action(action("connection:disconnect"), { connection: connected.connection, organization: "org" })).toEqual({ status: "disconnected" });
      expect(await t.query(query("connection:ofOrganization"), { organization: "org" })).toEqual({ status: "missing" });

      // Subsequent mutation and query calls are immediately refused after disconnect.
      const beforeDisconnectRefusals = reached.length;
      expect(
        await t.mutation(mutation("tasks:claim"), {
          connection: connected.connection,
          caller: READER,
          id: "default/t1",
          worker: "worker-2",
        }),
      ).toEqual({ status: "refused", reason: "the connection doesn't exist" });
      expect(
        await t.query(query("tasks:watch"), {
          connection: connected.connection,
          caller: READER,
          id: "default/t1",
          limit: 10,
        }),
      ).toEqual({ status: "refused", reason: "the connection doesn't exist" });
      expect(reached.length).toBe(beforeDisconnectRefusals);
    } finally {
      if (Option.isSome(maybePreviousKey)) process.env["CONNECTION_KEY"] = maybePreviousKey.value;
      else delete process.env["CONNECTION_KEY"];
    }
  });

  test("security invariant: refuses unauthorized callers identically across action, mutation, and query operations", async () => {
    const { t, reached } = makeLocalHarness();
    const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await t.action(action("connection:connect"), {
        organization: "org",
        reach: ["default"],
        blob: "",
        requested: [TASK_REF], // intentionally omits POOL_REF
      }),
    );
    const conn = connected.connection;

    // 1. No grants at all -> refused on mutation, query, action, and issue.
    expect(await t.mutation(mutation("tasks:claim"), { connection: conn, caller: READER, id: "default/t1", worker: "w1" })).toEqual({
      status: "refused",
      reason: `${READER.holder} has no grant of "execute" on the task "default/t1"`,
    });
    expect(await t.query(query("tasks:watch"), { connection: conn, caller: READER, id: "default/t1", limit: 5 })).toEqual({
      status: "refused",
      reason: `${READER.holder} has no grant of "execute" on the task "default/t1"`,
    });
    expect(await t.action(action("tasks:pingAction"), { connection: conn, caller: READER, id: "default/t1", note: "x" })).toEqual({
      status: "refused",
      reason: `${READER.holder} has no grant of "read" on the task "default/t1"`,
    });
    expect(
      await t.action(action("connection:issue"), {
        connection: conn,
        caller: READER,
        grant: { resourceType: "task", instance: "default/t1", permission: "read" },
        job: JOB,
      }),
    ).toMatchObject({ status: "refused" });
    expect(reached).toEqual([]);

    // 2. Wildcard grants allow resource-level mutation/query/action, but CANNOT authorize `authorizeOn: "createdIn"` operations!
    await t.mutation(mutation("connection:allow"), {
      connection: conn,
      organization: "org",
      holder: READER.holder,
      grants: [
        { resourceType: "task", instance: "*", permission: "execute" },
        { resourceType: "task", instance: "*", permission: "read" },
        { resourceType: "task", instance: "*", permission: "admin" },
        { resourceType: "pool", instance: "default", permission: "read" },
      ],
    });
    expect(await t.mutation(mutation("tasks:enqueue"), { connection: conn, caller: READER, id: "default", spec: { name: "t1" } })).toMatchObject({
      status: "refused",
    });
    expect(await t.query(query("tasks:watchPool"), { connection: conn, caller: READER, id: "default", limit: 5 })).toMatchObject({
      status: "refused",
    });

    // 3. Another organization is refused with "the connection doesn't exist" across mutation, query, and action.
    const otherOrg = { holder: READER.holder, organization: "other-org" };
    expect(await t.mutation(mutation("tasks:claim"), { connection: conn, caller: otherOrg, id: "default/t1", worker: "w1" })).toEqual({
      status: "refused",
      reason: "the connection doesn't exist",
    });
    expect(await t.query(query("tasks:watch"), { connection: conn, caller: otherOrg, id: "default/t1", limit: 5 })).toEqual({
      status: "refused",
      reason: "the connection doesn't exist",
    });
    expect(await t.action(action("tasks:pingAction"), { connection: conn, caller: otherOrg, id: "default/t1", note: "x" })).toEqual({
      status: "refused",
      reason: "the connection doesn't exist",
    });

    // 4. Out-of-reach resource is refused across mutation, query, and action.
    expect(await t.mutation(mutation("tasks:claim"), { connection: conn, caller: READER, id: "other/t1", worker: "w1" })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "other"',
    });
    expect(await t.query(query("tasks:watch"), { connection: conn, caller: READER, id: "other/t1", limit: 5 })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "other"',
    });
    expect(await t.action(action("tasks:pingAction"), { connection: conn, caller: READER, id: "other/t1", note: "x" })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "other"',
    });

    // 5. Secondary idArgument pointing to a disabled resource type (`pool` wasn't requested) is refused on mutation!
    expect(await t.mutation(mutation("tasks:claim"), { connection: conn, caller: READER, id: "default/t1", worker: "w1", linkedPool: "default" })).toEqual({
      status: "refused",
      reason: "Pools isn't enabled on this connection",
    });

    // 6. Unsafe/invalid IDs are refused on mutation and query before reaching handler.
    expect(await t.mutation(mutation("tasks:claim"), { connection: conn, caller: READER, id: "default/../bad", worker: "w1" })).toEqual({
      status: "refused",
      reason: "that is no task id",
    });
    expect(await t.query(query("tasks:watch"), { connection: conn, caller: READER, id: "default/*", limit: 5 })).toEqual({
      status: "refused",
      reason: "that is no task id",
    });
    expect(reached).toEqual([]);

    // 7. Pinned secondary idArgument is refused on mutation just like on actions.
    const connectedBoth = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await t.action(action("connection:connect"), {
        organization: "org",
        reach: ["default"],
        blob: "",
        requested: [POOL_REF, TASK_REF],
      }),
    );
    await t.mutation(mutation("connection:allow"), {
      connection: connectedBoth.connection,
      organization: "org",
      holder: READER.holder,
      grants: [
        { resourceType: "task", instance: "default/t1", permission: "execute" },
        { resourceType: "pool", instance: "default", permission: "read", immutableId: "pool-pin-1" },
      ],
    });
    expect(
      await t.mutation(mutation("tasks:claim"), {
        connection: connectedBoth.connection,
        caller: READER,
        id: "default/t1",
        worker: "w1",
        linkedPool: "default",
      }),
    ).toEqual({
      status: "refused",
      reason: `${READER.holder}'s grant on "default" pins one resource, which this call can't compare`,
    });
    expect(reached).toEqual([]);

    // 8. Revoking grants immediately refuses previously authorized mutation and query calls.
    await t.mutation(mutation("connection:allow"), {
      connection: connectedBoth.connection,
      organization: "org",
      holder: READER.holder,
      grants: [{ resourceType: "task", instance: "default/t1", permission: "execute" }],
    });
    expect(await t.mutation(mutation("tasks:claim"), { connection: connectedBoth.connection, caller: READER, id: "default/t1", worker: "w1" })).toEqual({
      claimed: true,
      worker: "w1",
    });
    expect(await t.query(query("tasks:watch"), { connection: connectedBoth.connection, caller: READER, id: "default/t1", limit: 5 })).toHaveLength(1);

    await t.mutation(mutation("connection:allow"), {
      connection: connectedBoth.connection,
      organization: "org",
      holder: READER.holder,
      grants: [],
    });
    expect(await t.mutation(mutation("tasks:claim"), { connection: connectedBoth.connection, caller: READER, id: "default/t1", worker: "w2" })).toMatchObject({
      status: "refused",
    });
    expect(await t.query(query("tasks:watch"), { connection: connectedBoth.connection, caller: READER, id: "default/t1", limit: 5 })).toMatchObject({
      status: "refused",
    });
  });

  test("validates return shapes, rejects bytes, and sanitizes failures on mutation and query operations", async () => {
    const { t, setMutationReplyMode, setQueryReplyMode } = makeLocalHarness();
    const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
      await t.action(action("connection:connect"), { organization: "org", reach: ["default"], blob: "", requested: [TASK_REF] }),
    );
    await t.mutation(mutation("connection:allow"), {
      connection: connected.connection,
      organization: "org",
      holder: READER.holder,
      grants: [{ resourceType: "task", instance: "default/t1", permission: "execute" }],
    });

    setMutationReplyMode("badShape");
    expect(await t.mutation(mutation("tasks:claim"), { connection: connected.connection, caller: READER, id: "default/t1", worker: "w1" })).toEqual({
      status: "refused",
      reason: "claim on the task gave an answer that can't be returned",
    });

    setMutationReplyMode("bytes");
    expect(await t.mutation(mutation("tasks:claim"), { connection: connected.connection, caller: READER, id: "default/t1", worker: "w1" })).toEqual({
      status: "refused",
      reason: "claim on the task gave an answer that can't be returned",
    });

    setMutationReplyMode("throw");
    const thrownMutation = await t.mutation(mutation("tasks:claim"), { connection: connected.connection, caller: READER, id: "default/t1", worker: "w1" });
    expect(thrownMutation).toEqual({ status: "refused", reason: "claim on the task failed" });
    expect(JSON.stringify(thrownMutation)).not.toContain("raw-internal-error-must-not-leak");

    setMutationReplyMode("fail");
    expect(await t.mutation(mutation("tasks:claim"), { connection: connected.connection, caller: READER, id: "default/t1", worker: "w1" })).toEqual({
      status: "refused",
      reason: "claim rejected by system",
    });

    setQueryReplyMode("badShape");
    expect(await t.query(query("tasks:watch"), { connection: connected.connection, caller: READER, id: "default/t1", limit: 5 })).toEqual({
      status: "refused",
      reason: "watch on the task gave an answer that can't be returned",
    });

    setQueryReplyMode("bytes");
    expect(await t.query(query("tasks:watch"), { connection: connected.connection, caller: READER, id: "default/t1", limit: 5 })).toEqual({
      status: "refused",
      reason: "watch on the task gave an answer that can't be returned",
    });

    setQueryReplyMode("throw");
    const thrownQuery = await t.query(query("tasks:watch"), { connection: connected.connection, caller: READER, id: "default/t1", limit: 5 });
    expect(thrownQuery).toEqual({ status: "refused", reason: "watch on the task failed" });
    expect(JSON.stringify(thrownQuery)).not.toContain("raw-query-error-must-not-leak");

    setQueryReplyMode("fail");
    expect(await t.query(query("tasks:watch"), { connection: connected.connection, caller: READER, id: "default/t1", limit: 5 })).toEqual({
      status: "refused",
      reason: "watch rejected by system",
    });
  });

  test("external-auth connectors keep secret sealing on actions while supporting gated mutation and query operations", async () => {
    const hybridProvider = defineResourceProvider({
      kind: "hybrid",
      resourceTypes: {
        item: defineResourceType({
          module: "items",
          label: "Items",
          description: "Hybrid items",
          spec: v.object({ pool: v.string(), name: v.string() }),
          resource: v.object({ id: v.string() }),
          changes: v.object({}),
          parent: v.object({}),
          id: itemId,
          createdIn: { id: itemId, readId: itemId.fromParts, write: (_s, { parts }) => ({ pool: parts.pool, name: parts.name }) },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["read", "write"],
          requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
          operations: {
            recordLocal: { ...OPERATION_DEFAULTS, execution: "mutation", args: { worker: v.string() }, returns: v.boolean(), requires: "write" },
            readLocal: { ...OPERATION_DEFAULTS, execution: "query", watchable: true, args: {}, returns: v.number(), requires: "read" },
            leakSecret: { ...OPERATION_DEFAULTS, execution: "action", args: {}, returns: v.string(), requires: "read" },
          },
        }),
      },
    });
    const itemRef = { provider: "hybrid", resourceType: "item" } as const;
    const hybridSystem: ConnectorSystem<readonly [typeof hybridProvider], string, LocalDataModel> = {
      system: "hybrid-sys",
      refusals: {},
      setupSteps: [],
      legacyResources: [itemRef],
      credentialFor: () => ({ request: { scopes: ["all"], parameters: {} }, warning: "Hybrid access." }),
      tokenOf: (blob) => blob,
      secretsOf: (token) => [token],
      exchange: ({ blob }) =>
        Effect.succeed({
          account: { id: "acct", name: "Hybrid" },
          credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
          covers: [itemRef],
        }),
      refresh: () => Effect.fail(failure("no refresh")),
      end: () => Effect.void,
      issue: () => Effect.succeed({ status: "unavailable", reason: "none" }),
      resources: {
        item: {
          create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: `${spec.pool}/${spec.name}` } }),
          get: ({ id }) => Effect.succeed({ status: "found", resource: { id } }),
          list: () => Effect.succeed([]),
          update: ({ id }) => Effect.succeed({ status: "ready", resource: { id } }),
          remove: () => Effect.succeed({ status: "removed" }),
          recordLocal: ({ ctx, id, parts, worker }) =>
            Effect.tryPromise({
              try: async () => {
                const pool = Option.getOrElse(Option.fromUndefinedOr(parts["pool"]), () => "");
                await ctx.db.insert("workpoolTasks", { pool, taskId: id, state: "local", worker });
                return true;
              },
              catch: (error) => failure(String(error)),
            }),
          readLocal: ({ ctx, id, parts }) =>
            Effect.tryPromise({
              try: async () => {
                const pool = Option.getOrElse(Option.fromUndefinedOr(parts["pool"]), () => "");
                const rows = await ctx.db
                  .query("workpoolTasks")
                  .withIndex("by_pool_task", (q) => q.eq("pool", pool).eq("taskId", id))
                  .take(16);
                return rows.length;
              },
              catch: (error) => failure(String(error)),
            }),
          leakSecret: ({ token }) => Effect.succeed(`leaked-${token}`),
        },
      },
    };
    const hybrid = defineConnector({ providers: [hybridProvider], system: hybridSystem, requireAccountActivation: () => false });
    const t = convexTest(localSchema, {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connection.ts": async () => hybrid.connection,
      "/convex/items.ts": async () => hybrid.resourceType("item"),
    });

    const maybePreviousKey = Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
    process.env["CONNECTION_KEY"] = CONNECTION_KEY;
    try {
      const secret = "top-secret-external-token";
      const connected = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(
        await t.action(action("connection:connect"), { organization: "org", reach: ["default"], blob: secret, requested: [itemRef] }),
      );
      await t.mutation(mutation("connection:allow"), {
        connection: connected.connection,
        organization: "org",
        holder: READER.holder,
        grants: [
          { resourceType: "item", instance: "default/one", permission: "write" },
          { resourceType: "item", instance: "default/one", permission: "read" },
        ],
      });

      expect(await t.mutation(mutation("items:recordLocal"), { connection: connected.connection, caller: READER, id: "default/one", worker: "w1" })).toBe(true);
      expect(await t.query(query("items:readLocal"), { connection: connected.connection, caller: READER, id: "default/one" })).toBe(1);

      // Secret containment on action operation remains intact.
      const leaked = await t.action(action("items:leakSecret"), { connection: connected.connection, caller: READER, id: "default/one" });
      expect(leaked).toEqual({ status: "refused", reason: "leakSecret on the item gave an answer that can't be returned" });
      expect(JSON.stringify(leaked)).not.toContain(secret);
    } finally {
      if (Option.isSome(maybePreviousKey)) process.env["CONNECTION_KEY"] = maybePreviousKey.value;
      else delete process.env["CONNECTION_KEY"];
    }
  });

  test("defineConnector rejects invalid execution or watchable on non-query operations from unvalidated providers", () => {
    const badWatchable: ProviderDefinition = untyped({
      ...sampleHost,
      resourceTypes: {
        ...sampleHost.resourceTypes,
        repository: {
          ...sampleHost.resourceTypes.repository,
          operations: {
            ...sampleHost.resourceTypes.repository.operations,
            archiveLink: {
              ...sampleHost.resourceTypes.repository.operations.archiveLink,
              execution: "mutation",
              watchable: true,
            },
          },
        },
      },
    });
    expect(() => defineConnector({ providers: [badWatchable], system: sampleSystem, requireAccountActivation: () => false })).toThrow(
      'sets watchable, which is only allowed when execution is "query"',
    );

    const badExecution: ProviderDefinition = untyped({
      ...sampleHost,
      resourceTypes: {
        ...sampleHost.resourceTypes,
        repository: {
          ...sampleHost.resourceTypes.repository,
          operations: {
            ...sampleHost.resourceTypes.repository.operations,
            archiveLink: {
              ...sampleHost.resourceTypes.repository.operations.archiveLink,
              execution: "rpc",
            },
          },
        },
      },
    });
    expect(() => defineConnector({ providers: [badExecution], system: sampleSystem, requireAccountActivation: () => false })).toThrow(
      'has invalid execution: expected "action", "mutation", or "query"',
    );
  });
});
