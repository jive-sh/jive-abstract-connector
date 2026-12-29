import {
  actionGeneric,
  defineTable,
  internalMutationGeneric,
  makeFunctionReference,
  queryGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type GenericQueryCtx,
  type MutationBuilder,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Array as Arr, Data, Option, Predicate, Record, Struct } from "effect";
import { DEFAULT_CONNECTION_OPTION_ID, isValidConnectionOptionId } from "./declaration";
import { openCredential, sealCredential } from "./sealing";
import type { SystemCtx } from "./system";
import { resourceTypeRef, type ResourceTypeRef } from "jive-abstract-resource-provider";

const refused = v.object({ status: v.literal("refused"), reason: v.string() });
const pending = v.object({ status: v.literal("pending"), pollAfterMs: v.number() });
const started = v.object({
  status: v.literal("started"),
  requestId: v.string(),
  userCode: v.string(),
  verificationUrl: v.string(),
  verificationUrlComplete: v.optional(v.string()),
  expiresAt: v.number(),
  pollAfterMs: v.number(),
});
const terminal = v.union(
  v.object({ status: v.literal("connected"), account: v.string(), connectionId: v.optional(v.string()), previousNotEnded: v.optional(v.string()) }),
  v.object({ status: v.literal("denied"), reason: v.string() }),
  v.object({ status: v.literal("expired") }),
  refused,
);

const waiting = v.object({
  status: v.literal("waiting"),
  userCode: v.string(),
  sealed: v.string(),
  keyVersion: v.number(),
  verificationUrl: v.optional(v.string()),
  verificationUrlComplete: v.optional(v.string()),
  intervalMs: v.number(),
  pollAt: v.number(),
  claim: v.optional(v.string()),
  lockedUntil: v.optional(v.number()),
});

/** The same table can be mounted by any device connector. Existing GitHub requests retain their AAD and row shape. */
export const deviceSignInTable = defineTable({
  owner: v.string(),
  organization: v.string(),
  requestId: v.string(),
  expiresAt: v.number(),
  /** What the sign-in requests, passed to `approve`. A request started before 0.10.0 has none, and its approval is refused. */
  requested: v.optional(v.array(resourceTypeRef)),
  /** Connection option ID chosen when starting this sign-in on a multi-option connector. Absent on single-option sign-ins. */
  method: v.optional(v.string()),
  state: v.union(v.object({ status: v.literal("starting") }), waiting, v.object({ status: v.literal("finished"), result: terminal })),
})
  .index("by_owner", ["owner"])
  .index("by_organization", ["organization"]);

type Model = DataModelFromSchemaDefinition<SchemaDefinition<{ deviceSignIns: typeof deviceSignInTable }, true>>;
type DatabaseCtx = Pick<GenericQueryCtx<Model>, "db">;
type DeviceRow = Model["deviceSignIns"]["document"];
const action: ActionBuilder<Model, "public"> = actionGeneric;
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric;
const query: QueryBuilder<Model, "public"> = queryGeneric;
const connectionUse = v.object({ organization: v.string(), reach: v.array(v.string()) });
const presentArgs = v.object({ owner: v.string(), organization: v.string(), requestId: v.string() });
const reservationArgs = v.object({ ...presentArgs.fields, requested: v.array(resourceTypeRef), method: v.optional(v.string()) });
const requestArgs = v.object({ owner: v.string(), requestId: v.string() });
const reserveAnswer = v.union(v.object({ status: v.literal("reserved") }), started, refused);
const startAnswer = v.union(started, refused);
const activateArgs = v.object({
  owner: v.string(),
  requestId: v.string(),
  userCode: v.string(),
  intervalMs: v.number(),
  expiresAt: v.number(),
  sealed: v.string(),
  keyVersion: v.number(),
  verificationUrl: v.optional(v.string()),
  verificationUrlComplete: v.optional(v.string()),
});
const claimArgs = v.object({
  owner: v.string(),
  requestId: v.string(),
  claimId: v.string(),
  organizations: v.array(v.string()),
  organization: v.optional(v.string()),
});
const claimAnswer = v.union(
  v.object({
    status: v.literal("claimed"),
    sealed: v.string(),
    keyVersion: v.number(),
    organization: v.string(),
    requested: v.array(resourceTypeRef),
    method: v.optional(v.string()),
  }),
  pending,
  terminal,
);
const pollAnswer = v.union(pending, terminal);
const finishArgs = v.object({
  owner: v.string(),
  requestId: v.string(),
  claimId: v.string(),
  result: v.union(terminal, v.object({ status: v.literal("retry"), extraMs: v.number() })),
});

