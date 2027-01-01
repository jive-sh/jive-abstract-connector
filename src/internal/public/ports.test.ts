import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Effect, Option, Result, Schema } from "effect";
import { isRefused, refusedBecause } from "./answers";
import {
  bindingOf,
  canonicalReach,
  NO_CONNECTION,
  openCurrent,
  REFRESH_BEFORE_MS,
  REFRESH_LEASE_MS,
  refusalOf,
  resolvedMethodOf,
  withToken,
  type CredentialOperations,
  type RefreshTiming,
} from "./core-engine";
import {
  MAX_CONNECTION_METADATA_BYTES,
  validateConnectionMetadata,
  type ConnectionSecretsStore,
  type RefreshLockCoordinator,
  type StoredConnectionRow,
} from "./ports";
import { sealCredential } from "./sealing";
import { signInExpired } from "./system";

const TEST_KEY = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
const TEST_SYSTEM = "sample-system";
const TEST_ORG = "acme-org";
const TEST_CONNECTION = "conn-1";

async function sealTestBlob(organization: string, token: string): Promise<{ readonly sealed: string; readonly keyVersion: number }> {
  const sealed = await sealCredential(Option.some(TEST_KEY), JSON.stringify({ token }), bindingOf(organization, TEST_SYSTEM));
  if (typeof sealed === "string") throw new Error(`unexpected sealing failure: ${sealed}`);
  return sealed;
}

function createInMemoryPorts() {
  const rows = new Map<string, StoredConnectionRow>();
  const locks = new Map<string, { readonly sealed: string; readonly lockedUntil: number }>();
  const stats = {
    acquireCount: 0,
    releaseCount: 0,
    resealCount: 0,
    expireSignInCount: 0,
  };

  const secretsStore: ConnectionSecretsStore = {
    readAllowed: async (query) => {
      const maybeRow = Option.fromUndefinedOr(rows.get(query.connection));
      if (Option.isNone(maybeRow) || maybeRow.value.organization !== query.organization) {
        return refusedBecause(NO_CONNECTION);
      }
      const row = maybeRow.value;
      return {
        status: "allowed",
        connection: {
          organization: row.organization,
          sealed: row.sealed,
          keyVersion: row.keyVersion,
          maybeExpiresAt: row.maybeExpiresAt,
          refreshable: row.refreshable,
          shared: row.shared,
        },
        reach: row.reach,
      };
    },
    reseal: async (input) => {
      stats.resealCount += 1;
      const maybeRow = Option.fromUndefinedOr(rows.get(input.connection));
      if (Option.isNone(maybeRow) || maybeRow.value.sealed !== input.was) return "gone";
      rows.set(input.connection, {
        ...maybeRow.value,
        sealed: input.sealed,
        keyVersion: input.keyVersion,
        maybeExpiresAt: input.maybeExpiresAt,
        refreshable: input.refreshable,
        signInExpired: false,
      });
      return "kept";
    },
    expireSignIn: async (input) => {
      stats.expireSignInCount += 1;
      const maybeRow = Option.fromUndefinedOr(rows.get(input.connection));
      if (Option.isSome(maybeRow) && maybeRow.value.sealed === input.was) {
        rows.set(input.connection, { ...maybeRow.value, signInExpired: true });
      }
    },
  };

  const refreshLock: RefreshLockCoordinator = {
    acquire: async (input) => {
      stats.acquireCount += 1;
      const maybeRow = Option.fromUndefinedOr(rows.get(input.connection));
      if (Option.isNone(maybeRow) || maybeRow.value.sealed !== input.sealed) return "waiting";
      const maybeLock = Option.fromUndefinedOr(locks.get(input.connection));
      if (Option.isSome(maybeLock) && maybeLock.value.lockedUntil > input.now) return "waiting";
      locks.set(input.connection, { sealed: input.sealed, lockedUntil: input.now + input.leaseMs });
      return "mine";
    },
    release: async (input) => {
      stats.releaseCount += 1;
      const maybeLock = Option.fromUndefinedOr(locks.get(input.connection));
      if (Option.isSome(maybeLock) && maybeLock.value.sealed === input.sealed) {
        locks.delete(input.connection);
      }
    },
  };

  return { rows, locks, stats, secretsStore, refreshLock };
}

