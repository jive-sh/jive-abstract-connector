import {
  actionGeneric, defineSchema, defineTable, internalMutationGeneric, makeFunctionReference, queryGeneric,
  type ActionBuilder, type DataModelFromSchemaDefinition, type FunctionReference, type GenericMutationCtx,
  type MutationBuilder, type QueryBuilder,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { open, seal } from "./sealing";
import type { SystemCtx } from "./system";
import { resourceTypeRef, type ResourceTypeRef } from "jive-abstract-resource-provider";

const refused = v.object({ status: v.literal("refused"), reason: v.string() });
const pending = v.object({ status: v.literal("pending"), pollAfterMs: v.number() });
const started = v.object({
  status: v.literal("started"), requestId: v.string(), userCode: v.string(),
  verificationUrl: v.string(), verificationUrlComplete: v.optional(v.string()), expiresAt: v.number(), pollAfterMs: v.number(),
});
const terminal = v.union(
  v.object({ status: v.literal("connected"), account: v.string(), connectionId: v.optional(v.string()), previousNotEnded: v.optional(v.string()) }),
  v.object({ status: v.literal("denied"), reason: v.string() }),
  v.object({ status: v.literal("expired") }),
  refused,
);

const waiting = v.object({
  status: v.literal("waiting"), userCode: v.string(), sealed: v.string(), keyVersion: v.number(),
  verificationUrl: v.optional(v.string()), verificationUrlComplete: v.optional(v.string()),
  intervalMs: v.number(), pollAt: v.number(), claim: v.optional(v.string()), lockedUntil: v.optional(v.number()),
});

/** The same table can be mounted by any device connector. Existing GitHub requests retain their AAD and row shape. */
export const deviceSignInTable = defineTable({
  owner: v.string(), organization: v.string(), requestId: v.string(), expiresAt: v.number(),
  /** What the sign-in requests, passed to `approve`. A request started before 0.10.0 has none, and its approval is refused. */
  requested: v.optional(v.array(resourceTypeRef)),
  state: v.union(v.object({ status: v.literal("starting") }), waiting, v.object({ status: v.literal("finished"), result: terminal })),
}).index("by_owner", ["owner"]);

const deviceSchema = defineSchema({ deviceSignIns: deviceSignInTable });
type Model = DataModelFromSchemaDefinition<typeof deviceSchema>;
type MutationCtx = GenericMutationCtx<Model>;
type DeviceRow = Model["deviceSignIns"]["document"];
const action: ActionBuilder<Model, "public"> = actionGeneric;
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric;
const query: QueryBuilder<Model, "public"> = queryGeneric;
const connectionUse = v.object({ organization: v.string(), reach: v.array(v.string()) });
const presentArgs = v.object({ owner: v.string(), organization: v.string(), requestId: v.string() });
const reservationArgs = v.object({ ...presentArgs.fields, requested: v.array(resourceTypeRef) });
const requestArgs = v.object({ owner: v.string(), requestId: v.string() });
const reserveAnswer = v.union(v.object({ status: v.literal("reserved") }), started, refused);
const startAnswer = v.union(started, refused);
const activateArgs = v.object({
  owner: v.string(), requestId: v.string(), userCode: v.string(), intervalMs: v.number(), expiresAt: v.number(),
  sealed: v.string(), keyVersion: v.number(), verificationUrl: v.optional(v.string()), verificationUrlComplete: v.optional(v.string()),
});
const claimArgs = v.object({ owner: v.string(), requestId: v.string(), claimId: v.string(), organizations: v.array(v.string()), organization: v.optional(v.string()) });
const claimAnswer = v.union(v.object({ status: v.literal("claimed"), sealed: v.string(), keyVersion: v.number(), organization: v.string(), requested: v.array(resourceTypeRef) }), pending, terminal);
const pollAnswer = v.union(pending, terminal);
const finishArgs = v.object({
  owner: v.string(), requestId: v.string(), claimId: v.string(),
  result: v.union(terminal, v.object({ status: v.literal("retry"), extraMs: v.number() })),
});

export interface DeviceCodeGrant {
  readonly userCode: string;
  readonly deviceCode: string;
  readonly expiresAt: number;
  readonly intervalMs: number;
  readonly verificationUrl?: string;
  readonly verificationUrlComplete?: string;
}

export type DeviceSignInAttempt = Infer<typeof finishArgs>["result"];

/**
 * Approved verification origin configuration for `defineDeviceSignIn`.
 *
 * Callers may pass:
 * - `verificationUrl` alone (single static origin + default fallback URL, backward compatible),
 * - `origin` (single approved HTTPS origin, with optional default `verificationUrl`), or
 * - `origins` (multiple approved HTTPS origins, e.g. US and EU hosts, with optional default `verificationUrl`).
 */
export type DeviceSignInOriginOptions =
  | {
      readonly verificationUrl: string;
      readonly origin?: undefined;
      readonly origins?: ReadonlyArray<string> | undefined;
    }
  | {
      readonly origin: string;
      readonly origins?: undefined;
      readonly verificationUrl?: string | undefined;
    }
  | {
      readonly origins: ReadonlyArray<string>;
      readonly origin?: undefined;
      readonly verificationUrl?: string | undefined;
    };

export type DeviceSignInOptions = {
  readonly system: string;
  readonly name: string;
  readonly sealingKey: () => string | undefined;
  /**
   * Starts the system's device authorization for `requested` (asking for `connector.request(requested)`'s scopes).
   * A refusal, such as a type the connector doesn't offer, is shown as it is; null is a failure to start.
   */
  readonly begin: (input: { readonly inputs: Readonly<Record<string, string>>; readonly requested: ReadonlyArray<ResourceTypeRef> }) => Promise<DeviceCodeGrant | Infer<typeof refused> | null>;
  /** Exchanges the device code through the component's existing guarded connection action, passing `requested` on. */
  readonly approve: (ctx: SystemCtx, input: {
    readonly owner: string;
    readonly organization: string;
    readonly uses: Array<Infer<typeof connectionUse>>;
    readonly deviceCode: string;
    readonly requested: Array<ResourceTypeRef>;
  }) => Promise<DeviceSignInAttempt>;
} & DeviceSignInOriginOptions;

const START_LEASE_MS = 30_000;
const POLL_LEASE_MS = 120_000;
const expired = { status: "expired" } as const;
const requestOf = (ctx: MutationCtx, owner: string) => ctx.db.query("deviceSignIns")
  .withIndex("by_owner", (q) => q.eq("owner", owner)).unique();

/** Expose these functions from the component's deviceSignIn.ts. The installing app verifies the owner and uses. */
export function defineDeviceSignIn(input: DeviceSignInOptions) {
  const reference = <Args extends Record<string, any>, Answer>(name: string) =>
    makeFunctionReference<"mutation", Args, Answer>("deviceSignIn:" + name) as unknown as FunctionReference<"mutation", "internal", Args, Answer>;
  const refs = {
    reserve: reference<Infer<typeof reservationArgs>, Infer<typeof reserveAnswer>>("reserve"),
    cancelStart: reference<Infer<typeof requestArgs>, null>("cancelStart"),
    activate: reference<Infer<typeof activateArgs>, Infer<typeof startAnswer>>("activate"),
    claim: reference<Infer<typeof claimArgs>, Infer<typeof claimAnswer>>("claim"),
    finishPoll: reference<Infer<typeof finishArgs>, Infer<typeof pollAnswer>>("finishPoll"),
  };
  const unavailable = { status: "refused", reason: `This ${input.name} sign-in is unavailable to this account.` } as const;
  const busy = { status: "refused", reason: `A ${input.name} sign-in is already in progress for this account.` } as const;
  const binding = (owner: string, requestId: string) => `${input.system}-device:${owner}:${requestId}`;
  function instructions(row: DeviceRow, state: Infer<typeof waiting>, now: number): Infer<typeof started> {
    const verificationUrl = state.verificationUrl ?? input.verificationUrl;
    if (verificationUrl === undefined) {
      throw new Error(`device sign-in for ${input.system} has no verificationUrl`);
    }
    return {
      status: "started", requestId: row.requestId, userCode: state.userCode,
      verificationUrl,
      ...(state.verificationUrlComplete === undefined ? {} : { verificationUrlComplete: state.verificationUrlComplete }),
      expiresAt: row.expiresAt, pollAfterMs: Math.max(0, state.pollAt - now),
    };
  }

  const start = action({
    args: { owner: v.string(), organization: v.string(), inputs: v.optional(v.record(v.string(), v.string())), requested: v.array(resourceTypeRef) },
    returns: startAnswer,
    handler: async (ctx, { owner, organization, inputs, requested }): Promise<Infer<typeof started> | Infer<typeof refused>> => {
      if (requested.length === 0) return { status: "refused", reason: "a sign-in requests at least one resource type" };
      const requestId = crypto.randomUUID();
      const reservation = await ctx.runMutation(refs.reserve, { owner, organization, requestId, requested });
      if (reservation.status !== "reserved") return reservation;
      const grant = await input.begin({ inputs: inputs ?? {}, requested }).catch(() => null);
      if (grant !== null && "status" in grant) {
        await ctx.runMutation(refs.cancelStart, { owner, requestId });
        return { status: "refused", reason: grant.reason };
      }
      if (grant === null || !validGrant(grant, input)) {
        await ctx.runMutation(refs.cancelStart, { owner, requestId });
        return { status: "refused", reason: `${input.name} couldn't start authorization. Try again.` };
      }
      const { deviceCode, ...display } = grant;
      const sealed = await seal(input.sealingKey(), deviceCode, binding(owner, requestId));
      if (typeof sealed === "string") {
        await ctx.runMutation(refs.cancelStart, { owner, requestId });
        return { status: "refused", reason: `Jive couldn't protect the ${input.name} authorization request.` };
      }
      return await ctx.runMutation(refs.activate, { owner, requestId, ...display, ...sealed });
    },
  });

  const reserve = internalMutation({
    args: reservationArgs.fields,
    returns: reserveAnswer,
    handler: async (ctx, args) => {
      const now = Date.now();
      const row = await requestOf(ctx, args.owner);
      if (row?.state.status === "waiting" && (row.state.lockedUntil ?? 0) > now && row.expiresAt <= now) {
        return busy;
      }
      if (row !== null && row.expiresAt > now && row.state.status !== "finished") {
        // The same sign-in asked again is shown again; one requesting other resource types waits for this one to end.
        if (row.organization === args.organization && row.state.status === "waiting" && sameRequested(row.requested ?? [], args.requested)) return instructions(row, row.state, now);
        return busy;
      }
      const reservation = { ...args, expiresAt: now + START_LEASE_MS, state: { status: "starting" as const } };
      if (row === null) await ctx.db.insert("deviceSignIns", reservation);
      else await ctx.db.patch(row._id, reservation);
      return { status: "reserved" as const };
    },
  });

  const cancelStart = internalMutation({
    args: requestArgs.fields,
    returns: v.null(),
    handler: async (ctx, { owner, requestId }) => {
      const row = await requestOf(ctx, owner);
      if (row?.requestId === requestId && row.state.status === "starting") await ctx.db.delete(row._id);
      return null;
    },
  });

  const activate = internalMutation({
    args: activateArgs.fields,
    returns: startAnswer,
    handler: async (ctx, { owner, requestId, expiresAt, ...grant }) => {
      const row = await requestOf(ctx, owner);
      const now = Date.now();
      if (row?.requestId !== requestId || row.state.status !== "starting" || expiresAt <= now) return unavailable;
      const state = { status: "waiting" as const, ...grant, pollAt: now + grant.intervalMs };
      await ctx.db.patch(row._id, { expiresAt, state });
      return instructions({ ...row, expiresAt }, state, now);
    },
  });

  const poll = action({
    args: { owner: v.string(), requestId: v.string(), organization: v.optional(v.string()), uses: v.array(connectionUse) },
    returns: v.union(pending, terminal),
    handler: async (ctx, { owner, requestId, organization, uses }): Promise<Infer<typeof pending> | Infer<typeof terminal>> => {
      const claimId = crypto.randomUUID();
      const claimed = await ctx.runMutation(refs.claim, {
        owner, requestId, claimId, organizations: uses.map((use) => use.organization),
        ...(organization === undefined ? {} : { organization }),
      });
      if (claimed.status !== "claimed") return claimed;
      const code = await open(input.sealingKey(), claimed, binding(owner, requestId));
      const result = typeof code === "string"
        ? { status: "refused" as const, reason: `Jive couldn't open the ${input.name} authorization request. Try again.` }
        : await input.approve(ctx, { owner, uses, organization: claimed.organization, deviceCode: code.plaintext, requested: claimed.requested });
      return await ctx.runMutation(refs.finishPoll, { owner, requestId, claimId, result });
    },
  });

  const claim = internalMutation({
    args: claimArgs.fields,
    returns: claimAnswer,
    handler: async (ctx, { owner, requestId, claimId, organizations, organization }) => {
      const row = await requestOf(ctx, owner);
      if (row?.requestId !== requestId || (organization !== undefined && row.organization !== organization) || !organizations.includes(row.organization)) return unavailable;
      const { state } = row;
      if (state.status === "finished") return state.result;
      const now = Date.now();
      if (state.status === "waiting" && (state.lockedUntil ?? 0) > now) {
        return { status: "pending" as const, pollAfterMs: Math.max(1000, state.pollAt - now) };
      }
      if (row.expiresAt <= now) {
        await ctx.db.patch(row._id, { state: { status: "finished", result: expired } });
        return expired;
      }
      if (state.status !== "waiting") return unavailable;
      if (state.pollAt > now) {
        return { status: "pending" as const, pollAfterMs: Math.max(1000, state.pollAt - now) };
      }
      await ctx.db.patch(row._id, {
        state: { ...state, pollAt: now + state.intervalMs, claim: claimId, lockedUntil: now + POLL_LEASE_MS },
      });
      return { status: "claimed" as const, sealed: state.sealed, keyVersion: state.keyVersion, organization: row.organization, requested: row.requested ?? [] };
    },
  });

  const finishPoll = internalMutation({
    args: finishArgs.fields,
    returns: v.union(pending, terminal),
    handler: async (ctx, { owner, requestId, claimId, result }) => {
      const row = await requestOf(ctx, owner);
      if (row?.requestId !== requestId || row.state.status !== "waiting" || row.state.claim !== claimId) return unavailable;
      const now = Date.now();
      if (result.status !== "retry" || row.expiresAt <= now) {
        const terminalResult = result.status === "retry" ? expired : result;
        await ctx.db.patch(row._id, { state: { status: "finished", result: terminalResult } });
        return terminalResult;
      }
      const { userCode, sealed, keyVersion, verificationUrl, verificationUrlComplete } = row.state;
      const intervalMs = row.state.intervalMs + result.extraMs;
      await ctx.db.patch(row._id, { state: {
        status: "waiting", userCode, sealed, keyVersion, intervalMs, pollAt: now + intervalMs,
        ...(verificationUrl === undefined ? {} : { verificationUrl }),
        ...(verificationUrlComplete === undefined ? {} : { verificationUrlComplete }),
      } });
      return { status: "pending" as const, pollAfterMs: intervalMs };
    },
  });

  const present = query({
    args: presentArgs.fields,
    returns: v.union(started, v.null()),
    handler: async (ctx, { owner, organization, requestId }) => {
      const row = await ctx.db.query("deviceSignIns").withIndex("by_owner", (q) => q.eq("owner", owner)).unique();
      return row?.organization === organization && row.requestId === requestId && row.state.status === "waiting" && row.expiresAt > Date.now()
        ? instructions(row, row.state, Date.now()) : null;
    },
  });
  return { start, reserve, cancelStart, activate, poll, claim, finishPoll, present };
}

const sameRequested = (a: ReadonlyArray<ResourceTypeRef>, b: ReadonlyArray<ResourceTypeRef>): boolean =>
  a.length === b.length && a.every((one) => b.some((other) => other.provider === one.provider && other.resourceType === one.resourceType));

function parseHttpsUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "" ? parsed : null;
  } catch {
    return null;
  }
}

