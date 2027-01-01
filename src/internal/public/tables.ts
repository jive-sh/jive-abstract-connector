import { defineTable } from "convex/server";
import { v } from "convex/values";
import { resourceTypeRef } from "jive-abstract-resource-provider";

/**
 * A component's own tables for connections (plus the deprecated `grants` table during 2-step removal), which a
 * connector's schema spreads in. The installing app can't read them. A credential is stored only as `sealed`.
 */
export const connectionTables = {
  accountAdmission: defineTable({
    organization: v.string(),
    system: v.string(),
    incumbent: v.optional(v.id("connections")),
    active: v.boolean(),
  }).index("by_organization_and_system", ["organization", "system"]),

  connections: defineTable({
    organization: v.string(),
    shared: v.optional(v.literal(true)),
    system: v.string(),
    account: v.object({ id: v.string(), name: v.string() }),
    /** Connection option used for this sign-in. Older connections may have no recorded option. */
    method: v.optional(v.string()),
    /** Identity of the person who created this connection, used to enforce `connected-user-only` resource picker steps. */
    connectedBy: v.optional(v.string()),
    /** The names the connection may act on, lowercased: the GitHub organizations of the Jive organization. */
    reach: v.array(v.string()),
    sealed: v.string(),
    keyVersion: v.number(),
    /** Null for a credential that doesn't expire. */
    expiresAt: v.union(v.number(), v.null()),
    refreshable: v.boolean(),
    refreshLockedUntil: v.number(),
    connectedAt: v.number(),
    /**
     * The resource types the sign-in requested, and so the only ones the connection's functions serve. A connection
     * stored before 0.10.0 has none, and is read as having its system's `legacyResources`.
     */
    resources: v.optional(v.array(resourceTypeRef)),
    /** Set once the system said it no longer accepts `sealed`. A new sign-in or a renewal clears it. */
    signInExpired: v.optional(v.literal(true)),
  })
    .index("by_organization_and_system", ["organization", "system"])
    .index("by_owner_system_and_account", ["organization", "system", "account.id"]),

  /** Each setup step proven for an account. One organization's passkey proves nothing for another sharing the account. */
  completedSetupSteps: defineTable({
    connection: v.id("connections"),
    organization: v.string(),
    step: v.string(),
    completedAt: v.number(),
  }).index("by_connection_and_organization", ["connection", "organization"]),

  /**
   * The organization server's signing function and this connector's own key to it (passkeys.ts). The key is stored only
   * here; the server keeps its hash.
   */
  passkeySigners: defineTable({
    organization: v.string(),
    signer: v.string(),
    key: v.string(),
  }).index("by_organization", ["organization"]),

  connectionUses: defineTable({
    connection: v.id("connections"),
    system: v.string(),
    organization: v.string(),
    reach: v.array(v.string()),
  })
    .index("by_organization_and_system", ["organization", "system"])
    .index("by_connection", ["connection"])
    .index("by_organization_system_and_connection", ["organization", "system", "connection"]),

  /**
   * Deprecated and unused in 0.35.0 (Step 1 of 2-step removal). Kept temporarily so deployed Convex components with
   * existing rows can push the schema and drain this table via `connection.clearGrants` before a later release drops it.
   */
  grants: defineTable({
    connection: v.id("connections"),
    holder: v.string(),
    organization: v.optional(v.string()),
    resourceType: v.string(),
    instance: v.string(),
    permission: v.string(),
    immutableId: v.optional(v.string()),
    /** Whether `instance` names a resource or the place one is created in, where a type's two differ; "every" for "*". */
    names: v.union(v.literal("resource"), v.literal("createdIn"), v.literal("every")),
  })
    .index("by_connection_and_holder", ["connection", "holder"])
    .index("by_connection_and_organization", ["connection", "organization"])
    .index("by_connection_holder_organization", ["connection", "holder", "organization"])
    .index("by_connection_holder_grant", ["connection", "holder", "resourceType", "permission", "names", "instance"]),
};