function makeRow(input: {
  readonly sealed: string;
  readonly keyVersion: number;
  readonly maybeExpiresAt: Option.Option<number>;
  readonly refreshable: boolean;
}): StoredConnectionRow {
  return {
    connection: TEST_CONNECTION,
    organization: TEST_ORG,
    system: TEST_SYSTEM,
    account: { id: "acct-1", name: "Acme Account" },
    maybeMethod: Option.none(),
    reach: ["acme"],
    sealed: input.sealed,
    keyVersion: input.keyVersion,
    maybeExpiresAt: input.maybeExpiresAt,
    refreshable: input.refreshable,
    shared: false,
    connectedAt: 1_000,
    maybeResources: Option.none(),
    signInExpired: false,
    metadata: { region: "us-east-1" },
  };
}

const TokenBlob = Schema.fromJsonString(Schema.Struct({ token: Schema.String }));
const parseTokenBlob = (blob: string): string => Schema.decodeUnknownSync(TokenBlob)(blob).token;

describe("validateConnectionMetadata", () => {
  test("accepts empty and nested plain JSON objects", () => {
    const empty = validateConnectionMetadata({});
    expect(Result.isSuccess(empty)).toBe(true);
    const nested = validateConnectionMetadata({
      region: "us-east-1",
      accountId: "acct_123",
      retries: 3,
      enabled: true,
      tags: ["alpha", 2, false, { deep: "ok" }],
      passkey: { rpId: "example.com" },
    });
    expect(Result.isSuccess(nested)).toBe(true);
  });

  test("enforces the exact 4096 UTF-8 byte boundary including multi-byte characters", () => {
    const overhead = new TextEncoder().encode(JSON.stringify({ data: "" })).byteLength;
    const exactFit = validateConnectionMetadata({ data: "a".repeat(MAX_CONNECTION_METADATA_BYTES - overhead) });
    expect(Result.isSuccess(exactFit)).toBe(true);

    const oneByteOver = validateConnectionMetadata({ data: "a".repeat(MAX_CONNECTION_METADATA_BYTES - overhead + 1) });
    expect(Result.isFailure(oneByteOver)).toBe(true);
    if (Result.isFailure(oneByteOver)) {
      expect(oneByteOver.failure).toContain(`${MAX_CONNECTION_METADATA_BYTES} bytes`);
    }

    // Two-byte UTF-8 character: fewer than 4096 JS code units, but > 4096 UTF-8 bytes when serialized.
    const multiByteOver = validateConnectionMetadata({ data: "\u00e9".repeat(2044) });
    expect(Result.isFailure(multiByteOver)).toBe(true);
  });

  test("rejects Uint8Array and ArrayBuffer at top level or nested", () => {
    const cases: ReadonlyArray<unknown> = [
      new Uint8Array([1, 2, 3]),
      new ArrayBuffer(8),
      { raw: new Uint8Array([4, 5]) },
      { nested: { buffer: new ArrayBuffer(4) } },
      { list: ["ok", new Uint8Array([9])] },
    ];
    for (const candidate of cases) {
      const checked = validateConnectionMetadata(candidate);
      expect(Result.isFailure(checked)).toBe(true);
      if (Result.isFailure(checked)) {
        expect(checked.failure).toContain("binary data");
      }
    }
  });

  test("rejects non-plain objects, primitives, non-finite numbers, and circular references", () => {
    class CustomBox {
      readonly value = "x";
    }
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic["self"] = cyclic;

    const invalidCases: ReadonlyArray<unknown> = [
      "text",
      42,
      true,
      ["array"],
      new CustomBox(),
      { nested: new CustomBox() },
      { n: Number.NaN },
      { n: Number.POSITIVE_INFINITY },
      { fn: () => "no" },
      cyclic,
    ];
    for (const candidate of invalidCases) {
      expect(Result.isFailure(validateConnectionMetadata(candidate))).toBe(true);
    }
  });

  test("rejects leaked credential secrets in keys or nested string values via carries", () => {
    const secrets = ["gho_top_secret_token", ""];
    expect(Result.isSuccess(validateConnectionMetadata({ region: "us-west-2" }, secrets))).toBe(true);

    const leakedCases: ReadonlyArray<unknown> = [
      { note: "token=gho_top_secret_token" },
      { nested: { items: ["safe", "prefix-gho_top_secret_token-suffix"] } },
      { ["key-gho_top_secret_token"]: "safe" },
    ];
    for (const candidate of leakedCases) {
      const checked = validateConnectionMetadata(candidate, secrets);
      expect(Result.isFailure(checked)).toBe(true);
      if (Result.isFailure(checked)) {
        expect(checked.failure).toContain("credential secrets");
      }
    }
  });
});