export interface DeviceCodeGrant {
  readonly userCode: string;
  readonly deviceCode: string;
  readonly expiresAt: number;
  readonly intervalMs: number;
  /** The page the person opens; none for the default page of `DeviceVerification`. */
  readonly maybeVerificationUrl: Option.Option<string>;
  /** The page with the code already in it, for a system that has one. */
  readonly maybeVerificationUrlComplete: Option.Option<string>;
}

/** What starting the system's device authorization came to. A refusal is shown to the person as it is. */
export type DeviceSignInStart = { readonly status: "granted"; readonly grant: DeviceCodeGrant } | Infer<typeof refused> | { readonly status: "failed" };

/** What exchanging the device code came to. `retry`: the person hasn't approved yet, or the system asks to be polled less. */
export type DeviceSignInAttempt =
  | {
      readonly status: "connected";
      readonly account: string;
      readonly maybeConnectionId: Option.Option<string>;
      /** Why the sign-in this one replaced is still valid at the system. */
      readonly maybePreviousNotEnded: Option.Option<string>;
    }
  | { readonly status: "denied"; readonly reason: string }
  | { readonly status: "expired" }
  | Infer<typeof refused>
  | { readonly status: "retry"; readonly extraMs: number };

/**
 * The pages a sign-in may send a person to. Each origin is HTTPS and carries no user or password, and a page on any other
 * origin is refused.
 */
export type DeviceVerification = Data.TaggedEnum<{
  /** One page. Its origin is the only one approved, and it is shown when a grant names no page. */
  Page: { readonly url: string };
  /** Several origins, such as a system's US and EU hosts. A default page is on one of them; with none, each grant names its page. */
  Origins: { readonly origins: ReadonlyArray<string>; readonly maybeDefaultUrl: Option.Option<string> };
}>;
export const DeviceVerification = Data.taggedEnum<DeviceVerification>();

export interface SingleOptionDeviceSignInOptions {
  readonly system: string;
  readonly name: string;
  readonly verification: DeviceVerification;
  readonly maybeSealingKey: () => Option.Option<string>;
  /** Starts the system's device authorization for `requested` (asking for `connector.request(requested)`'s scopes). */
  readonly begin: (input: {
    readonly inputs: Readonly<Record<string, string>>;
    readonly requested: ReadonlyArray<ResourceTypeRef>;
  }) => Promise<DeviceSignInStart>;
  /** Exchanges the device code through the component's existing guarded connection action, passing `requested` on. */
  readonly approve: (
    ctx: SystemCtx,
    input: {
      readonly owner: string;
      readonly organization: string;
      readonly uses: Array<Infer<typeof connectionUse>>;
      readonly deviceCode: string;
      readonly requested: Array<ResourceTypeRef>;
    },
  ) => Promise<DeviceSignInAttempt>;
}

/** One connection option's device sign-in flow inside a multi-option `defineDeviceSignIn`. */
export interface DeviceSignInMethodHandler {
  readonly verification: DeviceVerification;
  readonly begin: (input: {
    readonly owner: string;
    readonly organization: string;
    readonly inputs: Readonly<Record<string, string>>;
    readonly requested: ReadonlyArray<ResourceTypeRef>;
  }) => Promise<DeviceSignInStart>;
  readonly approve: (
    ctx: SystemCtx,
    input: {
      readonly owner: string;
      readonly organization: string;
      readonly uses: Array<Infer<typeof connectionUse>>;
      readonly deviceCode: string;
      readonly requested: Array<ResourceTypeRef>;
    },
  ) => Promise<DeviceSignInAttempt>;
}