function approvedOriginsOf(input: DeviceSignInOriginOptions): ReadonlySet<string> | null {
  const rawList = input.origins !== undefined
    ? input.origins
    : input.origin !== undefined
      ? [input.origin]
      : input.verificationUrl !== undefined
        ? [input.verificationUrl]
        : [];
  if (rawList.length === 0) return null;
  const approved = new Set<string>();
  for (const entry of rawList) {
    const parsed = parseHttpsUrl(entry);
    if (parsed === null) return null;
    approved.add(parsed.origin);
  }
  if (input.verificationUrl !== undefined) {
    const fallback = parseHttpsUrl(input.verificationUrl);
    if (fallback === null || !approved.has(fallback.origin)) return null;
  }
  return approved;
}

function validGrant(grant: DeviceCodeGrant, input: DeviceSignInOriginOptions): boolean {
  const approved = approvedOriginsOf(input);
  if (approved === null) return false;
  if (grant.verificationUrl === undefined && input.verificationUrl === undefined) return false;
  if (
    grant.deviceCode.length === 0
    || (grant.userCode.length === 0 && grant.verificationUrlComplete === undefined)
    || !Number.isSafeInteger(grant.intervalMs) || grant.intervalMs < 1000
    || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now()
  ) {
    return false;
  }
  return [grant.verificationUrl, grant.verificationUrlComplete].every((url) => {
    if (url === undefined) return true;
    const target = parseHttpsUrl(url);
    return target !== null && approved.has(target.origin);
  });
}
