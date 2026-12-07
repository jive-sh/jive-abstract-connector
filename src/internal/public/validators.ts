import { v } from "convex/values";

/** The validators every connector's functions share. */

/** A connection's id, as the component gave it. */
export const connection = v.string();

/**
 * Who asks, as the installing app verified it: the holder of the grant a call needs (a code repository's deploy job, a
 * workflow, a person's session), and the organization it acts for, which must be the connection's.
 */
export const caller = v.object({ holder: v.string(), organization: v.string() });

/**
 * What a holder may do: one permission on one resource of a type, or on every resource of that type the connection
 * reaches (`instance: "*"`). `immutableId` is the system's own lasting id of that resource, where it has one: the
 * grant then holds for that resource only, and not for another that later has its name.
 */
export const grant = v.object({ resourceType: v.string(), instance: v.string(), permission: v.string(), immutableId: v.optional(v.string()) });

/** The pipeline job a credential is made for. */
export const job = v.object({
  repository: v.object({ id: v.string(), owner: v.string(), name: v.string() }),
  environment: v.union(v.string(), v.null()),
  step: v.union(v.literal("context"), v.literal("build"), v.literal("deploy")),
  /** The job's GitHub Actions ID token for the audience the system asks for; null when it sent none. */
  idToken: v.union(v.string(), v.null()),
});

export const missing = v.object({ status: v.literal("missing") });
export const refused = v.object({ status: v.literal("refused"), reason: v.string() });
/** The outside system wants a person, on the page `url` names (GitHub creates an organization only in a browser). */
export const personNeeded = v.object({ status: v.literal("personNeeded"), reason: v.string(), url: v.string() });
/**
 * A write needs the organization's passkey. `passkeyId` is the keychain's reference when the connection has one, and
 * absent when the organization still has to register a passkey for `rpId`. `url` is the page whose WebAuthn prompt the
 * keychain answers. The connector does not hold the key.
 */
export const passkeyApproval = v.object({
  status: v.literal("passkeyApproval"),
  reason: v.string(),
  url: v.string(),
  rpId: v.string(),
  passkeyId: v.optional(v.string()),
});
/** Who connected: the account a connection acts as. */
/** `previousNotEnded`: why the sign-in this one replaced is still valid at the system. */
export const connected = v.object({ previousNotEnded: v.optional(v.string()), status: v.literal("connected"), connection, account: v.object({ id: v.string(), name: v.string() }) });
/**
 * A credential made for a job: each pipeline variable and its value, secret. `expiresAt` is null only when the system
 * itself says it ends.
 */
export const issued = v.object({ status: v.literal("issued"), variables: v.record(v.string(), v.string()), expiresAt: v.union(v.number(), v.null()) });

/** The job may hold it, but the system can't make it yet (npm: a package with no publisher for this job). */
export const unavailable = v.object({ status: v.literal("unavailable"), reason: v.string() });
/** `notEnded`: the credential couldn't be opened, so it may still be valid at the system. */
export const disconnected = v.object({ status: v.literal("disconnected"), notEnded: v.optional(v.string()) });

export const ensuredOf = <Resource extends import("convex/values").VObject<any, any, any, any>>(resource: Resource) =>
  v.union(
    v.object({ status: v.literal("ready"), resource }),
    v.object({ status: v.literal("inProgress"), retryAfterSeconds: v.number() }),
    personNeeded,
    passkeyApproval,
    refused,
  );

export const listedOf = <Resource extends import("convex/values").VObject<any, any, any, any>>(resource: Resource) =>
  v.object({ status: v.literal("listed"), resources: v.array(resource) });
