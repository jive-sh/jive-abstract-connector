import { Option, Predicate, Schema } from "effect";
import type { AcquireRefreshLockInput, RefreshLockClaim, RefreshLockCoordinator, ReleaseRefreshLockInput } from "../ports";

/**
 * Single-flight OAuth refresh lock state machine, Durable Object handler, and Worker client adapter implementing
 * {@link RefreshLockCoordinator}. Zero `@cloudflare/workers-types` dependency and zero outbound network calls inside
 * the Durable Object: the stateless Worker performs `system.refresh` and SQL CAS reseal while holding a short lease.
 */

/** Storage key prefix used inside the Durable Object's key-value storage. */
export const REFRESH_LOCK_STORAGE_KEY = "refresh-lock-lease";

const REFRESH_LOCK_ACQUIRE_URL = "https://refresh-lock.internal/acquire";
const REFRESH_LOCK_RELEASE_URL = "https://refresh-lock.internal/release";

/** Minimal structural subset of Cloudflare Durable Object `state.storage` (zero `@cloudflare/workers-types` dependency). */
export interface DurableObjectKeyValueStorage {
  readonly get: (key: string) => Promise<unknown>;
  readonly put: (key: string, value: unknown) => Promise<void>;
  readonly delete: (key: string) => Promise<boolean>;
}

/** Persisted single-flight lease entry for one `(connection, sealed)` refresh turn. */
export interface RefreshLockLease {
  readonly sealed: string;
  readonly lockedUntil: number;
}

const RefreshLockLeaseSchema = Schema.Struct({
  sealed: Schema.String,
  lockedUntil: Schema.Number,
});

const AcquireRefreshLockInputSchema = Schema.Struct({
  connection: Schema.String,
  sealed: Schema.String,
  now: Schema.Number,
  leaseMs: Schema.Number,
});

const ReleaseRefreshLockInputSchema = Schema.Struct({
  connection: Schema.String,
  sealed: Schema.String,
});

const AcquireRefreshLockResponseSchema = Schema.Struct({
  claim: Schema.Literals(["mine", "waiting"]),
});

const decodeRefreshLockLease = Schema.decodeUnknownOption(RefreshLockLeaseSchema);
const decodeAcquireInput = Schema.decodeUnknownOption(AcquireRefreshLockInputSchema);
const decodeReleaseInput = Schema.decodeUnknownOption(ReleaseRefreshLockInputSchema);
const decodeAcquireResponse = Schema.decodeUnknownOption(AcquireRefreshLockResponseSchema);

/** Immutable snapshot of a single connection's refresh lease inside a Durable Object. */
export interface RefreshLockLeaseState {
  readonly maybeLease: Option.Option<RefreshLockLease>;
}

/** Outcome of evaluating {@link RefreshLockLeaseState.acquire}. */
export interface RefreshLockAcquireTransition {
  readonly claim: RefreshLockClaim;
  readonly state: RefreshLockLeaseState;
  readonly changed: boolean;
}

/** Outcome of evaluating {@link RefreshLockLeaseState.release}. */
export interface RefreshLockReleaseTransition {
  readonly state: RefreshLockLeaseState;
  readonly released: boolean;
}

/** Pure Durable Object lease state machine enforcing single-flight `(connection, sealed)` leases and CAS release. */
export const RefreshLockLeaseState = {
  empty: (): RefreshLockLeaseState => ({ maybeLease: Option.none() }),

  fromLease: (maybeLease: Option.Option<RefreshLockLease>): RefreshLockLeaseState => ({ maybeLease }),

  acquire: (state: RefreshLockLeaseState, input: Pick<AcquireRefreshLockInput, "sealed" | "now" | "leaseMs">): RefreshLockAcquireTransition => {
    const activeSameSealed = Option.exists(state.maybeLease, (lease) => lease.sealed === input.sealed && lease.lockedUntil > input.now);
    if (activeSameSealed) {
      return { claim: "waiting", state, changed: false };
    }
    const nextLease: RefreshLockLease = {
      sealed: input.sealed,
      lockedUntil: input.now + input.leaseMs,
    };
    return {
      claim: "mine",
      state: { maybeLease: Option.some(nextLease) },
      changed: true,
    };
  },

  release: (state: RefreshLockLeaseState, input: Pick<ReleaseRefreshLockInput, "sealed">): RefreshLockReleaseTransition => {
    if (Option.exists(state.maybeLease, (lease) => lease.sealed === input.sealed)) {
      return { state: { maybeLease: Option.none() }, released: true };
    }
    return { state, released: false };
  },
};

/** Direct RPC stub interface for a RefreshLock Durable Object. */
export interface DurableObjectRefreshLockStub {
  readonly acquire: (input: AcquireRefreshLockInput) => Promise<RefreshLockClaim>;
  readonly release: (input: ReleaseRefreshLockInput) => Promise<void>;
}

/** Fetch-based stub interface for a classic Durable Object stub. */
export interface DurableObjectFetchStub {
  readonly fetch: (request: Request) => Promise<Response>;
}