export interface MultiOptionDeviceSignInOptions {
  readonly system: string;
  readonly name: string;
  readonly maybeSealingKey: () => Option.Option<string>;
  /** Declared connection options keyed by lowercase slug option ID. */
  readonly methods: Readonly<Record<string, DeviceSignInMethodHandler>>;
}

export type DeviceSignInOptions = SingleOptionDeviceSignInOptions | MultiOptionDeviceSignInOptions;

const START_LEASE_MS = 30_000;
const POLL_LEASE_MS = 120_000;
const expired = { status: "expired" } as const;
const newestOf = async (ctx: DatabaseCtx, owner: string) =>
  Option.fromNullOr(
    await ctx.db
      .query("deviceSignIns")
      .withIndex("by_owner", (q) => q.eq("owner", owner))
      .unique(),
  );
/** The owner's sign-in, if it is still the one `requestId` names. */
const requestOf = async (ctx: DatabaseCtx, owner: string, requestId: string) => Option.filter(await newestOf(ctx, owner), (row) => row.requestId === requestId);
/** Whether a poll holds the sign-in now. */
const isLocked = (state: Infer<typeof waiting>, now: number): boolean => Option.exists(Option.fromUndefinedOr(state.lockedUntil), (until) => until > now);
const requestedOf = (row: DeviceRow): Array<ResourceTypeRef> => Option.getOrElse(Option.fromUndefinedOr(row.requested), () => []);
const defaultUrlOf = (verification: DeviceVerification): Option.Option<string> =>
  DeviceVerification.$match(verification, { Page: ({ url }) => Option.some(url), Origins: ({ maybeDefaultUrl }) => maybeDefaultUrl });
/** An attempt as `finishPoll` takes it and the row keeps it: a field that is none is left out. */
const attemptOnWire = (attempt: DeviceSignInAttempt): Infer<typeof finishArgs>["result"] => {
  if (attempt.status !== "connected") return attempt;
  const { maybeConnectionId, maybePreviousNotEnded } = attempt;
  return {
    ...Struct.pick(attempt, ["status", "account"]),
    ...Option.match(maybeConnectionId, { onNone: () => ({}), onSome: (connectionId) => ({ connectionId }) }),
    ...Option.match(maybePreviousNotEnded, { onNone: () => ({}), onSome: (previousNotEnded) => ({ previousNotEnded }) }),
  };
};

const isMultiOption = (input: DeviceSignInOptions): input is MultiOptionDeviceSignInOptions => "methods" in input;

const sameMethod = Option.makeEquivalence<string>((a, b) => a === b);

