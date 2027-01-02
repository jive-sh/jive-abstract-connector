import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Effect, Option, Result, Schema } from "effect";
import { isRefused, refusedBecause } from "../answers";
import {
  bindingOf,
  DISCONNECT_TRIES,
  NO_CONNECTION,
  openCurrent,
  REFRESH_BEFORE_MS,
  REFRESH_LEASE_MS,
  withToken,
  type CredentialOperations,
  type RefreshTiming,
} from "../core-engine";
import type { RpcCallContext } from "../gateway/protocol";
import { MAX_CONNECTION_METADATA_BYTES, type StoredConnectionRow } from "../ports";
import { sealCredential } from "../sealing";
import { signInExpired, type SystemFailure } from "../system";
import { disconnectWorkerCredential } from "./disconnect";
import type { WorkerExternalCall } from "./entrypoint";
import {
  createWorkerPasskeySignerClient,
  decodeBase64Url,
  encodeBase64Url,
  PASSKEY_SIGN_CALLBACK_PATH,
  PASSKEY_SIGN_PROTOCOL_VERSION,
  RAW_P256_SIGNATURE_BYTES,
  type PasskeySignRequestSigningInput,
} from "./passkey-rpc";
import {
  createDurableObjectRefreshLockHandler,
  createWorkerRefreshLockCoordinator,
  RefreshLockLeaseState,
  type DurableObjectKeyValueStorage,
} from "./refresh-lock";
import { createWorkerConnectionRuntime } from "./runtime";
import { forgetWorkerConnection } from "./secrets-forget";
import {
  createWorkerConnectionSecretsStore,
  upsertConnectionUse,
  upsertSealedConnection,
  WORKER_CONNECTIONS_SCHEMA_SQL,
  type WorkerSqlAllResult,
  type WorkerSqlDatabase,
  type WorkerSqlStatement,
} from "./secrets-store";