/** Supported Durable Object stub shapes accepted by {@link createWorkerRefreshLockCoordinator}. */
export type RefreshLockStub = DurableObjectRefreshLockStub | DurableObjectFetchStub;

/** Resolves the per-connection Durable Object stub for `connection`. */
export type RefreshLockStubResolver = (connection: string) => RefreshLockStub | Promise<RefreshLockStub>;

/** Durable Object handler exposing both direct RPC methods (`acquire`, `release`) and internal HTTP `fetch`. */
export interface DurableObjectRefreshLockHandler extends DurableObjectRefreshLockStub, DurableObjectFetchStub {}

const leaseStorageKey = (connection: string): string => `${REFRESH_LOCK_STORAGE_KEY}:${connection}`;

const jsonResponse = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * Wraps Durable Object key-value `storage` with the {@link RefreshLockLeaseState} single-flight lease machine.
 * Operations are serialized in FIFO order to preserve single-threaded Durable Object semantics in all environments.
 */
export function createDurableObjectRefreshLockHandler(storage: DurableObjectKeyValueStorage): DurableObjectRefreshLockHandler {
  let tail: Promise<void> = Promise.resolve();
  const ignore = (): void => {};
  const serialized = <A>(task: () => Promise<A>): Promise<A> => {
    const run = tail.then(task, task);
    tail = run.then(ignore, ignore);
    return run;
  };

  const acquire = (input: AcquireRefreshLockInput): Promise<RefreshLockClaim> =>
    serialized(async () => {
      const key = leaseStorageKey(input.connection);
      const raw = await storage.get(key);
      const maybeCurrent = decodeRefreshLockLease(raw);
      const transition = RefreshLockLeaseState.acquire(RefreshLockLeaseState.fromLease(maybeCurrent), {
        sealed: input.sealed,
        now: input.now,
        leaseMs: input.leaseMs,
      });
      if (transition.changed && Option.isSome(transition.state.maybeLease)) {
        await storage.put(key, transition.state.maybeLease.value);
      }
      return transition.claim;
    });

  const release = (input: ReleaseRefreshLockInput): Promise<void> =>
    serialized(async () => {
      const key = leaseStorageKey(input.connection);
      const raw = await storage.get(key);
      const maybeCurrent = decodeRefreshLockLease(raw);
      const transition = RefreshLockLeaseState.release(RefreshLockLeaseState.fromLease(maybeCurrent), {
        sealed: input.sealed,
      });
      if (transition.released) {
        await storage.delete(key);
      }
    });

  const fetchHandler = async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return jsonResponse({ error: "method not allowed" }, 405);
    const { pathname } = new URL(request.url);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "invalid json" }, 400);
    }
    if (pathname === "/acquire") {
      const maybeParsed = decodeAcquireInput(body);
      if (Option.isNone(maybeParsed)) return jsonResponse({ error: "invalid acquire payload" }, 400);
      const claim = await acquire(maybeParsed.value);
      return jsonResponse({ claim }, 200);
    }
    if (pathname === "/release") {
      const maybeParsed = decodeReleaseInput(body);
      if (Option.isNone(maybeParsed)) return jsonResponse({ error: "invalid release payload" }, 400);
      await release(maybeParsed.value);
      return jsonResponse({ status: "ok" }, 200);
    }
    return jsonResponse({ error: "not found" }, 404);
  };

  return { acquire, release, fetch: fetchHandler };
}

function isRpcStub(stub: RefreshLockStub): stub is DurableObjectRefreshLockStub {
  const hasAcquire = Predicate.hasProperty(stub, "acquire") && typeof stub.acquire === "function";
  const hasRelease = Predicate.hasProperty(stub, "release") && typeof stub.release === "function";
  return hasAcquire && hasRelease;
}

/**
 * Creates a Worker-side {@link RefreshLockCoordinator} delegating per-connection single-flight leases to the
 * RefreshLock Durable Object stub resolved by `stubResolver` (supporting both direct RPC and `fetch` stubs).
 */
export function createWorkerRefreshLockCoordinator(stubResolver: RefreshLockStubResolver): RefreshLockCoordinator {
  return {
    acquire: async (input) => {
      const stub = await stubResolver(input.connection);
      if (isRpcStub(stub)) {
        return await stub.acquire(input);
      }
      const response = await stub.fetch(
        new Request(REFRESH_LOCK_ACQUIRE_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }),
      );
      if (!response.ok) {
        throw new Error(`refresh lock acquire failed with HTTP ${response.status}`);
      }
      const raw: unknown = await response.json();
      const maybeDecoded = decodeAcquireResponse(raw);
      if (Option.isNone(maybeDecoded)) {
        throw new Error("refresh lock acquire returned an invalid response");
      }
      return maybeDecoded.value.claim;
    },

    release: async (input) => {
      const stub = await stubResolver(input.connection);
      if (isRpcStub(stub)) {
        await stub.release(input);
        return;
      }
      const response = await stub.fetch(
        new Request(REFRESH_LOCK_RELEASE_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(input),
        }),
      );
      if (!response.ok) {
        throw new Error(`refresh lock release failed with HTTP ${response.status}`);
      }
    },
  };
}