/** Expose these functions from the component's deviceSignIn.ts. The installing app verifies the owner and uses. */
export function defineDeviceSignIn(input: DeviceSignInOptions) {
  const methodIds: ReadonlyArray<string> = isMultiOption(input) ? Object.keys(input.methods) : [];
  if (isMultiOption(input)) {
    if (methodIds.length === 0) throw new Error(`defineDeviceSignIn for ${input.system} must declare at least one method`);
    for (const id of methodIds) {
      if (!isValidConnectionOptionId(id)) {
        throw new Error(`defineDeviceSignIn for ${input.system} has invalid method id "${id}"`);
      }
    }
  }
  const reference = <Args extends Record<string, unknown>, Answer>(name: string) => makeFunctionReference<"mutation", Args, Answer>("deviceSignIn:" + name);
  const refs = {
    reserve: reference<Infer<typeof reservationArgs>, Infer<typeof reserveAnswer>>("reserve"),
    cancelStart: reference<Infer<typeof requestArgs>, void>("cancelStart"),
    activate: reference<Infer<typeof activateArgs>, Infer<typeof startAnswer>>("activate"),
    claim: reference<Infer<typeof claimArgs>, Infer<typeof claimAnswer>>("claim"),
    finishPoll: reference<Infer<typeof finishArgs>, Infer<typeof pollAnswer>>("finishPoll"),
  };
  const unavailable = { status: "refused", reason: `This ${input.name} sign-in is unavailable to this account.` } as const;
  const busy = { status: "refused", reason: `A ${input.name} sign-in is already in progress for this account.` } as const;
  const binding = (owner: string, requestId: string) => `${input.system}-device:${owner}:${requestId}`;

  const handlerOf = (maybeMethod: Option.Option<string>): Option.Option<DeviceSignInMethodHandler> => {
    if (!isMultiOption(input)) {
      return Option.some({
        verification: input.verification,
        begin: ({ inputs, requested }) => input.begin({ inputs, requested }),
        approve: input.approve,
      });
    }
    if (Option.isSome(maybeMethod)) return Record.get(input.methods, maybeMethod.value);
    if (methodIds.length === 1) return Record.get(input.methods, Option.getOrThrow(Arr.head(methodIds)));
    return Option.none();
  };

  /** Resolves an optional `method` argument for `start`, returning the handler and optional method ID to persist on the row. */
  const resolveStartMethod = (
    maybeMethod: Option.Option<string>,
  ): { readonly status: "ok"; readonly maybeMethod: Option.Option<string>; readonly handler: DeviceSignInMethodHandler } | Infer<typeof refused> => {
    if (!isMultiOption(input)) {
      if (Option.isSome(maybeMethod) && maybeMethod.value !== DEFAULT_CONNECTION_OPTION_ID) {
        return { status: "refused", reason: `${input.name} does not support connection option "${maybeMethod.value}".` };
      }
      return {
        status: "ok",
        maybeMethod: Option.none(),
        handler: {
          verification: input.verification,
          begin: ({ inputs, requested }) => input.begin({ inputs, requested }),
          approve: input.approve,
        },
      };
    }
    if (methodIds.length === 1) {
      const only = Option.getOrThrow(Arr.head(methodIds));
      if (Option.isNone(maybeMethod) || maybeMethod.value === only) {
        return { status: "ok", maybeMethod: Option.some(only), handler: Option.getOrThrow(Record.get(input.methods, only)) };
      }
      return { status: "refused", reason: `${input.name} has no connection option "${maybeMethod.value}"; valid options: ${only}.` };
    }
    if (Option.isNone(maybeMethod)) {
      return { status: "refused", reason: `${input.name} requires a connection option (method); valid options: ${methodIds.join(", ")}.` };
    }
    const maybeHandler = Record.get(input.methods, maybeMethod.value);
    if (Option.isNone(maybeHandler)) {
      return { status: "refused", reason: `${input.name} has no connection option "${maybeMethod.value}"; valid options: ${methodIds.join(", ")}.` };
    }
    return { status: "ok", maybeMethod, handler: maybeHandler.value };
  };

  function instructions(row: DeviceRow, state: Infer<typeof waiting>, now: number): Option.Option<Infer<typeof started>> {
    const maybeHandler = handlerOf(Option.fromUndefinedOr(row.method));
    if (Option.isNone(maybeHandler)) return Option.none();
    const maybeUrl = Option.orElse(Option.fromUndefinedOr(state.verificationUrl), () => defaultUrlOf(maybeHandler.value.verification));
    if (Option.isNone(maybeUrl)) throw new Error(`device sign-in for ${input.system} has no verificationUrl`);
    return Option.some({
      status: "started",
      requestId: row.requestId,
      userCode: state.userCode,
      verificationUrl: maybeUrl.value,
      ...Struct.pick(state, ["verificationUrlComplete"]),
      expiresAt: row.expiresAt,
      pollAfterMs: Math.max(0, state.pollAt - now),
    });
  }

  const start = action({
    args: {
      owner: v.string(),
      organization: v.string(),
      inputs: v.optional(v.record(v.string(), v.string())),
      requested: v.array(resourceTypeRef),
      method: v.optional(v.string()),
    },
    returns: startAnswer,
    handler: async (ctx, args): Promise<Infer<typeof started> | Infer<typeof refused>> => {
      const { owner, organization, requested } = args;
      if (requested.length === 0) return { status: "refused", reason: "a sign-in requests at least one resource type" };
      const resolved = resolveStartMethod(Option.fromUndefinedOr(args.method));
      if (resolved.status === "refused") return resolved;
      const { handler, maybeMethod } = resolved;
      const requestId = crypto.randomUUID();
      const reservation = await ctx.runMutation(refs.reserve, {
        owner,
        organization,
        requestId,
        requested,
        ...Option.match(maybeMethod, { onNone: () => ({}), onSome: (method) => ({ method }) }),
      });
      if (reservation.status !== "reserved") return reservation;
      const inputs = Option.getOrElse(Option.fromUndefinedOr(args.inputs), () => ({}));
      const begun = await handler.begin({ owner, organization, inputs, requested }).catch(() => ({ status: "failed" as const }));
      if (begun.status === "refused") {
        await ctx.runMutation(refs.cancelStart, { owner, requestId });
        return { status: "refused", reason: begun.reason };
      }
      if (begun.status !== "granted" || !validGrant(begun.grant, handler.verification)) {
        await ctx.runMutation(refs.cancelStart, { owner, requestId });
        return { status: "refused", reason: `${input.name} couldn't start authorization. Try again.` };
      }
      const { deviceCode, maybeVerificationUrl, maybeVerificationUrlComplete } = begun.grant;
      const sealed = await sealCredential(input.maybeSealingKey(), deviceCode, binding(owner, requestId));
      if (typeof sealed === "string") {
        await ctx.runMutation(refs.cancelStart, { owner, requestId });
        return { status: "refused", reason: `Jive couldn't protect the ${input.name} authorization request.` };
      }
      return await ctx.runMutation(refs.activate, {
        owner,
        requestId,
        ...Struct.pick(begun.grant, ["userCode", "expiresAt", "intervalMs"]),
        ...sealed,
        ...Option.match(maybeVerificationUrl, { onNone: () => ({}), onSome: (verificationUrl) => ({ verificationUrl }) }),
        ...Option.match(maybeVerificationUrlComplete, { onNone: () => ({}), onSome: (verificationUrlComplete) => ({ verificationUrlComplete }) }),
      });
    },
  });

  const reserve = internalMutation({
    args: reservationArgs.fields,
    returns: reserveAnswer,
    handler: async (ctx, args) => {
      const now = Date.now();
      const reservation = { ...args, expiresAt: now + START_LEASE_MS, state: { status: "starting" as const } };
      const maybeRow = await newestOf(ctx, args.owner);
      if (Option.isNone(maybeRow)) {
        await ctx.db.insert("deviceSignIns", reservation);
        return { status: "reserved" as const };
      }
      const row = maybeRow.value;
      if (row.state.status === "waiting" && isLocked(row.state, now) && row.expiresAt <= now) return busy;
      if (row.expiresAt > now && row.state.status !== "finished") {
        // The same sign-in asked again is shown again; one requesting other resource types or another method waits for this one to end.
        if (
          row.organization === args.organization &&
          row.state.status === "waiting" &&
          sameRequested(requestedOf(row), args.requested) &&
          sameMethod(Option.fromUndefinedOr(row.method), Option.fromUndefinedOr(args.method))
        ) {
          return Option.getOrElse(instructions(row, row.state, now), () => unavailable);
        }
        return busy;
      }
      await ctx.db.replace(row._id, reservation);
      return { status: "reserved" as const };
    },
  });

  const cancelStart = internalMutation({
    args: requestArgs.fields,
    returns: v.null(),
    handler: async (ctx, { owner, requestId }) => {
      const maybeRow = await requestOf(ctx, owner, requestId);
      if (Option.isSome(maybeRow) && maybeRow.value.state.status === "starting") await ctx.db.delete(maybeRow.value._id);
    },
  });

  const activate = internalMutation({
    args: activateArgs.fields,
    returns: startAnswer,
    handler: async (ctx, { owner, requestId, expiresAt, ...grant }) => {
      const maybeRow = await requestOf(ctx, owner, requestId);
      const now = Date.now();
      if (Option.isNone(maybeRow) || maybeRow.value.state.status !== "starting" || expiresAt <= now) return unavailable;
      const row = maybeRow.value;
      const state = { status: "waiting" as const, ...grant, pollAt: now + grant.intervalMs };
      const maybeShown = instructions({ ...row, expiresAt }, state, now);
      if (Option.isNone(maybeShown)) return unavailable;
      await ctx.db.patch(row._id, { expiresAt, state });
      return maybeShown.value;
    },
  });

  const poll = action({
    args: { owner: v.string(), requestId: v.string(), organization: v.optional(v.string()), uses: v.array(connectionUse) },
    returns: pollAnswer,
    handler: async (ctx, args): Promise<Infer<typeof pending> | Infer<typeof terminal>> => {
      const { owner, requestId, uses } = args;
      const claimId = crypto.randomUUID();
      const claimed = await ctx.runMutation(refs.claim, {
        owner,
        requestId,
        claimId,
        organizations: uses.map((use) => use.organization),
        ...Struct.pick(args, ["organization"]),
      });
      if (claimed.status !== "claimed") return claimed;
      const maybeHandler = handlerOf(Option.fromUndefinedOr(claimed.method));
      if (Option.isNone(maybeHandler)) {
        return await ctx.runMutation(refs.finishPoll, { owner, requestId, claimId, result: unavailable });
      }
      const code = await openCredential(input.maybeSealingKey(), claimed, binding(owner, requestId));
      const result =
        typeof code === "string"
          ? { status: "refused" as const, reason: `Jive couldn't open the ${input.name} authorization request. Try again.` }
          : await maybeHandler.value.approve(ctx, {
              owner,
              uses,
              organization: claimed.organization,
              deviceCode: code.plaintext,
              requested: claimed.requested,
            });
      return await ctx.runMutation(refs.finishPoll, { owner, requestId, claimId, result: attemptOnWire(result) });
    },
  });

  const claim = internalMutation({
    args: claimArgs.fields,
    returns: claimAnswer,
    handler: async (ctx, { owner, requestId, claimId, organizations, ...args }) => {
      const maybeRow = await requestOf(ctx, owner, requestId);
      const maybeOrganization = Option.fromUndefinedOr(args.organization);
      if (Option.isNone(maybeRow)) return unavailable;
      const row = maybeRow.value;
      if (Option.exists(maybeOrganization, (organization) => row.organization !== organization) || !organizations.includes(row.organization))
        return unavailable;
      const { state } = row;
      if (state.status === "finished") return state.result;
      const now = Date.now();
      if (state.status === "waiting" && isLocked(state, now)) {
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
      return {
        status: "claimed" as const,
        sealed: state.sealed,
        keyVersion: state.keyVersion,
        organization: row.organization,
        requested: requestedOf(row),
        ...Option.match(Option.fromUndefinedOr(row.method), { onNone: () => ({}), onSome: (method) => ({ method }) }),
      };
    },
  });

  const finishPoll = internalMutation({
    args: finishArgs.fields,
    returns: pollAnswer,
    handler: async (ctx, { owner, requestId, claimId, result }) => {
      const maybeRow = await requestOf(ctx, owner, requestId);
      if (Option.isNone(maybeRow)) return unavailable;
      const row = maybeRow.value;
      if (row.state.status !== "waiting" || !Option.contains(Option.fromUndefinedOr(row.state.claim), claimId)) return unavailable;
      const now = Date.now();
      if (result.status !== "retry" || row.expiresAt <= now) {
        const terminalResult = result.status === "retry" ? expired : result;
        await ctx.db.patch(row._id, { state: { status: "finished", result: terminalResult } });
        return terminalResult;
      }
      const intervalMs = row.state.intervalMs + result.extraMs;
      await ctx.db.patch(row._id, { state: { ...Struct.omit(row.state, ["claim", "lockedUntil"]), intervalMs, pollAt: now + intervalMs } });
      return { status: "pending" as const, pollAfterMs: intervalMs };
    },
  });

  const present = query({
    args: presentArgs.fields,
    returns: v.union(started, v.null()),
    handler: async (ctx, { owner, organization, requestId }) => {
      const maybeRow = await requestOf(ctx, owner, requestId);
      if (Option.isNone(maybeRow)) return;
      const row = maybeRow.value;
      if (row.organization !== organization || row.state.status !== "waiting" || row.expiresAt <= Date.now()) return;
      const maybeShown = instructions(row, row.state, Date.now());
      if (Option.isNone(maybeShown)) return;
      return maybeShown.value;
    },
  });
  return { start, reserve, cancelStart, activate, poll, claim, finishPoll, present };
}

const sameRequested = (a: ReadonlyArray<ResourceTypeRef>, b: ReadonlyArray<ResourceTypeRef>): boolean =>
  a.length === b.length && a.every((one) => b.some((other) => other.provider === one.provider && other.resourceType === one.resourceType));

/** The address, if it is an HTTPS one that carries no user or password. */
function httpsUrlOf(raw: string): Option.Option<URL> {
  if (!URL.canParse(raw)) return Option.none();
  const parsed = new URL(raw);
  return parsed.protocol === "https:" && parsed.username === "" && parsed.password === "" ? Option.some(parsed) : Option.none();
}

/** The approved origins, or none when the connector's own configuration is wrong: every page is then refused. */
function approvedOriginsOf(verification: DeviceVerification): Option.Option<ReadonlySet<string>> {
  const addresses = DeviceVerification.$match(verification, { Page: ({ url }) => [url], Origins: ({ origins }) => origins });
  const maybeOrigins = Option.all(addresses.map((address) => Option.map(httpsUrlOf(address), ({ origin }) => origin)));
  return Option.filter(
    Option.map(maybeOrigins, (origins) => new Set(origins)),
    (approved) => approved.size > 0 && Option.match(defaultUrlOf(verification), { onNone: () => true, onSome: (url) => isApproved(url, approved) }),
  );
}

const isApproved = (url: string, approved: ReadonlySet<string>): boolean => Option.exists(httpsUrlOf(url), ({ origin }) => approved.has(origin));

function validGrant(grant: DeviceCodeGrant, verification: DeviceVerification): boolean {
  const maybeApproved = approvedOriginsOf(verification);
  if (Option.isNone(maybeApproved)) return false;
  const { maybeVerificationUrl, maybeVerificationUrlComplete } = grant;
  // A page under any other name, or that is no Option, is one nothing below reads.
  if (!Option.isOption(maybeVerificationUrl) || !Option.isOption(maybeVerificationUrlComplete)) return false;
  if (Predicate.hasProperty(grant, "verificationUrl") || Predicate.hasProperty(grant, "verificationUrlComplete")) return false;
  if (Option.isNone(maybeVerificationUrl) && Option.isNone(defaultUrlOf(verification))) return false;
  if (
    grant.deviceCode.length === 0 ||
    (grant.userCode.length === 0 && Option.isNone(maybeVerificationUrlComplete)) ||
    !Number.isSafeInteger(grant.intervalMs) ||
    grant.intervalMs < 1000 ||
    !Number.isSafeInteger(grant.expiresAt) ||
    grant.expiresAt <= Date.now()
  ) {
    return false;
  }
  return Arr.getSomes([maybeVerificationUrl, maybeVerificationUrlComplete]).every((url) => isApproved(url, maybeApproved.value));
}