const TEST_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))}`;
const TEST_SYSTEM = "sample-worker-system";
const TEST_ORG = "org-alpha";
const OTHER_ORG = "org-beta";
const THIRD_ORG = "org-gamma";
const TEST_CONNECTION = "conn-worker-1";

const expectEqual = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);

const TokenBlob = Schema.fromJsonString(Schema.Struct({ token: Schema.String }));
const parseTokenBlob = (blob: string): string => Schema.decodeUnknownSync(TokenBlob)(blob).token;

async function sealTestBlob(organization: string, token: string): Promise<{ readonly sealed: string; readonly keyVersion: number }> {
  const sealed = await sealCredential(Option.some(TEST_KEY), JSON.stringify({ token }), bindingOf(organization, TEST_SYSTEM));
  if (typeof sealed === "string") throw new Error(`unexpected sealing failure: ${sealed}`);
  return sealed;
}

const SqlPrimitiveSchema = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]);
const SqlBindingsSchema = Schema.Array(Schema.OptionFromNullOr(SqlPrimitiveSchema));
const decodeSqlPrimitive = Schema.decodeUnknownSync(SqlPrimitiveSchema);
const encodeSqlBindings = Schema.encodeSync(SqlBindingsSchema);

const toSqlBindings = (values: ReadonlyArray<unknown>) =>
  encodeSqlBindings(values.map((value) => Option.map(Option.fromNullOr(value), (nonNull) => decodeSqlPrimitive(nonNull))));

function createSqliteWorkerDb(): { readonly sqlite: Database; readonly db: WorkerSqlDatabase } {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec(WORKER_CONNECTIONS_SCHEMA_SQL);

  const makeStatement = (sql: string, params: ReadonlyArray<unknown>): WorkerSqlStatement => ({
    bind: (...values) => makeStatement(sql, values),
    first: async () => {
      const bound = toSqlBindings(params);
      return sqlite.prepare(sql).get(...bound);
    },
    all: async () => {
      const bound = toSqlBindings(params);
      return { results: sqlite.prepare(sql).all(...bound) };
    },
    run: async () => {
      const bound = toSqlBindings(params);
      const outcome = sqlite.prepare(sql).run(...bound);
      return { meta: { changes: outcome.changes } };
    },
  });

  return {
    sqlite,
    db: {
      prepare: (sql) => makeStatement(sql, []),
    },
  };
}

function createMemoryDoStorage(): { readonly map: Map<string, unknown>; readonly storage: DurableObjectKeyValueStorage } {
  const map = new Map<string, unknown>();
  const storage: DurableObjectKeyValueStorage = {
    get: async (key) => map.get(key),
    put: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => map.delete(key),
  };
  return { map, storage };
}

function makeConnectionRow(input: {
  readonly connection: string;
  readonly organization: string;
  readonly sealed: string;
  readonly keyVersion: number;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
  readonly shared: boolean;
  readonly reach: ReadonlyArray<string>;
  readonly maybeResources: Option.Option<ReadonlyArray<{ readonly provider: string; readonly resourceType: string }>>;
  readonly metadata: Readonly<Record<string, string>>;
}): StoredConnectionRow {
  return {
    connection: input.connection,
    organization: input.organization,
    system: TEST_SYSTEM,
    account: { id: "acct-1", name: "Acme Worker Account" },
    maybeMethod: Option.some("oauth"),
    reach: input.reach,
    sealed: input.sealed,
    keyVersion: input.keyVersion,
    maybeExpiresAt: input.maybeExpiresAt,
    refreshable: input.refreshable,
    shared: input.shared,
    connectedAt: 10_000,
    maybeResources: input.maybeResources,
    signInExpired: false,
    metadata: input.metadata,
  };
}

const RawSignInExpiredSchema = Schema.Struct({
  sign_in_expired: Schema.Number,
  sealed: Schema.String,
});

describe("forgetWorkerConnection", () => {
  // Execute the actual bound SQL synchronously inside one SQLite transaction, like D1.batch.
  function atomicDb(sqlite: Database) {
    const execute = sqlite.transaction((statements: Array<() => WorkerSqlAllResult>) => statements.map((run) => run()));
    return {
      prepare: (sql: string) => ({
        bind: (...values: ReadonlyArray<string | number>) => {
          const statement = sqlite.prepare(sql);
          return () => ({ results: statement.all(...values) });
        },
      }),
      batch: async (statements: Array<() => WorkerSqlAllResult>) => execute(statements),
    };
  }

  async function seed(db: WorkerSqlDatabase, shared: boolean) {
    const original = await sealTestBlob(TEST_ORG, "original");
    const row = makeConnectionRow({
      connection: TEST_CONNECTION,
      organization: TEST_ORG,
      ...original,
      maybeExpiresAt: Option.none(),
      refreshable: false,
      shared,
      reach: ["*"],
      maybeResources: Option.none(),
      metadata: {},
    });
    expectEqual(await upsertSealedConnection(db, row), { status: "stored", connection: TEST_CONNECTION });
    const organization = shared ? OTHER_ORG : TEST_ORG;
    if (shared) {
      expectEqual(await upsertConnectionUse(db, TEST_CONNECTION, { organization, reach: ["acme"] }), { status: "stored" });
      expectEqual(await upsertConnectionUse(db, TEST_CONNECTION, { organization: THIRD_ORG, reach: ["other"] }), { status: "stored" });
    }
    return { connection: TEST_CONNECTION, organization, system: TEST_SYSTEM, was: original.sealed, shared, requireAccountActivation: true };
  }

  function complete(sqlite: Database, organization: string) {
    sqlite
      .prepare("INSERT INTO connector_completed_setup_steps (connection, organization, step, completed_at) VALUES (?, ?, 'key', 1), (?, ?, 'proof', 2)")
      .run(TEST_CONNECTION, organization, TEST_CONNECTION, organization);
  }

  const steps = (sqlite: Database) => sqlite.prepare("SELECT organization, step FROM connector_completed_setup_steps ORDER BY organization, step").all();
  const admission = (sqlite: Database) =>
    sqlite.prepare("SELECT organization, system, incumbent, active FROM connector_account_admission ORDER BY organization, system").all();
  const uses = (sqlite: Database) => sqlite.prepare("SELECT organization, reach_json FROM connector_connection_uses ORDER BY organization").all();
  const credentials = (sqlite: Database) => sqlite.prepare("SELECT sealed FROM connector_connections").all();

  function connectionDb(sqlite: Database, db: WorkerSqlDatabase) {
    interface Bound extends WorkerSqlStatement {
      readonly execute: () => WorkerSqlAllResult;
    }
    const run = sqlite.transaction((statements: Array<Bound>) => statements.map((statement) => statement.execute()));
    const prepare = (sql: string) => ({
      ...db.prepare(sql),
      bind: (...values: ReadonlyArray<unknown>): Bound => ({
        ...db.prepare(sql).bind(...values),
        execute: () => ({ results: sqlite.prepare(sql).all(...toSqlBindings(values)) }),
      }),
    });
    return { prepare, batch: async (statements: Array<Bound>) => run(statements) };
  }

  async function disconnectFixture(sqlite: Database, db: WorkerSqlDatabase, shared: boolean) {
    const input = await seed(db, shared);
    const calls: Array<string> = [];
    const mapping = {
      active: true,
      connector: TEST_SYSTEM,
      organizationUuid: "550e8400-e29b-41d4-a716-446655440000",
      organizationSlug: input.organization,
    };
    const context: RpcCallContext = {
      requestId: "req-disconnect",
      organization: mapping.organizationUuid,
      connector: TEST_SYSTEM,
      connection: Option.some(TEST_CONNECTION),
      reach: ["untrusted-reach"],
      method: Option.none(),
      target: { kind: "connection", action: "disconnect" },
      receivedAt: 10_000,
      idempotencyKey: Option.none(),
    };
    const request = { connection: TEST_CONNECTION, mapping, context, forgetUnreadable: false };
    const controls = {
      refuse: false,
      cleanup: async () => {},
    };
    const receiver = {
      label: "cleanup",
      beforeEnd(call: WorkerExternalCall<string>) {
        return Effect.promise(async () => {
          calls.push([this.label, call.organization, call.organizationUuid, call.connection, call.reach.join(","), call.token].join("/"));
          await controls.cleanup();
        });
      },
    };
    const host = {
      db: connectionDb(sqlite, db),
      requireAccountActivation: true,
      passkeySigner: { isConfigured: async () => false, sign: () => Effect.die("unexpected signing request") },
      credentials: {
        system: TEST_SYSTEM,
        maybeConnectionKey: () => Option.some(TEST_KEY),
        tokenOf: parseTokenBlob,
        secretsOf: (token: string) => [token],
        end({ token }: { readonly token: string }): Effect.Effect<void, SystemFailure> {
          calls.push(`end/${token}`);
          if (controls.refuse) return Effect.fail<SystemFailure>({ _tag: "SystemFailure", message: "try again later", maybeCode: Option.none() });
          return Effect.void;
        },
      },
      maybeCleanup: Option.some(receiver),
    };
    const cleanupCall = (token: string) => `cleanup/${TEST_ORG}/${mapping.organizationUuid}/${TEST_CONNECTION}/*/${token}`;
    return { input, host, request, calls, controls, cleanupCall };
  }

  test("an authorized replacement is opened and ended separately before its own conditional removal", async () => {
    const { db, sqlite } = createSqliteWorkerDb();
    try {
      const { input, host, request, calls, controls, cleanupCall } = await disconnectFixture(sqlite, db, false);
      const replacement = await sealTestBlob(TEST_ORG, "replacement");
      const store = createWorkerConnectionSecretsStore({ db, system: TEST_SYSTEM });
      controls.cleanup = async () => {
        controls.cleanup = async () => {};
        const outcome = await store.reseal({ connection: TEST_CONNECTION, was: input.was, ...replacement, maybeExpiresAt: Option.none(), refreshable: false });
        calls.push(outcome);
      };
      expectEqual(await disconnectWorkerCredential(host, request), { status: "disconnected" });
      expectEqual(calls, [cleanupCall("original"), "kept", "end/original", cleanupCall("replacement"), "end/replacement"]);
      expectEqual(credentials(sqlite), []);
      expectEqual(admission(sqlite), [{ organization: TEST_ORG, system: TEST_SYSTEM, incumbent: TEST_CONNECTION, active: 0 }]);
    } finally {
      sqlite.close();
    }
  });

  test("continuous replacement exhausts the retry budget without forgetting the newest credential", async () => {
    const { db, sqlite } = createSqliteWorkerDb();
    try {
      const { host, request, calls, controls } = await disconnectFixture(sqlite, db, false);
      let count = 0;
      let latest = "";
      controls.cleanup = async () => {
        const replacement = await sealTestBlob(TEST_ORG, `renewal-${++count}`);
        latest = replacement.sealed;
        sqlite.prepare("UPDATE connector_connections SET sealed = ? WHERE connection = ?").run(latest, TEST_CONNECTION);
      };
      expectEqual(await disconnectWorkerCredential(host, request), refusedBecause("the connection kept being replaced while it was ended"));
      expect(count).toBe(DISCONNECT_TRIES);
      const endedCalls = calls.filter((call) => call.startsWith("end/"));
      const expectedEnds = ["end/original", ...Array.from({ length: DISCONNECT_TRIES - 1 }, (_, i) => `end/renewal-${i + 1}`)];
      expectEqual(endedCalls, expectedEnds);
      expectEqual(credentials(sqlite), [{ sealed: latest }]);
      expectEqual(admission(sqlite), []);
    } finally {
      sqlite.close();
    }
  });

  test("disconnect does not grant access from a caller-supplied connection, organization or resource target", async () => {
    const { db, sqlite } = createSqliteWorkerDb();
    try {
      const { input, host, request, calls } = await disconnectFixture(sqlite, db, false);
      const { mapping, context } = request;
      for (const changed of [
        { ...request, connection: "another-connection" },
        { ...request, mapping: { ...mapping, active: false } },
        { ...request, mapping: { ...mapping, connector: "other" } },
        { ...request, context: { ...context, organization: "550e8400-e29b-41d4-a716-446655440001" } },
      ]) {
        expectEqual(await disconnectWorkerCredential(host, changed), refusedBecause(NO_CONNECTION));
      }
      expectEqual(
        await disconnectWorkerCredential(host, {
          ...request,
          context: { ...context, target: { kind: "resource", resourceType: "repository", operation: "remove" } },
        }),
        refusedBecause(NO_CONNECTION),
      );
      expectEqual(await disconnectWorkerCredential(host, { ...request, mapping: { ...mapping, organizationSlug: THIRD_ORG } }), { status: "missing" });
      expectEqual(calls, []);
      expectEqual(credentials(sqlite), [{ sealed: input.was }]);
      expectEqual(admission(sqlite), []);
    } finally {
      sqlite.close();
    }
  });

  test("explicit forget cannot suppress a revocation refusal but can remove an unreadable credential", async () => {
    const { db, sqlite } = createSqliteWorkerDb();
    try {
      const { input, host, request, calls, controls, cleanupCall } = await disconnectFixture(sqlite, db, false);
      controls.refuse = true;
      const confirmed = { ...request, forgetUnreadable: true };
      expectEqual(await disconnectWorkerCredential(host, confirmed), refusedBecause("try again later"));
      expectEqual(credentials(sqlite), [{ sealed: input.was }]);
      sqlite.prepare("UPDATE connector_connections SET key_version = 2 WHERE connection = ?").run(TEST_CONNECTION);
      const reason = "the credential is sealed under another version of CONNECTION_KEY";
      expectEqual(await disconnectWorkerCredential(host, request), refusedBecause(reason));
      expectEqual(credentials(sqlite), [{ sealed: input.was }]);
      expectEqual(await disconnectWorkerCredential(host, confirmed), { status: "disconnected", notEnded: reason });
      expectEqual(calls, [cleanupCall("original"), "end/original"]);
      expectEqual(credentials(sqlite), []);
    } finally {
      sqlite.close();
    }
  });

  test("a failed shared detach rolls back and a retry detaches only the caller without external calls", async () => {
    const { db, sqlite } = createSqliteWorkerDb();
    try {
      const { input, host, request, calls } = await disconnectFixture(sqlite, db, true);
      complete(sqlite, OTHER_ORG);
      const before = steps(sqlite);
      sqlite.exec("CREATE TRIGGER deny_detach BEFORE DELETE ON connector_connection_uses BEGIN SELECT RAISE(ABORT, 'private details'); END;");
      expectEqual(await disconnectWorkerCredential(host, request), refusedBecause("could not confirm connection removal"));
      expectEqual(steps(sqlite), before);
      expectEqual(admission(sqlite), []);
      sqlite.exec("DROP TRIGGER deny_detach");
      expectEqual(await disconnectWorkerCredential(host, request), { status: "disconnected" });
      expectEqual(await disconnectWorkerCredential(host, request), { status: "missing" });
      expectEqual(steps(sqlite), []);
      expectEqual(uses(sqlite), [{ organization: THIRD_ORG, reach_json: '["other"]' }]);
      expectEqual(credentials(sqlite), [{ sealed: input.was }]);
      expectEqual(calls, []);
    } finally {
      sqlite.close();
    }
  });

  for (const shared of [false, true]) {
    test(`a replacement keeps the credential, uses, setup and admission unchanged (shared=${shared})`, async () => {
      const { db, sqlite } = createSqliteWorkerDb();
      try {
        const input = await seed(db, shared);
        complete(sqlite, input.organization);
        const initialUses = uses(sqlite);
        const initialSteps = steps(sqlite);
        const replacement = await sealTestBlob(TEST_ORG, "replacement");
        const store = createWorkerConnectionSecretsStore({ db, system: TEST_SYSTEM });
        const resealed = await store.reseal({
          connection: input.connection,
          was: input.was,
          ...replacement,
          maybeExpiresAt: Option.none(),
          refreshable: false,
        });
        expect(resealed).toBe("kept");
        expect(await Effect.runPromise(forgetWorkerConnection(atomicDb(sqlite), input))).toBe("replaced");
        expectEqual(credentials(sqlite), [{ sealed: replacement.sealed }]);
        expectEqual(uses(sqlite), initialUses);
        expectEqual(steps(sqlite), initialSteps);
        expectEqual(admission(sqlite), []);
        const current = { ...input, was: replacement.sealed };
        expect(await Effect.runPromise(forgetWorkerConnection(atomicDb(sqlite), current))).toBe("forgotten");
        expectEqual(credentials(sqlite), shared ? [{ sealed: replacement.sealed }] : []);
        expectEqual(steps(sqlite), []);
      } finally {
        sqlite.close();
      }
    });

    test(`an unattached organization, wrong system or changed sharing mode cannot remove state (shared=${shared})`, async () => {
      const { db, sqlite } = createSqliteWorkerDb();
      try {
        const input = await seed(db, shared);
        // A shared credential's owner has no access unless it has its own attachment.
        const outsider = shared ? TEST_ORG : OTHER_ORG;
        complete(sqlite, outsider);
        complete(sqlite, input.organization);
        const initialUses = uses(sqlite);
        const initialSteps = steps(sqlite);
        const forget = (request: typeof input) => Effect.runPromise(forgetWorkerConnection(atomicDb(sqlite), request));
        expect(await forget({ ...input, organization: outsider })).toBe("forgotten");
        expect(await forget({ ...input, system: "other-system" })).toBe("forgotten");
        expect(await forget({ ...input, shared: !shared })).toBe("replaced");
        expectEqual(credentials(sqlite), [{ sealed: input.was }]);
        expectEqual(uses(sqlite), initialUses);
        expectEqual(steps(sqlite), initialSteps);
        expectEqual(admission(sqlite), []);
      } finally {
        sqlite.close();
      }
    });
  }

  test("direct removal clears all setup, remembers the incumbent once and tolerates a missing row", async () => {
    const { db, sqlite } = createSqliteWorkerDb();
    try {
      const input = await seed(db, false);
      complete(sqlite, TEST_ORG);
      complete(sqlite, OTHER_ORG);
      const forget = forgetWorkerConnection(atomicDb(sqlite), input);
      expect(await Effect.runPromise(forget)).toBe("forgotten");
      expectEqual(credentials(sqlite), []);
      expectEqual(steps(sqlite), []);
      expectEqual(admission(sqlite), [{ organization: TEST_ORG, system: TEST_SYSTEM, incumbent: TEST_CONNECTION, active: 0 }]);
      sqlite.exec("DELETE FROM connector_account_admission");
      expect(await Effect.runPromise(forget)).toBe("forgotten");
      expectEqual(admission(sqlite), []);
    } finally {
      sqlite.close();
    }
  });

  test("a shared removal clears only the caller's setup and never deletes even the last user's credential", async () => {
    const { db, sqlite } = createSqliteWorkerDb();
    try {
      const input = await seed(db, true);
      complete(sqlite, OTHER_ORG);
      complete(sqlite, THIRD_ORG);
      const forget = forgetWorkerConnection(atomicDb(sqlite), input);
      expect(await Effect.runPromise(forget)).toBe("forgotten");
      expectEqual(uses(sqlite), [{ organization: THIRD_ORG, reach_json: '["other"]' }]);
      const firstStep = { organization: THIRD_ORG, step: "key" };
      const secondStep = { organization: THIRD_ORG, step: "proof" };
      expectEqual(steps(sqlite), [firstStep, secondStep]);
      const incumbent = { organization: OTHER_ORG, system: TEST_SYSTEM, incumbent: TEST_CONNECTION, active: 0 };
      expectEqual(admission(sqlite), [incumbent]);
      expect(await Effect.runPromise(forget)).toBe("forgotten");
      const last = { ...input, organization: THIRD_ORG, requireAccountActivation: false };
      expect(await Effect.runPromise(forgetWorkerConnection(atomicDb(sqlite), last))).toBe("forgotten");
      expectEqual(uses(sqlite), []);
      expectEqual(steps(sqlite), []);
      expectEqual(admission(sqlite), [incumbent]);
      expectEqual(credentials(sqlite), [{ sealed: input.was }]);
    } finally {
      sqlite.close();
    }
  });

  test("removal preserves both active admission and a previously remembered incumbent", async () => {
    const { db, sqlite } = createSqliteWorkerDb();
    try {
      const input = await seed(db, true);
      sqlite
        .prepare("INSERT INTO connector_account_admission (organization, system, incumbent, active) VALUES (?, ?, NULL, 1), (?, ?, 'prior', 0)")
        .run(OTHER_ORG, TEST_SYSTEM, THIRD_ORG, TEST_SYSTEM);
      const before = admission(sqlite);
      for (const organization of [OTHER_ORG, THIRD_ORG]) {
        expect(await Effect.runPromise(forgetWorkerConnection(atomicDb(sqlite), { ...input, organization }))).toBe("forgotten");
      }
      expectEqual(uses(sqlite), []);
      expectEqual(admission(sqlite), before);
    } finally {
      sqlite.close();
    }
  });

  test("a failed detach rolls back the setup and admission writes and keeps SQL errors private", async () => {
    const { db, sqlite } = createSqliteWorkerDb();
    try {
      const input = await seed(db, true);
      complete(sqlite, OTHER_ORG);
      const initialUses = uses(sqlite);
      const initialSteps = steps(sqlite);
      sqlite.exec(`CREATE TRIGGER fail_detach BEFORE DELETE ON connector_connection_uses
        BEGIN SELECT RAISE(ABORT, 'private database details'); END;`);
      const result = await Effect.runPromise(Effect.result(forgetWorkerConnection(atomicDb(sqlite), input)));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expectEqual(result.failure, refusedBecause("could not confirm connection removal"));
      expectEqual(admission(sqlite), []);
      expectEqual(steps(sqlite), initialSteps);
      expectEqual(uses(sqlite), initialUses);
      expectEqual(credentials(sqlite), [{ sealed: input.was }]);
    } finally {
      sqlite.close();
    }
  });
});

describe("createWorkerConnectionSecretsStore", () => {
  test("enforces org isolation returning identical NO_CONNECTION for missing and cross-org rows", async () => {
    const { sqlite, db } = createSqliteWorkerDb();
    try {
      const sealed = await sealTestBlob(TEST_ORG, "tok-secret-1");
      const stored = await upsertSealedConnection(
        db,
        makeConnectionRow({
          connection: TEST_CONNECTION,
          organization: TEST_ORG,
          sealed: sealed.sealed,
          keyVersion: sealed.keyVersion,
          maybeExpiresAt: Option.none(),
          refreshable: false,
          shared: false,
          reach: ["acme"],
          maybeResources: Option.some([{ provider: "git", resourceType: "repository" }]),
          metadata: { region: "us-east-1" },
        }),
        ["tok-secret-1"],
      );
      expect(stored).toEqual({ status: "stored", connection: TEST_CONNECTION });

      const store = createWorkerConnectionSecretsStore({ db, system: TEST_SYSTEM });

      const missing = await store.readAllowed({
        connection: "does-not-exist",
        organization: TEST_ORG,
        maybeTarget: Option.none(),
        checks: [],
      });
      const wrongOrg = await store.readAllowed({
        connection: TEST_CONNECTION,
        organization: OTHER_ORG,
        maybeTarget: Option.none(),
        checks: [],
      });
      expect(missing).toEqual(refusedBecause(NO_CONNECTION));
      expect(wrongOrg).toEqual(refusedBecause(NO_CONNECTION));

      const wrongSystemStore = createWorkerConnectionSecretsStore({ db, system: "other-system" });
      const wrongSystem = await wrongSystemStore.readAllowed({
        connection: TEST_CONNECTION,
        organization: TEST_ORG,
        maybeTarget: Option.none(),
        checks: [],
      });
      expect(wrongSystem).toEqual(refusedBecause(NO_CONNECTION));

      const allowed = await store.readAllowed({
        connection: TEST_CONNECTION,
        organization: TEST_ORG,
        maybeTarget: Option.none(),
        checks: [{ resourceType: "repository", maybeReach: Option.some("Acme") }],
      });
      expect(isRefused(allowed)).toBe(false);
      if (!isRefused(allowed)) {
        expect(allowed.reach).toEqual(["acme"]);
        expect(allowed.connection.sealed).toBe(sealed.sealed);
      }
    } finally {
      sqlite.close();
    }
  });

  test("enforces shared-connection connector_connection_uses reach and disabled resource types", async () => {
    const { sqlite, db } = createSqliteWorkerDb();
    try {
      const sealed = await sealTestBlob(TEST_ORG, "tok-shared");
      const stored = await upsertSealedConnection(
        db,
        makeConnectionRow({
          connection: TEST_CONNECTION,
          organization: TEST_ORG,
          sealed: sealed.sealed,
          keyVersion: sealed.keyVersion,
          maybeExpiresAt: Option.none(),
          refreshable: false,
          shared: true,
          reach: ["*"],
          maybeResources: Option.some([{ provider: "git", resourceType: "repository" }]),
          metadata: {},
        }),
      );
      expect(isRefused(stored)).toBe(false);

      expect(await upsertConnectionUse(db, TEST_CONNECTION, { organization: TEST_ORG, reach: ["alpha-org"] })).toEqual({ status: "stored" });
      expect(await upsertConnectionUse(db, TEST_CONNECTION, { organization: OTHER_ORG, reach: ["beta-org"] })).toEqual({ status: "stored" });

      const store = createWorkerConnectionSecretsStore({ db, system: TEST_SYSTEM });

      // Unattached org gets NO_CONNECTION (existence never leaked).
      const unattached = await store.readAllowed({
        connection: TEST_CONNECTION,
        organization: THIRD_ORG,
        maybeTarget: Option.none(),
        checks: [],
      });
      expect(unattached).toEqual(refusedBecause(NO_CONNECTION));

      // Org A allowed within alpha-org, refused outside its shared reach.
      const allowedAlpha = await store.readAllowed({
        connection: TEST_CONNECTION,
        organization: TEST_ORG,
        maybeTarget: Option.none(),
        checks: [{ resourceType: "repository", maybeReach: Option.some("alpha-org") }],
      });
      expect(isRefused(allowedAlpha)).toBe(false);
      if (!isRefused(allowedAlpha)) {
        expect(allowedAlpha.reach).toEqual(["alpha-org"]);
      }

      const outOfReach = await store.readAllowed({
        connection: TEST_CONNECTION,
        organization: TEST_ORG,
        maybeTarget: Option.none(),
        checks: [{ resourceType: "repository", maybeReach: Option.some("beta-org") }],
      });
      expect(outOfReach).toEqual(refusedBecause('the connection doesn\'t reach "beta-org"'));

      // Org B allowed within beta-org, refused for disabled resource type.
      const disabledResource = await store.readAllowed({
        connection: TEST_CONNECTION,
        organization: OTHER_ORG,
        maybeTarget: Option.none(),
        checks: [{ resourceType: "package", maybeReach: Option.some("beta-org") }],
      });
      expect(disabledResource).toEqual(refusedBecause("package isn't enabled on this connection"));
    } finally {
      sqlite.close();
    }
  });

  test("enforces atomic CAS reseal ('kept' then stale 'gone') and CAS expireSignIn", async () => {
    const { sqlite, db } = createSqliteWorkerDb();
    try {
      const sealedOne = await sealTestBlob(TEST_ORG, "tok-v1");
      const sealedTwo = await sealTestBlob(TEST_ORG, "tok-v2");
      const sealedThree = await sealTestBlob(TEST_ORG, "tok-v3");

      await upsertSealedConnection(
        db,
        makeConnectionRow({
          connection: TEST_CONNECTION,
          organization: TEST_ORG,
          sealed: sealedOne.sealed,
          keyVersion: sealedOne.keyVersion,
          maybeExpiresAt: Option.some(20_000),
          refreshable: true,
          shared: false,
          reach: ["acme"],
          maybeResources: Option.some([{ provider: "git", resourceType: "repository" }]),
          metadata: {},
        }),
      );

      const store = createWorkerConnectionSecretsStore({ db, system: TEST_SYSTEM });

      // Stale expireSignIn does nothing.
      await store.expireSignIn({ connection: TEST_CONNECTION, was: "wrong-ciphertext" });
      const afterStaleExpire = Schema.decodeUnknownSync(RawSignInExpiredSchema)(
        sqlite.prepare("SELECT sign_in_expired, sealed FROM connector_connections WHERE connection = ?").get(TEST_CONNECTION),
      );
      expect(afterStaleExpire.sign_in_expired).toBe(0);

      // Matching expireSignIn flips sign_in_expired to 1.
      await store.expireSignIn({ connection: TEST_CONNECTION, was: sealedOne.sealed });
      const afterExpire = Schema.decodeUnknownSync(RawSignInExpiredSchema)(
        sqlite.prepare("SELECT sign_in_expired, sealed FROM connector_connections WHERE connection = ?").get(TEST_CONNECTION),
      );
      expect(afterExpire.sign_in_expired).toBe(1);

      // Matching reseal returns "kept" and clears sign_in_expired back to 0.
      const firstReseal = await store.reseal({
        connection: TEST_CONNECTION,
        was: sealedOne.sealed,
        sealed: sealedTwo.sealed,
        keyVersion: sealedTwo.keyVersion,
        maybeExpiresAt: Option.some(90_000),
        refreshable: true,
      });
      expect(firstReseal).toBe("kept");

      const afterReseal = Schema.decodeUnknownSync(RawSignInExpiredSchema)(
        sqlite.prepare("SELECT sign_in_expired, sealed FROM connector_connections WHERE connection = ?").get(TEST_CONNECTION),
      );
      expect(afterReseal.sign_in_expired).toBe(0);
      expect(afterReseal.sealed).toBe(sealedTwo.sealed);

      // Stale reseal with old ciphertext returns "gone" without touching stored row.
      const staleReseal = await store.reseal({
        connection: TEST_CONNECTION,
        was: sealedOne.sealed,
        sealed: sealedThree.sealed,
        keyVersion: sealedThree.keyVersion,
        maybeExpiresAt: Option.some(120_000),
        refreshable: true,
      });
      expect(staleReseal).toBe("gone");

      const afterStaleReseal = Schema.decodeUnknownSync(RawSignInExpiredSchema)(
        sqlite.prepare("SELECT sign_in_expired, sealed FROM connector_connections WHERE connection = ?").get(TEST_CONNECTION),
      );
      expect(afterStaleReseal.sealed).toBe(sealedTwo.sealed);
    } finally {
      sqlite.close();
    }
  });

  test("upsertSealedConnection rejects >4096B metadata and leaked secrets before writing", async () => {
    const { sqlite, db } = createSqliteWorkerDb();
    try {
      const sealed = await sealTestBlob(TEST_ORG, "gho_super_secret_token");

      const oversized = await upsertSealedConnection(
        db,
        makeConnectionRow({
          connection: "conn-oversized",
          organization: TEST_ORG,
          sealed: sealed.sealed,
          keyVersion: sealed.keyVersion,
          maybeExpiresAt: Option.none(),
          refreshable: false,
          shared: false,
          reach: ["acme"],
          maybeResources: Option.none(),
          metadata: { note: "x".repeat(MAX_CONNECTION_METADATA_BYTES) },
        }),
        ["gho_super_secret_token"],
      );
      expect(isRefused(oversized)).toBe(true);
      if (isRefused(oversized)) {
        expect(oversized.reason).toContain(`${MAX_CONNECTION_METADATA_BYTES} bytes`);
      }

      const leaked = await upsertSealedConnection(
        db,
        makeConnectionRow({
          connection: "conn-leaked",
          organization: TEST_ORG,
          sealed: sealed.sealed,
          keyVersion: sealed.keyVersion,
          maybeExpiresAt: Option.none(),
          refreshable: false,
          shared: false,
          reach: ["acme"],
          maybeResources: Option.none(),
          metadata: { note: "token=gho_super_secret_token" },
        }),
        ["gho_super_secret_token"],
      );
      expect(isRefused(leaked)).toBe(true);
      if (isRefused(leaked)) {
        expect(leaked.reason).toContain("credential secrets");
      }

      // Neither rejected row was persisted in SQLite.
      const rows = sqlite.prepare("SELECT connection FROM connector_connections").all();
      expect(rows).toHaveLength(0);
    } finally {
      sqlite.close();
    }
  });
});

describe("RefreshLockLeaseState and createWorkerRefreshLockCoordinator", () => {
  test("pure state machine enforces single-flight acquire, expiry takeover, different ciphertext, and CAS release", () => {
    const s0 = RefreshLockLeaseState.empty();

    const t1 = RefreshLockLeaseState.acquire(s0, { sealed: "cipher-1", now: 1_000, leaseMs: 10_000 });
    expect(t1.claim).toBe("mine");
    expect(t1.changed).toBe(true);
    expect(t1.state.maybeLease).toEqual(Option.some({ sealed: "cipher-1", lockedUntil: 11_000 }));

    // Concurrent caller for same ciphertext before expiry waits.
    const t2 = RefreshLockLeaseState.acquire(t1.state, { sealed: "cipher-1", now: 10_999, leaseMs: 10_000 });
    expect(t2.claim).toBe("waiting");
    expect(t2.changed).toBe(false);
    expect(t2.state.maybeLease).toEqual(Option.some({ sealed: "cipher-1", lockedUntil: 11_000 }));

    // At exact expiry boundary (lockedUntil <= now), takeover succeeds.
    const t3 = RefreshLockLeaseState.acquire(t1.state, { sealed: "cipher-1", now: 11_000, leaseMs: 10_000 });
    expect(t3.claim).toBe("mine");
    expect(t3.changed).toBe(true);
    expect(t3.state.maybeLease).toEqual(Option.some({ sealed: "cipher-1", lockedUntil: 21_000 }));

    // Acquire for a newer ciphertext takes over immediately even while older lease is active.
    const t4 = RefreshLockLeaseState.acquire(t3.state, { sealed: "cipher-2", now: 12_000, leaseMs: 10_000 });
    expect(t4.claim).toBe("mine");
    expect(t4.state.maybeLease).toEqual(Option.some({ sealed: "cipher-2", lockedUntil: 22_000 }));

    // Stale release for cipher-1 MUST NOT clear cipher-2's lease.
    const rStale = RefreshLockLeaseState.release(t4.state, { sealed: "cipher-1" });
    expect(rStale.released).toBe(false);
    expect(rStale.state.maybeLease).toEqual(Option.some({ sealed: "cipher-2", lockedUntil: 22_000 }));

    // Matching release for cipher-2 frees immediately.
    const rMatch = RefreshLockLeaseState.release(rStale.state, { sealed: "cipher-2" });
    expect(rMatch.released).toBe(true);
    expect(rMatch.state.maybeLease).toEqual(Option.none());

    const t5 = RefreshLockLeaseState.acquire(rMatch.state, { sealed: "cipher-2", now: 12_001, leaseMs: 10_000 });
    expect(t5.claim).toBe("mine");
  });

  test("coordinator works identically over both RPC stubs and fetch-only Durable Object stubs", async () => {
    for (const mode of ["rpc", "fetch"]) {
      const { map, storage } = createMemoryDoStorage();
      const handler = createDurableObjectRefreshLockHandler(storage);
      const coordinator = createWorkerRefreshLockCoordinator(() =>
        mode === "rpc" ? { acquire: handler.acquire, release: handler.release } : { fetch: handler.fetch },
      );

      expect(await coordinator.acquire({ connection: TEST_CONNECTION, sealed: "s1", now: 5_000, leaseMs: 30_000 })).toBe("mine");
      expect(await coordinator.acquire({ connection: TEST_CONNECTION, sealed: "s1", now: 10_000, leaseMs: 30_000 })).toBe("waiting");
      expect(await coordinator.acquire({ connection: TEST_CONNECTION, sealed: "s1", now: 35_000, leaseMs: 30_000 })).toBe("mine");

      // Stale release ignored.
      await coordinator.release({ connection: TEST_CONNECTION, sealed: "s0" });
      expect(await coordinator.acquire({ connection: TEST_CONNECTION, sealed: "s1", now: 40_000, leaseMs: 30_000 })).toBe("waiting");

      // Matching release clears storage and unblocks immediately.
      await coordinator.release({ connection: TEST_CONNECTION, sealed: "s1" });
      expect(map.size).toBe(0);
      expect(await coordinator.acquire({ connection: TEST_CONNECTION, sealed: "s1", now: 40_001, leaseMs: 30_000 })).toBe("mine");
    }
  });
});

describe("end-to-end openCurrent, withToken, and createWorkerConnectionRuntime over SQL + DO", () => {
  test("fast path makes zero DO lock calls; expiring token refreshes once via DO lock + SQL CAS and scrubs secrets", async () => {
    const { sqlite, db } = createSqliteWorkerDb();
    try {
      const nowMs = 2_000_000;
      const freshSealed = await sealTestBlob(TEST_ORG, "tok-fresh-worker");
      await upsertSealedConnection(
        db,
        makeConnectionRow({
          connection: TEST_CONNECTION,
          organization: TEST_ORG,
          sealed: freshSealed.sealed,
          keyVersion: freshSealed.keyVersion,
          maybeExpiresAt: Option.some(nowMs + REFRESH_BEFORE_MS + 60_000),
          refreshable: true,
          shared: false,
          reach: ["acme"],
          maybeResources: Option.some([{ provider: "git", resourceType: "repository" }]),
          metadata: { env: "workers" },
        }),
        ["tok-fresh-worker"],
      );

      const { storage } = createMemoryDoStorage();
      const doHandler = createDurableObjectRefreshLockHandler(storage);
      let acquireCalls = 0;
      let releaseCalls = 0;
      const trackedStub = {
        acquire: async (input: Parameters<typeof doHandler.acquire>[0]) => {
          acquireCalls += 1;
          return await doHandler.acquire(input);
        },
        release: async (input: Parameters<typeof doHandler.release>[0]) => {
          releaseCalls += 1;
          await doHandler.release(input);
        },
      };

      const timing: RefreshTiming = {
        now: () => nowMs,
        sleep: async () => {},
        waitMs: 1,
        maxWaits: 3,
        leaseMs: REFRESH_LEASE_MS,
      };

      const runtime = createWorkerConnectionRuntime({
        db,
        system: TEST_SYSTEM,
        resolveRefreshLockStub: () => trackedStub,
        passkey: {
          connector: "sample-worker",
          resolveEndpoint: () => Option.none(),
          signRequest: () => ({}),
          isConfigured: () => false,
        },
        timing,
      });

      const query = {
        connection: TEST_CONNECTION,
        organization: TEST_ORG,
        maybeTarget: Option.none(),
        checks: [{ resourceType: "repository", maybeReach: Option.some("acme") }],
      };

      const baseCredentials: CredentialOperations<string> = {
        system: TEST_SYSTEM,
        refusals: {},
        maybeConnectionKey: () => Option.some(TEST_KEY),
        tokenOf: parseTokenBlob,
        secretsOf: (token) => [token],
        refresh: () => Effect.fail(signInExpired),
        end: () => Effect.void,
      };

      // 1. Fast path: zero DO lock calls!
      const fast = await runtime.openCurrent({ credentials: baseCredentials, query });
      expect(isRefused(fast)).toBe(false);
      if (!isRefused(fast)) {
        expect(fast.opened.token).toBe("tok-fresh-worker");
      }
      expect(acquireCalls).toBe(0);
      expect(releaseCalls).toBe(0);

      // 2. Expiring credential: single-flight refresh with concurrent waiter over SQL + DO.
      const expiringSealed = await sealTestBlob(TEST_ORG, "tok-expiring-worker");
      await runtime.secretsStore.reseal({
        connection: TEST_CONNECTION,
        was: freshSealed.sealed,
        sealed: expiringSealed.sealed,
        keyVersion: expiringSealed.keyVersion,
        maybeExpiresAt: Option.some(nowMs + 5_000),
        refreshable: true,
      });

      let refreshCalls = 0;
      const refreshStarted = Promise.withResolvers<void>();
      const allowRefreshFinish = Promise.withResolvers<void>();
      const waiterEnteredSleep = Promise.withResolvers<void>();
      const allowWaiterResume = Promise.withResolvers<void>();

      const refreshingCredentials: CredentialOperations<string> = {
        ...baseCredentials,
        refresh: () =>
          Effect.promise(async () => {
            refreshCalls += 1;
            refreshStarted.resolve();
            await allowRefreshFinish.promise;
            return {
              blob: JSON.stringify({ token: "tok-renewed-worker" }),
              maybeExpiresAt: Option.some(nowMs + 3_600_000),
              refreshable: true,
            };
          }),
      };

      const coordinatedTiming: RefreshTiming = {
        now: () => nowMs,
        sleep: async () => {
          waiterEnteredSleep.resolve();
          await allowWaiterResume.promise;
        },
        waitMs: 1,
        maxWaits: 3,
        leaseMs: REFRESH_LEASE_MS,
      };

      const openInput = {
        secretsStore: runtime.secretsStore,
        refreshLock: runtime.refreshLock,
        credentials: refreshingCredentials,
        connection: TEST_CONNECTION,
        read: () => runtime.secretsStore.readAllowed(query),
      };

      const p1 = openCurrent(openInput, coordinatedTiming);
      await refreshStarted.promise;
      const p2 = openCurrent(openInput, coordinatedTiming);
      await waiterEnteredSleep.promise;

      allowRefreshFinish.resolve();
      const r1 = await p1;
      allowWaiterResume.resolve();
      const r2 = await p2;

      expect(isRefused(r1)).toBe(false);
      expect(isRefused(r2)).toBe(false);
      if (!isRefused(r1) && !isRefused(r2)) {
        expect(r1.opened.token).toBe("tok-renewed-worker");
        expect(r2.opened.token).toBe("tok-renewed-worker");
      }
      expect(refreshCalls).toBe(1);
      expect(acquireCalls).toBe(2);
      expect(releaseCalls).toBe(1);

      // 3. withToken scrubs leaked secrets and marks sign_in_expired via SQL CAS on SignInExpired.
      const leaked = await runtime.withToken({
        mode: { kind: "external", credentials: baseCredentials },
        query,
        doing: "reading",
        runLocal: () => Effect.succeed("unused"),
        runExternal: ({ token }) => Effect.succeed(`secret:${token}`),
        finish: (answer) => ({ answer, validator: v.string() }),
      });
      expect(leaked).toEqual(refusedBecause("reading gave an answer that can't be returned"));

      const okAnswer = await withToken(
        {
          mode: { kind: "external", credentials: baseCredentials },
          secretsStore: runtime.secretsStore,
          refreshLock: runtime.refreshLock,
          query,
          doing: "reading",
          runLocal: () => Effect.succeed("unused"),
          runExternal: ({ reach }) => Effect.succeed(`ok:${reach.join(",")}`),
          finish: (answer) => ({ answer, validator: v.string() }),
        },
        timing,
      );
      expect(okAnswer).toBe("ok:acme");

      const expired = await runtime.withToken({
        mode: { kind: "external", credentials: baseCredentials },
        query,
        doing: "reading",
        runLocal: () => Effect.succeed("unused"),
        runExternal: () => Effect.fail(signInExpired),
        finish: (answer) => ({ answer, validator: v.string() }),
      });
      expect(expired).toEqual(refusedBecause("reading failed: the account's sign-in is no longer accepted; sign in again"));
      const expiredRow = Schema.decodeUnknownSync(RawSignInExpiredSchema)(
        sqlite.prepare("SELECT sign_in_expired, sealed FROM connector_connections WHERE connection = ?").get(TEST_CONNECTION),
      );
      expect(expiredRow.sign_in_expired).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});

describe("createWorkerPasskeySignerClient", () => {
  test("encodes v1 payload, invokes signRequest, validates 64-byte signature, and reports isConfigured", async () => {
    const signedBytes = new Uint8Array(new ArrayBuffer(40));
    for (let index = 0; index < signedBytes.length; index += 1) {
      signedBytes[index] = (index * 7 + 3) & 0xff;
    }
    const rawSignature = new Uint8Array(new ArrayBuffer(RAW_P256_SIGNATURE_BYTES));
    for (let index = 0; index < rawSignature.length; index += 1) {
      rawSignature[index] = (index * 11 + 5) & 0xff;
    }

    const endpoint = "https://11111111-1111-4111-8111-111111111111.org.jive.sh";
    const capturedSigningInputs: Array<PasskeySignRequestSigningInput> = [];
    const capturedRequests: Array<{ readonly url: string; readonly headers: Headers; readonly body: string }> = [];

    const client = createWorkerPasskeySignerClient({
      connector: "npm",
      connection: TEST_CONNECTION,
      createRequestId: () => "req-passkey-1",
      resolveEndpoint: (organization) => (organization === TEST_ORG ? Option.some(endpoint) : Option.none()),
      signRequest: (input) => {
        capturedSigningInputs.push(input);
        return {
          "X-Jive-Auth-Version": "1",
          "X-Jive-Auth-Scheme": "hmac-sha256",
          "X-Jive-Signature": "sig-header-value",
        };
      },
      isConfigured: async (organization) => organization === TEST_ORG,
      fetch: async (url, init) => {
        const headers = Option.match(Option.fromUndefinedOr(init.headers), {
          onNone: () => new Headers(),
          onSome: (rawHeaders) => new Headers(rawHeaders),
        });
        const body = Option.match(Option.fromNullishOr(init.body), {
          onNone: () => "",
          onSome: (rawBody) => (typeof rawBody === "string" ? rawBody : ""),
        });
        capturedRequests.push({ url, headers, body });
        return new Response(
          JSON.stringify({
            status: "signed",
            credentialId: "cred-abc-123",
            signatureBase64Url: encodeBase64Url(rawSignature),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    expect(await client.isConfigured(TEST_ORG)).toBe(true);
    expect(await client.isConfigured(OTHER_ORG)).toBe(false);

    const result = await Effect.runPromise(
      client.sign({
        organization: TEST_ORG,
        rpId: "www.npmjs.com",
        maybeCredentialId: Option.some("cred-requested"),
        signedBytes: signedBytes.buffer,
      }),
    );

    expect(result.credentialId).toBe("cred-abc-123");
    expect(result.signature.byteLength).toBe(RAW_P256_SIGNATURE_BYTES);
    expect([...new Uint8Array(result.signature)]).toEqual([...rawSignature]);

    expect(capturedSigningInputs).toHaveLength(1);
    expect(capturedRequests).toHaveLength(1);
    const maybeCaptured = Option.fromUndefinedOr(capturedRequests[0]);
    expect(Option.isSome(maybeCaptured)).toBe(true);
    if (Option.isSome(maybeCaptured)) {
      const sent = maybeCaptured.value;
      expect(sent.url).toBe(`https://11111111-1111-4111-8111-111111111111.org.jive.sh${PASSKEY_SIGN_CALLBACK_PATH}`);
      expect(Option.fromNullOr(sent.headers.get("x-jive-auth-version"))).toEqual(Option.some("1"));
      expect(Option.fromNullOr(sent.headers.get("x-jive-signature"))).toEqual(Option.some("sig-header-value"));
      expect(Option.fromNullOr(sent.headers.get("content-type"))).toEqual(Option.some("application/json"));
      const parsedBody: unknown = JSON.parse(sent.body);
      expectEqual(parsedBody, {
        version: PASSKEY_SIGN_PROTOCOL_VERSION,
        requestId: "req-passkey-1",
        connector: "npm",
        organization: TEST_ORG,
        rpId: "www.npmjs.com",
        connection: TEST_CONNECTION,
        credentialId: "cred-requested",
        signedBytesBase64Url: encodeBase64Url(signedBytes),
      });
    }
  });

  test("omits optional connection and credentialId when absent", async () => {
    const signedBytes = Uint8Array.from([1, 2, 3, 4]);
    const rawSignature = new Uint8Array(RAW_P256_SIGNATURE_BYTES).fill(0x2a);
    let capturedBody = "";

    const client = createWorkerPasskeySignerClient({
      connector: "npm",
      createRequestId: () => "req-passkey-2",
      resolveEndpoint: () => Option.some(`https://org.jive.sh${PASSKEY_SIGN_CALLBACK_PATH}`),
      signRequest: () => ({ "X-Jive-Signature": "ok" }),
      isConfigured: () => true,
      fetch: async (_url, init) => {
        capturedBody = Option.match(Option.fromNullishOr(init.body), {
          onNone: () => "",
          onSome: (rawBody) => (typeof rawBody === "string" ? rawBody : ""),
        });
        return new Response(
          JSON.stringify({
            status: "signed",
            credentialId: "cred-default",
            signatureBase64Url: encodeBase64Url(rawSignature),
          }),
          { status: 200 },
        );
      },
    });

    const signed = await Effect.runPromise(
      client.sign({
        organization: TEST_ORG,
        rpId: "www.npmjs.com",
        maybeCredentialId: Option.none(),
        signedBytes: signedBytes.buffer,
      }),
    );
    expect(signed.credentialId).toBe("cred-default");
    const parsedBody: unknown = JSON.parse(capturedBody);
    expectEqual(parsedBody, {
      version: PASSKEY_SIGN_PROTOCOL_VERSION,
      requestId: "req-passkey-2",
      connector: "npm",
      organization: TEST_ORG,
      rpId: "www.npmjs.com",
      signedBytesBase64Url: encodeBase64Url(signedBytes),
    });
  });

  test("maps refused response, non-64-byte signature, HTTP 500, malformed JSON, and network error to SystemFailure without leaking secrets", async () => {
    const signedBytes = Uint8Array.from([9, 8, 7, 6]);
    const makeClient = (responder: () => Promise<Response>) =>
      createWorkerPasskeySignerClient({
        connector: "npm",
        resolveEndpoint: () => Option.some("https://org.jive.sh"),
        signRequest: () => ({ "X-Jive-Signature": "top-secret-hmac-sig" }),
        isConfigured: () => true,
        fetch: () => responder(),
      });

    // 1. Explicit refusal from org server.
    const refusedClient = makeClient(async () => new Response(JSON.stringify({ status: "refused", reason: "rpId not approved" }), { status: 200 }));
    const refusedResult = await Effect.runPromise(
      Effect.result(
        refusedClient.sign({
          organization: TEST_ORG,
          rpId: "evil.example",
          maybeCredentialId: Option.none(),
          signedBytes: signedBytes.buffer,
        }),
      ),
    );
    expect(Result.isFailure(refusedResult)).toBe(true);
    if (Result.isFailure(refusedResult)) {
      expect(refusedResult.failure._tag).toBe("SystemFailure");
      expect(refusedResult.failure.message).toContain("rpId not approved");
    }

    // 2. Non-64-byte signature rejected (32, 63, 65 bytes, and invalid base64url).
    for (const badSig of [
      encodeBase64Url(new Uint8Array(32).fill(1)),
      encodeBase64Url(new Uint8Array(63).fill(1)),
      encodeBase64Url(new Uint8Array(65).fill(1)),
      "not+valid/base64url==",
    ]) {
      const badSigClient = makeClient(
        async () => new Response(JSON.stringify({ status: "signed", credentialId: "cred-1", signatureBase64Url: badSig }), { status: 200 }),
      );
      const badSigResult = await Effect.runPromise(
        Effect.result(
          badSigClient.sign({
            organization: TEST_ORG,
            rpId: "www.npmjs.com",
            maybeCredentialId: Option.none(),
            signedBytes: signedBytes.buffer,
          }),
        ),
      );
      expect(Result.isFailure(badSigResult)).toBe(true);
      if (Result.isFailure(badSigResult)) {
        expect(badSigResult.failure._tag).toBe("SystemFailure");
        expect(badSigResult.failure.message).toContain("64-byte P-256 signature");
      }
    }

    // 3. HTTP 500 with private upstream body MUST NOT leak body or auth header.
    const serverErrorClient = makeClient(async () => new Response("INTERNAL_PRIVATE_SECRET_KEY=sk_live_never_leak", { status: 500 }));
    const serverErrorResult = await Effect.runPromise(
      Effect.result(
        serverErrorClient.sign({
          organization: TEST_ORG,
          rpId: "www.npmjs.com",
          maybeCredentialId: Option.none(),
          signedBytes: signedBytes.buffer,
        }),
      ),
    );
    expect(Result.isFailure(serverErrorResult)).toBe(true);
    if (Result.isFailure(serverErrorResult)) {
      expect(serverErrorResult.failure._tag).toBe("SystemFailure");
      expect(serverErrorResult.failure.message).toContain("HTTP 500");
      expect(serverErrorResult.failure.message).not.toContain("sk_live_never_leak");
      expect(serverErrorResult.failure.message).not.toContain("top-secret-hmac-sig");
    }

    // 4. Malformed JSON rejected cleanly.
    const badJsonClient = makeClient(async () => new Response("{not-json-sk_secret", { status: 200 }));
    const badJsonResult = await Effect.runPromise(
      Effect.result(
        badJsonClient.sign({
          organization: TEST_ORG,
          rpId: "www.npmjs.com",
          maybeCredentialId: Option.none(),
          signedBytes: signedBytes.buffer,
        }),
      ),
    );
    expect(Result.isFailure(badJsonResult)).toBe(true);
    if (Result.isFailure(badJsonResult)) {
      expect(badJsonResult.failure._tag).toBe("SystemFailure");
      expect(badJsonResult.failure.message).not.toContain("sk_secret");
    }

    // 5. Network failure rejected cleanly without leaking raw exception message.
    const networkClient = makeClient(() => Promise.reject(new Error("socket failed with secret=do_not_leak")));
    const networkResult = await Effect.runPromise(
      Effect.result(
        networkClient.sign({
          organization: TEST_ORG,
          rpId: "www.npmjs.com",
          maybeCredentialId: Option.none(),
          signedBytes: signedBytes.buffer,
        }),
      ),
    );
    expect(Result.isFailure(networkResult)).toBe(true);
    if (Result.isFailure(networkResult)) {
      expect(networkResult.failure._tag).toBe("SystemFailure");
      expect(networkResult.failure.message).not.toContain("do_not_leak");
    }

    // 6. Non-HTTPS endpoint rejected by default.
    const httpClient = createWorkerPasskeySignerClient({
      connector: "npm",
      resolveEndpoint: () => Option.some("http://org.jive.sh"),
      signRequest: () => ({}),
      isConfigured: () => true,
      fetch: async () => new Response("{}", { status: 200 }),
    });
    const httpResult = await Effect.runPromise(
      Effect.result(
        httpClient.sign({
          organization: TEST_ORG,
          rpId: "www.npmjs.com",
          maybeCredentialId: Option.none(),
          signedBytes: signedBytes.buffer,
        }),
      ),
    );
    expect(Result.isFailure(httpResult)).toBe(true);
    if (Result.isFailure(httpResult)) {
      expect(httpResult.failure.message).toContain("endpoint URL is invalid");
    }

    // 7. decodeBase64Url rejects non-canonical padding/bits.
    expect(decodeBase64Url("AA==")).toEqual(Option.none());
    expect(decodeBase64Url("AB")).toEqual(Option.none());
  });
});