describe("core-engine reach and method helpers", () => {
  test("canonicalReach lowercases names, allows wildcard alone, and rejects malformed reach", () => {
    expect(canonicalReach(["Acme", "Beta"])).toEqual(Option.some(["acme", "beta"]));
    expect(canonicalReach(["*"])).toEqual(Option.some(["*"]));
    expect(canonicalReach([])).toEqual(Option.none());
    expect(canonicalReach(["*", "acme"])).toEqual(Option.none());
    expect(canonicalReach([" acme "])).toEqual(Option.none());
  });

  test("resolvedMethodOf validates single and multi-option declarations", () => {
    expect(resolvedMethodOf("github", [], Option.none())).toEqual(Option.none());
    expect(resolvedMethodOf("github", [], Option.some("default"))).toEqual(Option.none());
    expect(isRefused(resolvedMethodOf("github", [], Option.some("app")))).toBe(true);
    expect(resolvedMethodOf("github", ["oauth"], Option.none())).toEqual(Option.some("oauth"));
    expect(resolvedMethodOf("github", ["oauth", "app"], Option.some("app"))).toEqual(Option.some("app"));
    expect(isRefused(resolvedMethodOf("github", ["oauth", "app"], Option.none()))).toBe(true);
  });
});

describe("openCurrent and refusalOf over in-memory ports", () => {
  test("fast-path read opens a lasting or non-expiring credential with 0 lock acquisitions", async () => {
    const ports = createInMemoryPorts();
    const nowMs = 1_000_000;
    const sealed = await sealTestBlob(TEST_ORG, "tok-fresh");
    ports.rows.set(TEST_CONNECTION, makeRow({ ...sealed, maybeExpiresAt: Option.some(nowMs + REFRESH_BEFORE_MS + 10_000), refreshable: true }));

    let refreshCalls = 0;
    const credentials: CredentialOperations<string> = {
      system: TEST_SYSTEM,
      refusals: {},
      maybeConnectionKey: () => Option.some(TEST_KEY),
      tokenOf: parseTokenBlob,
      secretsOf: (token) => [token],
      refresh: () => {
        refreshCalls += 1;
        return Effect.succeed({ blob: JSON.stringify({ token: "unexpected" }), maybeExpiresAt: Option.none(), refreshable: false });
      },
      end: () => Effect.void,
    };
    const timing: RefreshTiming = {
      now: () => nowMs,
      sleep: async () => {},
      waitMs: 1,
      maxWaits: 3,
      leaseMs: REFRESH_LEASE_MS,
    };

    const opened = await openCurrent(
      {
        secretsStore: ports.secretsStore,
        refreshLock: ports.refreshLock,
        credentials,
        connection: TEST_CONNECTION,
        read: () => ports.secretsStore.readAllowed({ connection: TEST_CONNECTION, organization: TEST_ORG, maybeTarget: Option.none(), checks: [] }),
      },
      timing,
    );
    expect(isRefused(opened)).toBe(false);
    if (!isRefused(opened)) {
      expect(opened.opened.token).toBe("tok-fresh");
      expect(opened.allowed.reach).toEqual(["acme"]);
    }
    expect(ports.stats.acquireCount).toBe(0);
    expect(ports.stats.releaseCount).toBe(0);
    expect(refreshCalls).toBe(0);
  });

  test("single-flight refresh lock refreshes once, reseals via CAS, and unblocks concurrent waiter", async () => {
    const ports = createInMemoryPorts();
    const nowMs = 1_000_000;
    const sealed = await sealTestBlob(TEST_ORG, "tok-expiring");
    ports.rows.set(TEST_CONNECTION, makeRow({ ...sealed, maybeExpiresAt: Option.some(nowMs + 10_000), refreshable: true }));

    let refreshCalls = 0;
    const refreshStarted = Promise.withResolvers<void>();
    const allowRefreshFinish = Promise.withResolvers<void>();
    const waiterEnteredSleep = Promise.withResolvers<void>();
    const allowWaiterResume = Promise.withResolvers<void>();

    const credentials: CredentialOperations<string> = {
      system: TEST_SYSTEM,
      refusals: {},
      maybeConnectionKey: () => Option.some(TEST_KEY),
      tokenOf: parseTokenBlob,
      secretsOf: (token) => [token],
      refresh: () =>
        Effect.promise(async () => {
          refreshCalls += 1;
          refreshStarted.resolve();
          await allowRefreshFinish.promise;
          return {
            blob: JSON.stringify({ token: "tok-renewed" }),
            maybeExpiresAt: Option.some(nowMs + 3_600_000),
            refreshable: true,
          };
        }),
      end: () => Effect.void,
    };

    const timing: RefreshTiming = {
      now: () => nowMs,
      sleep: async () => {
        waiterEnteredSleep.resolve();
        await allowWaiterResume.promise;
      },
      waitMs: 1,
      maxWaits: 3,
      leaseMs: REFRESH_LEASE_MS,
    };

    const read = () => ports.secretsStore.readAllowed({ connection: TEST_CONNECTION, organization: TEST_ORG, maybeTarget: Option.none(), checks: [] });
    const openInput = { secretsStore: ports.secretsStore, refreshLock: ports.refreshLock, credentials, connection: TEST_CONNECTION, read };
    const firstPromise = openCurrent(openInput, timing);
    await refreshStarted.promise;

    const secondPromise = openCurrent(openInput, timing);
    await waiterEnteredSleep.promise;

    allowRefreshFinish.resolve();
    const first = await firstPromise;
    allowWaiterResume.resolve();
    const second = await secondPromise;

    expect(isRefused(first)).toBe(false);
    expect(isRefused(second)).toBe(false);
    if (!isRefused(first) && !isRefused(second)) {
      expect(first.opened.token).toBe("tok-renewed");
      expect(second.opened.token).toBe("tok-renewed");
    }
    expect(refreshCalls).toBe(1);
    expect(ports.stats.acquireCount).toBe(2);
    expect(ports.stats.resealCount).toBe(1);
    expect(ports.stats.releaseCount).toBe(1);
    expect(ports.locks.size).toBe(0);
  });

  test("revokes orphaned renewed token and releases lock when CAS reseal loses to a concurrent replacement", async () => {
    const ports = createInMemoryPorts();
    const nowMs = 1_000_000;
    const initialSealed = await sealTestBlob(TEST_ORG, "tok-old");
    const replacementSealed = await sealTestBlob(TEST_ORG, "tok-replacement");
    ports.rows.set(TEST_CONNECTION, makeRow({ ...initialSealed, maybeExpiresAt: Option.some(nowMs + 5_000), refreshable: true }));

    const endedTokens: Array<string> = [];
    const credentials: CredentialOperations<string> = {
      system: TEST_SYSTEM,
      refusals: {},
      maybeConnectionKey: () => Option.some(TEST_KEY),
      tokenOf: parseTokenBlob,
      secretsOf: (token) => [token],
      refresh: () =>
        Effect.promise(async () => {
          // Concurrent reconnect replaces the stored ciphertext before reseal runs.
          ports.rows.set(TEST_CONNECTION, makeRow({ ...replacementSealed, maybeExpiresAt: Option.some(nowMs + 3_600_000), refreshable: true }));
          return {
            blob: JSON.stringify({ token: "tok-orphaned" }),
            maybeExpiresAt: Option.some(nowMs + 3_600_000),
            refreshable: true,
          };
        }),
      end: ({ token }) =>
        Effect.sync(() => {
          endedTokens.push(token);
        }),
    };

    const timing: RefreshTiming = {
      now: () => nowMs,
      sleep: async () => {},
      waitMs: 1,
      maxWaits: 3,
      leaseMs: REFRESH_LEASE_MS,
    };

    const result = await openCurrent(
      {
        secretsStore: ports.secretsStore,
        refreshLock: ports.refreshLock,
        credentials,
        connection: TEST_CONNECTION,
        read: () => ports.secretsStore.readAllowed({ connection: TEST_CONNECTION, organization: TEST_ORG, maybeTarget: Option.none(), checks: [] }),
      },
      timing,
    );

    expect(result).toEqual(refusedBecause("the connection was replaced or ended while its credential was refreshed"));
    expect(endedTokens).toEqual(["tok-orphaned"]);
    expect(ports.stats.releaseCount).toBe(1);
    expect(ports.locks.size).toBe(0);
    expect(Option.map(Option.fromUndefinedOr(ports.rows.get(TEST_CONNECTION)), (row) => row.sealed)).toEqual(Option.some(replacementSealed.sealed));
  });

  test("refusalOf marks signInExpired via CAS only when ciphertext still matches and signInExpired is true", async () => {
    const ports = createInMemoryPorts();
    const sealedOne = await sealTestBlob(TEST_ORG, "tok-one");
    const sealedTwo = await sealTestBlob(TEST_ORG, "tok-two");
    ports.rows.set(TEST_CONNECTION, makeRow({ ...sealedOne, maybeExpiresAt: Option.none(), refreshable: false }));

    const nonExpiredRefusal = refusedBecause("rate limited");
    const nonExpiredRun = { ok: false as const, refusal: nonExpiredRefusal, signInExpired: false };
    expect(await refusalOf(ports.secretsStore, TEST_CONNECTION, sealedOne, nonExpiredRun)).toEqual(nonExpiredRefusal);
    expect(ports.stats.expireSignInCount).toBe(0);
    expect(Option.map(Option.fromUndefinedOr(ports.rows.get(TEST_CONNECTION)), (row) => row.signInExpired)).toEqual(Option.some(false));

    const expiredRefusal = refusedBecause("sign-in expired");
    const expiredRun = { ok: false as const, refusal: expiredRefusal, signInExpired: true };
    expect(await refusalOf(ports.secretsStore, TEST_CONNECTION, sealedOne, expiredRun)).toEqual(expiredRefusal);
    expect(ports.stats.expireSignInCount).toBe(1);
    expect(Option.map(Option.fromUndefinedOr(ports.rows.get(TEST_CONNECTION)), (row) => row.signInExpired)).toEqual(Option.some(true));

    // Rotate to a new credential and verify a stale `was` refusal does not expire it.
    ports.rows.set(TEST_CONNECTION, makeRow({ ...sealedTwo, maybeExpiresAt: Option.none(), refreshable: false }));
    await refusalOf(ports.secretsStore, TEST_CONNECTION, sealedOne, expiredRun);
    expect(Option.map(Option.fromUndefinedOr(ports.rows.get(TEST_CONNECTION)), (row) => row.signInExpired)).toEqual(Option.some(false));
  });

  test("openCurrent marks signInExpired via CAS and releases lock when refresh fails with SignInExpired", async () => {
    const ports = createInMemoryPorts();
    const nowMs = 1_000_000;
    const sealed = await sealTestBlob(TEST_ORG, "tok-revoked");
    ports.rows.set(TEST_CONNECTION, makeRow({ ...sealed, maybeExpiresAt: Option.some(nowMs + 5_000), refreshable: true }));

    const credentials: CredentialOperations<string> = {
      system: TEST_SYSTEM,
      refusals: {},
      maybeConnectionKey: () => Option.some(TEST_KEY),
      tokenOf: parseTokenBlob,
      secretsOf: (token) => [token],
      refresh: () => Effect.fail(signInExpired),
      end: () => Effect.void,
    };
    const timing: RefreshTiming = {
      now: () => nowMs,
      sleep: async () => {},
      waitMs: 1,
      maxWaits: 3,
      leaseMs: REFRESH_LEASE_MS,
    };

    const result = await openCurrent(
      {
        secretsStore: ports.secretsStore,
        refreshLock: ports.refreshLock,
        credentials,
        connection: TEST_CONNECTION,
        read: () => ports.secretsStore.readAllowed({ connection: TEST_CONNECTION, organization: TEST_ORG, maybeTarget: Option.none(), checks: [] }),
      },
      timing,
    );

    expect(result).toEqual(refusedBecause("refreshing the sign-in failed: the account's sign-in is no longer accepted; sign in again"));
    expect(ports.stats.expireSignInCount).toBe(1);
    expect(ports.stats.releaseCount).toBe(1);
    expect(ports.locks.size).toBe(0);
    expect(Option.map(Option.fromUndefinedOr(ports.rows.get(TEST_CONNECTION)), (row) => row.signInExpired)).toEqual(Option.some(true));
  });

  test("withToken scrubs leaked secrets and marks SignInExpired via CAS on failure", async () => {
    const ports = createInMemoryPorts();
    const nowMs = 1_000_000;
    const sealed = await sealTestBlob(TEST_ORG, "secret-token-value");
    ports.rows.set(TEST_CONNECTION, makeRow({ ...sealed, maybeExpiresAt: Option.none(), refreshable: false }));

    const credentials: CredentialOperations<string> = {
      system: TEST_SYSTEM,
      refusals: {},
      maybeConnectionKey: () => Option.some(TEST_KEY),
      tokenOf: parseTokenBlob,
      secretsOf: (token) => [token],
      refresh: () => Effect.fail(signInExpired),
      end: () => Effect.void,
    };
    const timing: RefreshTiming = {
      now: () => nowMs,
      sleep: async () => {},
      waitMs: 1,
      maxWaits: 3,
      leaseMs: REFRESH_LEASE_MS,
    };
    const query = { connection: TEST_CONNECTION, organization: TEST_ORG, maybeTarget: Option.none(), checks: [] };

    const leaked = await withToken(
      {
        mode: { kind: "external", credentials },
        secretsStore: ports.secretsStore,
        refreshLock: ports.refreshLock,
        query,
        doing: "reading",
        runLocal: () => Effect.succeed("unused"),
        runExternal: ({ token }) => Effect.succeed(`leaked:${token}`),
        finish: (answer) => ({ answer, validator: v.string() }),
      },
      timing,
    );
    expect(leaked).toEqual(refusedBecause("reading gave an answer that can't be returned"));

    const expired = await withToken(
      {
        mode: { kind: "external", credentials },
        secretsStore: ports.secretsStore,
        refreshLock: ports.refreshLock,
        query,
        doing: "reading",
        runLocal: () => Effect.succeed("unused"),
        runExternal: () => Effect.fail(signInExpired),
        finish: (answer) => ({ answer, validator: v.string() }),
      },
      timing,
    );
    expect(expired).toEqual(refusedBecause("reading failed: the account's sign-in is no longer accepted; sign in again"));
    expect(Option.map(Option.fromUndefinedOr(ports.rows.get(TEST_CONNECTION)), (row) => row.signInExpired)).toEqual(Option.some(true));
  });
});
