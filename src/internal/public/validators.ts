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

/** One resource type of one provider (`{ provider: "git-host", resourceType: "repository" }`): what a sign-in requests. */
export const resourceTypeRef = v.object({ provider: v.string(), resourceType: v.string() });

/** A resource type a connector's sign-in may request, with the provider's words for it and the permissions it brings. */
export const offer = v.object({
  provider: v.string(),
  resourceType: v.string(),
  label: v.string(),
  description: v.string(),
  permissions: v.array(v.string()),
});

/**
 * What the outside system is asked for, in its own terms: OAuth scopes, a Cloudflare API token's permission groups (as
 * `scopes`), and any other value the sign-in sends (`parameters`, such as an npm token's type).
 */
export const systemRequest = v.object({ scopes: v.array(v.string()), parameters: v.record(v.string(), v.string()) });

/** `warning`: what a credential issued for the request can do, in plain words, shown before the person signs in. */
export const credentialRequest = v.object({ status: v.literal("ready"), request: systemRequest, warning: v.string() });

/** A connection as its component sealed it, for another connector component of the same server to import. */
export const exportedConnection = v.object({
  /** What the credential is bound to: the organization, or `account:<owner>` for one sign-in serving several. */
  organization: v.string(),
  system: v.string(),
  sealed: v.string(),
  keyVersion: v.number(),
  expiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
  account: v.object({ id: v.string(), name: v.string() }),
  reach: v.array(v.string()),
  /** Each organization a shared sign-in serves, and its reach. Absent for a connection of one organization. */
  uses: v.optional(v.array(v.object({ organization: v.string(), reach: v.array(v.string()) }))),
  /** The resource types the connection serves; for one stored before requested resources, those its system's fixed sign-in covered. */
  resources: v.array(resourceTypeRef),
});

/** What `importSealed` stores: an exported connection, sealed by `fromSystem`, enabling `resources` of this connector. */
export const importedConnection = v.object({
  organization: v.string(),
  fromSystem: v.string(),
  sealed: v.string(),
  keyVersion: v.number(),
  expiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
  account: v.object({ id: v.string(), name: v.string() }),
  reach: v.array(v.string()),
  uses: v.optional(v.array(v.object({ organization: v.string(), reach: v.array(v.string()) }))),
  resources: v.array(resourceTypeRef),
});

export const missing = v.object({ status: v.literal("missing") });
export const refused = v.object({ status: v.literal("refused"), reason: v.string() });
/** Only the connector's grant and reach checks can establish a denial. An uncoded refusal leaves access unknown. */
export const getRefusal = v.object({ ...refused.fields, code: v.optional(v.literal("accessDenied")) });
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
