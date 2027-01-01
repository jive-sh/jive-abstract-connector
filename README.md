# jive-abstract-connector

What every Jive **connector** is written against. A connector links an organization to one outside system, such as
GitHub, npm or Jira. Its Convex component keeps one sign-in sealed and uses it to serve the resources that account
provides. This package supplies the provider contract, sign-in and connection-boundary checks, and the CLI that builds
and publishes connectors. The organization server installs the component, authenticates callers, enforces authorization
in org code, and invokes the connector with `connection` and `organization`.

| Package | Is |
| --- | --- |
| `jive-abstract-resource-provider` | The base contract for resource provider definitions, ID formats, shared validators, and Convex validator serialization (`jive-abstract-connector` depends on it and re-exports its public API during transition) |
| `jive-abstract-connector` | The shared connector runtime, sealing/gate functions, device sign-in helpers, and `jive-connector` CLI |
| `jive-resource-provider-<kind>` / `jive-abstract-resource-provider-<kind>` | The resource types, functions and permissions for a kind of system, such as `jive-resource-provider-observability` or `jive-abstract-resource-provider-git-host` |
| `jive-connector-<system>` | The component implementing every provider its account provides. For example, `jive-connector-github` implements the git-host and static-site-host providers with one sign-in |

## A provider

`defineResourceProvider` (aliased as `defineProvider`) comes from `jive-abstract-resource-provider` and is re-exported by `jive-abstract-connector`. It declares the resource types, each from Convex validators: what `create` is asked for (`spec`), what the
system has (`resource`), what `update` may change, what `list` is limited to, the permissions an organization may
grant, the permission each function needs, an optional cross-resource deploy-time `setup` contract, and the type's own
operations. Each type also requires a plural `label`,
such as “Repositories”, and a one-line `description`. `connection.schema` returns those fields with each provider,
resource type, permissions, operations, and Convex validator schemas (`connection.types` returns the provider, resource
type, and permissions).

### Cross-resource `setup` contracts

A resource type defined with `jive-abstract-resource-provider` 0.3.1 or later may declare an optional `setup` contract
(`SetupDefinition`: `requires`, `authorizeOn`, `resourceArguments`, `args`, `returns`) for idempotent deploy-time wiring
with linked generic resources from other providers (for example, `package-registry.package` accepting a
`git-host.repository` reference). When `setup` is declared:

- `ConnectorSystem` requires a typed `setup` handler on that resource type, receiving `{ id, parts, token, ctx, connection, organization }` plus the typed linked `resourceArguments` (`ResourceRefOf<provider, resourceType>`, including optional `system`, `parts`, and lasting `immutableId`) and extra `args`;
- `connector.resourceType(name)` exports the gated `setup` Convex action (checking organization ownership, reach, and enabled resource types, and encoding `passkeyApproval`'s `maybePasskeyId` or `v.null()` replies on the wire);
- `ConnectorComponentApi` requires a matching `setup` action reference on the resource module;
- `connection.schema` serializes the `setup` contract (`requires`, optional `authorizeAt: "createdIn"`, `resourceArguments`, `args`, `returns`) via `jive-abstract-resource-provider`'s `serializeSetup` so organization servers (`jive-abstract-organization`) can discover and dispatch deploy-time `setup` without provider-specific code.

When a resource type omits `setup`, no `setup` handler or action is required and the `setup` key is omitted from `connection.schema`.

### Operation execution kinds (`mutation`, `query`, and `watchable`)

By default, custom resource operations compile to Convex `action` functions that open the connection's sealed credential
and pass `SystemCall<Token>` (`{ token, ctx, connection, organization }`) to the system handler. When a
resource provider (`jive-abstract-resource-provider` 0.7.0+) declares `execution: "mutation"` or `execution: "query"` on
an operation:

- **`execution: "mutation"`**: `connector.resourceType(name)` exports a Convex `mutation` function. The handler receives
  `SystemMutationCall<DataModel>` (`{ ctx: SystemMutationCtx<DataModel>, connection, organization }`, with
  ACID read/write access to the component's own tables and no external `token` or `fetch`). The connection gate
  (ID parsing, secondary `idArguments`, organization ownership, reach, enabled resource types,
  and return-value validation) runs directly on `ctx.db` inside the same mutation transaction.
- **`execution: "query"`** (and **`watchable: true`**): `connector.resourceType(name)` exports a Convex `query` function
  eligible for reactive WebSocket subscriptions when `watchable: true`. The handler receives `SystemQueryCall<DataModel>`
  (`{ ctx: SystemQueryCtx<DataModel>, connection, organization }`, deterministic read-only access with no
  timers or external `fetch`). Because the gate reads `connections` and `connectionUses` directly through
  `ctx.db`, disconnecting automatically invalidates active reactive subscriptions.
- **`connection.schema`**: emits `execution` only when `"mutation"` or `"query"` (omitted for `"action"`), and emits
  `watchable: true` only on watchable queries, keeping action-only connectors byte-for-byte wire-compatible.

### Org-local connectors (`auth: "none"`)

Connectors that store all state in their own Convex component tables and require no external account, OAuth sign-in, API
token, or `CONNECTION_KEY` sealing (such as a Convex-native `workpool` connector) pass a `LocalConnectorSystem` with
`auth: "none"` to `defineConnector` and declare `signIn: { _tag: "None" }` on their `ConnectorIdentity`:

```ts
import { defineConnector, type LocalConnectorSystem } from "jive-abstract-connector";
import { workpool } from "jive-resource-provider-workpool";
import type { DataModel } from "./_generated/dataModel";

const system: LocalConnectorSystem<readonly [typeof workpool], DataModel> = {
  auth: "none",
  system: "workpool-convex",
  resources: {
    // CRUD handlers receive SystemLocalCall ({ ctx, connection, organization });
    // mutation/query operations receive SystemMutationCall<DataModel> / SystemQueryCall<DataModel>.
    ...
  },
};

export const connector = defineConnector({
  providers: [workpool],
  system,
  requireAccountActivation: () => false,
});
```

In `auth: "none"` mode:
- `connection.connect` creates or updates the organization's local connection without `CONNECTION_KEY` or external token
  exchange, and `connection.disconnect` deletes the connection directly.
- `connection.issue` still enforces connection ownership, reach, and enabled resource types before answering
  `{ status: "unavailable", ... }`, and `connection.importSealed` refuses importing external sealed credentials.
- Every connector-boundary check — organization ownership, reach, `authorizeOn: "createdIn"`,
  secondary `idArguments`, enabled resource types, and return-value shape/bytes validation — remains enforced identically
  across `action`, `mutation`, and `query` operations.

### Operations on a creation parent

By default, a custom operation takes the resource's `id`. Set `authorizeOn: "createdIn"` when the operation acts on
the parent where the resource is created. For example, if repositories are created in organizations, a caller can
preview an import into `acme` before the new repository has an ID.

```ts
operations: {
  previewImport: {
    authorizeOn: "createdIn",
    requires: "read",
    args: { spec: v.object({ name: v.string() }), source: v.optional(v.string()) },
    idArguments: [{ argument: "source", resourceType: "repository", permission: "read" }],
    returns: v.null(),
  },
}
```

Only custom operations with `authorizeOn: "createdIn"` can declare a `spec` argument. The caller passes
`id: "acme"` and `spec: { name: "site" }` on the selected connection. The component parses `id` with `createdIn.id`, checks the
parent's reach, and verifies the resource type is enabled on the connection. The handler receives the canonical parent
`id` and its parsed `parts`. If supplied, `source` still undergoes its own ID parsing, reach, and enabled-resource checks.

## A connector

`connection.forOrganization` returns account metadata for each connection available to the organization. An installing
server checks organization membership before exposing the list. `connection.ofOrganization` refuses when more than one
connection is available and the caller must choose a connection ID.

```ts
// src/component/connector.ts
export const connector = defineConnector({ providers: [gitHost, staticSiteHost], system, requireAccountActivation: () => false });
// src/component/connection.ts
export const { status, forOrganization, types, schema, options, setupSteps, forget, clearGrants, issue, exportSealed, beginRefresh, reseal, releaseRefresh, expireSignIn, recordSetupStep, configurePasskeySigner, passkeySignerOf } = connector.connection;
export const completeSetupStep: typeof connector.connection.completeSetupStep = connector.connection.completeSetupStep;
export const startSetupStep: typeof connector.connection.startSetupStep = connector.connection.startSetupStep;
export const pollSetupStep: typeof connector.connection.pollSetupStep = connector.connection.pollSetupStep;
export const connect: typeof connector.connection.connect = connector.connection.connect;
export const request: typeof connector.connection.request = connector.connection.request;
export const importSealed: typeof connector.connection.importSealed = connector.connection.importSealed;
export const store: typeof connector.connection.store = connector.connection.store;
export const ofOrganization: typeof connector.connection.ofOrganization = connector.connection.ofOrganization;
export const disconnect: typeof connector.connection.disconnect = connector.connection.disconnect;
export const sealedOf: typeof connector.connection.sealedOf = connector.connection.sealedOf;
export const enableResources: typeof connector.connection.enableResources = connector.connection.enableResources;
export const inspectForEnable: typeof connector.connection.inspectForEnable = connector.connection.inspectForEnable;
export const applyEnabledResources: typeof connector.connection.applyEnabledResources = connector.connection.applyEnabledResources;
// src/component/repositories.ts
export const { create, get, list, update, remove, resolve, archiveLink } = connector.resourceType("repository");
// src/component/schema.ts
export default defineSchema({ ...connectionTables });
```

`system` is a `ConnectorSystem`: how the sign-in is exchanged, refreshed and ended, the narrowest credential it can make
for one job (`issue`), and the functions of each resource type. One system may implement several providers, so they
share one sign-in. System operations use Effect and report failures as `SystemFailure`, or as `signInExpired` when the
outside system no longer accepts the sign-in. Keep credentials out of failure messages.

`requireAccountActivation` says whether each organization stays at the account it first connected until the installing app
calls `connection.activateAdditionalAccounts`. A connector that never holds one back answers false.

### One sign-in for several organizations

`connection.connectShared({ owner, uses, blob, requested })` signs in once for an account and serves each organization in
`uses` with a reach of its own. Each organization's completed setup steps are its own. Signing the same account
in again with another `uses` changes which organizations it serves: every organization left out loses its use and
its completed setup steps in the same Convex transaction that stores the new credential, however many organizations
the sign-in served. `connection.disconnect` with one `organization` takes only that organization off.

A sign-in serves at most 8,000 organizations, so the ones it serves can always be read whole. A longer `uses` is refused
before anything is exchanged. Taking organizations off is never done in part. Each one taken off reads an index range of
`completedSetupSteps` out of the 4,096 index ranges [one Convex transaction may read](https://docs.convex.dev/production/state/limits). Past that, Convex refuses the whole call: the
sign-in answers `the connection couldn't be stored`, ends the credential the system just issued, and changes nothing, so
every organization keeps exactly the access it had. Take them off in smaller steps instead: sign in again leaving out fewer
at a time, or disconnect them one organization each.

Every read that decides who keeps or loses access reads every row, up to 8,000, or refuses the call: the organizations a
sign-in serves and the connections an organization may use (which decide whether another account may attach, and what
`connection.forOrganization` lists). `connection.exportSealed` lists every organization a shared
sign-in serves, so its import serves all of them.

### What the identity declares

Two fields of [the connector's identity](#the-connectors-identity) are rules the organization's server enforces, so every
connector must state them:

| Field | Value | What the server does |
| --- | --- | --- |
| `reach` | `"account"` | A sign-in may act on everything the account can. |
| | `"repositoryOwner"` | A sign-in is limited to the owner of the organization's repositories, as GitHub's is. |
| `passkeySites` | `["www.npmjs.com"]`, or `[]` | The sites the connector may ask the organization's passkey to sign for. It gets a signature for no other. |

### Account status

`connection.forOrganization` gives each account a `status`:

| Status | When |
| --- | --- |
| `Connected` | The sign-in works, and every setup step is done. |
| `SetupIncomplete` | A step a person takes at the outside system isn't done. `missing` names each one. |
| `SignInExpired` | The outside system said the sign-in is no longer valid. |

A system's resource functions, `issue` and `refresh` fail with `signInExpired` only when the outside system says so. A
missing permission, a rate limit, an outage and a timeout are `SystemFailure`. Each connector's README names the answers
that count and cites the system's documentation.

The component then marks the connection, and a new sign-in or a renewal clears the mark. A late failure of an older
credential doesn't mark a newer one. Nothing asks the outside system on a schedule, so a sign-in that ended keeps its
last status until a call finds out.

### Setup steps

`system.setupSteps` lists what a person still has to do at the outside system after signing in, or `[]`. Two kinds are
supported:

- `OrganizationPasskey`: the person adds the organization's passkey as a security key of the account.
- `OrganizationSshKey`: the person adds the organization's SSH public key to the account (for example, as both an
  Authentication Key and a Signing Key on GitHub).

```ts
setupSteps: [{
  _tag: "OrganizationPasskey",
  step: "passkey",
  rpId: "www.npmjs.com",
  guide: ({ organization, account }) => ({ instructions, maybeUrl }),
  prove: ({ token, ctx, connection, organization, account }) => /* succeeds only when the outside system shows the step is done */,
}]
```

`organizationPasskeyStep` builds an `OrganizationPasskey` step, and `organizationSshKeyStep` builds an
`OrganizationSshKey` step, each constraining its link to a validated page at the host's own site, `https://<host>/...`:

```ts
setupSteps: [organizationPasskeyStep({
  step: "passkey",
  rpId: "www.npmjs.com",
  instructions: ({ organization }) => `Click Add Security Key and choose Jive (${organization})`,
  // https://www.npmjs.com/settings/<account>/tfa, with the account's name encoded as one segment
  pagePathSegmentsOf: ({ account }) => Option.some(["settings", account.name, "tfa"]),
  prove: ({ token, ctx, connection, organization, account }) => /* as above */,
})]
```

```ts
setupSteps: [organizationSshKeyStep({
  step: "sshKey",
  host: "github.com",
  keyTitle: ({ organization }) => `Jive - ${organization}`,
  instructions: ({ organization }) => `Add ${organization}'s SSH public key as both an Authentication Key and a Signing Key`,
  pagePathSegmentsOf: () => Option.some(["settings", "ssh", "new"]),
  prove: ({ token, organization, account, sshPublicKey }) => /* succeeds only when the outside system shows sshPublicKey is registered */,
})]
```

The step has no link where `pagePathSegmentsOf` answers none, or where `sitePageUrl` / `passkeySiteUrl` refuses the
path. A connector declared with a `rpId` or `host` that isn't a host name, such as `"https://www.npmjs.com"`, throws
when it loads.

`sitePageUrl({ host, pathSegments })` (and `passkeySiteUrl({ rpId, pathSegments })`) gives `https://<host>/<segments>`
with each segment written as `encodeURIComponent` writes it, so a `/`, `?`, `#` or `@` in an account's name stays inside
its segment. It answers none when the host isn't a lowercase host name with no scheme, port, path or user, or when a
segment is empty, `.` or `..`, or holds a control character. So the link can't lead to another host (`//evil.com`,
`@evil.com`) or step out of the account's page.

`connection.forOrganization` answers each step in `setup`: its instructions, its link, step-specific metadata
(`signerConfigured` for `OrganizationPasskey`, `keyTitle` for `OrganizationSshKey`), and when it was completed.
`connection.completeSetupStep({ connection, organization, step, sshPublicKey? })` runs `prove` and records the step only
if it succeeds. For `OrganizationSshKey` steps, the installing organization server passes its `sshPublicKey` (non-empty);
calling `completeSetupStep` without it is refused before opening the credential. Connector code that proves a step in
another way records it with `recordSetupStep`.

To offer automatic SSH key setup, pass `automate: { start, poll }` to `organizationSshKeyStep`. The account then lists
`canAutomate: true` for that step. The organization server calls `connection.startSetupStep` with the same arguments
as `completeSetupStep`. If the answer is `waiting`, show the user code or OAuth link in `step`, wait `step.pollAfterMs`,
then call `connection.pollSetupStep` with the original arguments and the returned `requestId`. Either action can return
`completed`, which records the step for that organization and account. Manual verification remains available.

Both handlers receive the same inputs as `prove`, and `poll` also receives `requestId`. The connector must bind that ID
to the connection, organization, account and key, verify the approving account, and revoke and discard temporary credentials after use.
Keep secrets out of all reply fields, including links and request IDs. Use a declared refusal code to explain a failure.

To restrict a setup step to specific connection options on a multi-option connector (for example, SSH keys only for
`personal-account` and not `jive-app`), pass a non-empty `methods` array of valid connection option IDs. `connection.forOrganization`,
`connection.completeSetupStep`, `connection.startSetupStep`, `connection.pollSetupStep`, `connection.options`, and the
optional `connection.setupSteps` query scope steps accordingly. `buildFlatSetupSteps` turns a connector option's inputs,
sign-in metadata (`signInHost`, `deviceCodeHasUserCode`), permissions flag, and applicable `SetupStepDescriptor`s into
the ordered flat setup step list rendered by Jive apps and CLIs.

### Signing with the organization's passkey

The organization's server holds the passkey's private key. It gives each connector that declares a site a handle to its
signing function and a random key of that connector's own, through `connection.configurePasskeySigner`. Connector code
calls `signWithOrganizationPasskey(ctx, { organization, rpId, maybeCredentialId, signedBytes })`. The server finds the
connector by its key and signs only for a site that connector declares, whatever the connector asks.

A site that asks for a security key with `navigator.credentials.get` is answered with
`buildOrganizationPasskeyAssertion(ctx, { organization, rpId, origin, challenge, maybeCredentialId })`. It builds the
[WebAuthn assertion](https://www.w3.org/TR/webauthn-3/#sctn-op-get-assertion) a browser at `origin` would send, and has
it signed through `signWithOrganizationPasskey`, so the same site check applies:

| Part of the answer | Holds |
| --- | --- |
| `credentialId` | the id of the passkey that signed |
| `clientDataJSON` | `{"type":"webauthn.get","challenge":"<challenge, base64url>","origin":"<origin>","crossOrigin":false}`, in UTF-8 |
| `authenticatorData` | the SHA-256 of `rpId`, the user-present and user-verified flags (`0x05`) and a zero signature counter: 37 bytes |
| `signature` | ES256 over `authenticatorData` and the SHA-256 of `clientDataJSON`, in ASN.1 DER |

`origin` must be an https origin, written as a URL serializes it, of `rpId`'s site or a subdomain of it, as WebAuthn
allows. Any other origin is refused before the server is asked. The connector posts each part in the form the site's own
page posts, base64url-encoded with `Base64Url.encode` from `effect/encoding`, and decodes the site's challenge with
`Base64Url.decode`. `rawEcdsaToDer` turns a raw 64-byte P-256 signature (`r || s`, as WebCrypto and the server sign) into
that DER, or answers none for any other length.

### What may be absent

A value a connector may not have, or may not be given, is an Effect
[`Option`](https://effect.website/docs/data-types/option/), under a name that starts with `maybe`. The component turns
each into the `null` or the left-out field that its Convex functions store and answer with.

| Where | Field | None means |
| --- | --- | --- |
| `SystemCredential`, and `Credential` from connect code | `maybeExpiresAt` | the credential doesn't end |
| `SystemJobCredential`, which `issue` answers | `maybeExpiresAt` | the system itself says the job's credential doesn't end |
| `SystemPasskeyApproval`, which `create` and `update` may answer | `maybePasskeyId` | the organization still has to register a passkey |
| `SystemFailure` | `maybeCode` | none of the system's declared `refusals` says why |
| `SetupStep`, in what `guide` answers | `maybeUrl` | the outside system has no page for the step on this account |
| `signWithOrganizationPasskey`, `buildOrganizationPasskeyAssertion` | `maybeCredentialId` | the organization's passkey for the site signs, whatever its id |
| `organizationPasskeyStep` | what `pagePathSegmentsOf` answers | the outside system has no page for the step on this account |
| `passkeySiteUrl`, `rawEcdsaToDer` | what they answer | the input is no page of the site, or no 64-byte signature |
| `sealCredential`, `openCredential` | the first argument, `maybeConnectionKey` | `CONNECTION_KEY` isn't set, which is a refusal |

An operation whose definition returns `v.null()` answers nothing (`Effect.void`). What a provider's own validators
describe, such as a resource with a `v.optional` field, is passed on in Convex's form:
[how to write each without `null` or `undefined`](https://github.com/jive-sh/jive-abstract-backend-convex#where-convex-takes-null-or-undefined).
An id format answers an `Option` too: `type.id.parseId(text)` is none for text that is no id.

Every provider a connector implements must be built with `jive-abstract-resource-provider` 0.2.0 or later. `defineConnector`
refuses one whose operations don't say what their `id` names in `authorizeOn` (`"resource"` or `"createdIn"`).

**Never compare an `Option` with `null` or `undefined`.** The comparison compiles and is always false, so a check that
refuses a call would let every call through. The lint that `jive-connector cicd audit` runs refuses both words.

### The connector's identity

`src/client/index.ts` exports the connector's `ConnectorIdentity`: its system, its name, `signIn`, which is
`{ _tag: "NotOffered" }`, `{ _tag: "None" }` (for org-local connectors requiring no external sign-in),
`{ _tag: "Offered", declaration: { inputs, steps, signInHost?, deviceCodeHasUserCode? }, label?, description?, canonicalType? }`,
or `{ _tag: "Options", options }` (each option optionally declaring `canonicalType`, `signInHost`, and
`deviceCodeHasUserCode`), and the `reach` and `passkeySites`
[the organization's server enforces](#what-the-identity-declares). `canonicalTypeOf` and `formatCanonicalConnectionId`
compute canonical `<type>.<vendorId>` connection IDs (defaulting `"default"` to `"account"`). It is plain data, with no
`Option`, so that an organization which imports it bundles none of Effect.

### Dynamic schema discovery (`connection.schema`)

`connection.schema` is a read-only query taking `{}` that returns `Array<{ provider: string; resourceTypes: Array<SerializedResourceType> }>`, serialized with `jive-abstract-resource-provider`'s `serializeValidator`, `serializePropertyValidators`, `serializeSetup`, and `getSegmentedIdMetadata` (plus optional `permissionCapabilities` mapping declared permissions to human-readable capability strings when declared on a resource type). Organization servers, the Jive CLI, and apps can query `connection.schema` on any installed connector to discover its providers, resource types, standard CRUD permissions, optional cross-resource `setup` contracts (`requires`, optional `authorizeAt`, `resourceArguments`, `args`, `returns`, omitted when the resource type declares no `setup`), custom operations, `idParts`, and canonical Convex `ValidatorJSON` schemas without statically importing provider packages. `ConnectorConnectionApi` extends `ConnectionApi` with the typed `schema`, `options`, and optional `setupSteps` function references.

### Device sign-in (`defineDeviceSignIn`)

Connectors using OAuth 2.0 device authorization mount `deviceSignInTable` in their schema and export
`defineDeviceSignIn(...)` from `src/component/deviceSignIn.ts`. `verification` says which pages a sign-in may send a person
to:

- `DeviceVerification.Page({ url: "https://github.com/login/device" })`: one page. Its origin is the only one approved, and
  it is shown when a grant names no page.
- `DeviceVerification.Origins({ origins: ["https://app.maple.dev", "https://app.eu.maple.dev"], maybeDefaultUrl })`: several
  origins, for a system with several regions. A default page is on one of them. With none, each grant names its page.

`begin` starts the system's authorization and answers `{ status: "granted", grant }`, a refusal to show the person as it
is, or `{ status: "failed" }`. `maybeVerificationUrl` and `maybeVerificationUrlComplete` of a grant must be HTTPS, carry no
user or password, and be on an approved origin. Any other page, and an origin that isn't one, is refused, and the sign-in's
reservation is cancelled. `approve` exchanges the device code and answers how that went, as a `DeviceSignInAttempt`.
`validateDeviceCodeGrant(grant, verification)` is exported and shared between runtime `start` and `jive-connector cicd audit`'s
sign-in initiation probe. Individual methods may optionally set `auditProbe: { inputs: { ... } }` to supply probe inputs
(beyond default `Choice` inputs read from `ConnectorIdentity`) or `auditProbe: { skip: "<reason>" }` only for methods
that require deployment-time secrets unavailable during audit.

A server that shows a person each step of a sign-in encodes its replies with `ConnectorSignInResultSchema`, and the app
decodes them with it.

### Connector conformance suite

`jive-abstract-connector` exports `defineConnectorConformanceTests`, `runConnectorConformance`,
`runConnectorSchemaRequestChecks`, and `guardLoopbackOnlyFetch` (pure TypeScript + Effect + `convex/server`, safe in
the main entry without test-runner or Node-only imports):

- `defineConnectorConformanceTests({ name, runner: { describe, test }, setup, maybeTeardown })` registers reusable conformance
  tests that inspect `connection.schema` and automatically test every declared `{ provider, resourceType }`:
  - `connection.request` for each declared resource type individually, all declared resource types combined, empty
    selection, unknown/duplicate selections, and `replacing` diff warnings (verifying omitted resource type labels,
    no false loss warning on identical selections, and cross-org refusal);
  - `connection.forOrganization` account metadata, enabled `resources`, `method`, `status`, and cross-org isolation;
  - cross-org refusal and optional reach enforcement (`maybeOutOfReachCall`), all with zero external HTTP calls;
  - optional `signInExpired` vs transient non-expiry error handling (`maybeExpiryFlow`), setup steps (`maybeSetupStep`),
    runtime `secretsOf` leak refusal (`maybeSecretLeakCheck`), and `connection.disconnect`.
- `guardLoopbackOnlyFetch` blocks off-machine `fetch` calls during unit tests (`test/this-machine-only.ts`).

### Requested resources

A sign-in requests a list of `{ provider, resourceType }` pairs from the providers and resource types declared in
`connection.schema` (or `connection.types`). Each selected type requests
all the permissions it declares. The system's `credentialFor({ requested })` specifies what to ask the outside system
for and explains what the resulting credential can do. Call `connection.request({ requested })` to preview that warning.
When the user is replacing a sign-in for the same account, pass `replacing: { connection, organization }` with the
existing connection ID. The warning also names every enabled resource type the new selection omits.

Pass `requested` through the device or redirect sign-in to `connection.connect` or `connection.connectShared`.
`system.exchange` receives `{ blob, requested, organization, maybeMethod }`. For a shared sign-in, `organization`
is `account:<owner>`. If the caller omits `method`, `maybeMethod` is `Option.none()`.
The exchange reports the resource types the outside system actually granted. The component checks that the credential
covers the selection and stores the selection as the connection's `resources`. `connection.forOrganization` returns
those enabled resource types with the account metadata.

Connections saved by 0.9.0 have no `resources` field. They are read as having every resource type covered by
that system's old fixed sign-in, as declared by `system.legacyResources`. When migrating between components on the
same server, the installing app passes the sealed credential and the types it already covers to
`connection.importSealed`. The destination re-seals the credential for its own system without exchanging it again.

### Enabling covered resources without re-auth (`coversOf` & `connection.enableResources`)

When a connector adds a new resource type whose required scopes or permissions are already granted by an existing
connection's credential, the organization can enable it without an interactive OAuth round-trip via
`connection.enableResources({ connection, organization, resources })`.

External-auth connectors opt in by implementing the optional pure `ConnectorSystem.coversOf({ blob, maybeMethod })` hook
(matching `refresh({ blob })`), which inspects the decrypted `blob` locally with zero network calls and returns the
`ReadonlyArray<ResourceTypeRef>` strictly covered by the credential's already-granted scopes or permissions.

`connection.enableResources` enforces:
- **Fail closed**: returns `{ status: "reauthRequired", missing, request, warning }` when `coversOf` is omitted, when
  `signInExpired` is `true`, when any requested resource type is uncovered, or when `credentialFor` parameters differ
  between the current and merged resource sets.
- **All-or-nothing atomicity**: never partially enables a subset of requested resource types.
- **TOCTOU / CAS guard**: patches `connections.resources` via `applyEnabledResources` only while the connection still
  belongs to `organization` and still holds the exact `sealed` blob inspected (`was === found.sealed`), preventing races
  against a concurrent narrower reconnect.
- **Owner-only shared isolation**: returns `{ status: "missing" }` for nonexistent or unrelated organizations and
  refuses non-owner tenants on shared connections.
- **Secret hygiene**: runs `coversOf` inside a secret-scrubbed boundary so exceptions or malformed replies can never leak
  the credential blob or token secrets.
- **Org-local connectors (`auth: "none"`)**: enable newly requested resource types directly via CAS without `coversOf`
  or `CONNECTION_KEY`.

### The gate

The installing organization server authenticates callers, enforces authorization policy in organization code, and
invokes the connector with `connection` and `organization`. A connection is kept sealed (AES-256-GCM under the
component's `CONNECTION_KEY`). Every function checks, before any of the system's code runs:

1. the id parses: the type's format reads it into parts or refuses it, and the reach check and the system's call all
   use those parts (`create` gets the parsed spec, `update` checks the id it results in). For resource types that
   implement optional `system.resolve`, `get`, `update`, `remove`, and resource-level operations also accept safe opaque
   immutable IDs (up to 256 characters, no whitespace, control characters, `?`, `#`, `\`, or `..`), passing `{ id, parts: {}, reach }`
   to the handler and checking returned resource reach on `get` and `update`;
2. the connection exists and belongs to (or serves) `organization`, in `status`, `disconnect`, `issue`, `resolve`, and `events.poll` too;
3. the resource is in the connection's reach (`reach`, the names the server set when the organization connected; also passed to handlers on `SystemCall.reach` and checkable with `reachIncludes(reach, owner)`);
4. the connection enables the function's resource type.

Every resource module also exports `resolve({ connection, organization, name })`: it parses `name` against the type's
human-readable `id` format, checks organization ownership, reach, and enabled resource types, and either calls the
optional `system.resolve` handler or returns `{ status: "resolved", immutableId: parsed.id }` directly without opening
the credential.

A sign-in that replaces another ends the one before it (`previousNotEnded` says when that failed), and `list` drops what
is outside the reach. Only then is the credential opened, refreshed if it is about to end, and given to the system's code as `token`.
`issue` refuses `*`: it makes a credential for one resource grant (`{ resourceType, instance, permission }`) whose type and
permission the connector declares.

The component checks every response against its declared shape and refuses any response containing a secret from
`secretsOf(token)` by default. A call to the system has 30 seconds. After a refresh the component repeats every check.

Only when a stored credential already grants access to the single requested resource may `system.issue` return
that secret as a job variable. On a `status: "issued"` result, set `allowScopedSecrets` to the exact variable names
that may hold a complete secret, for example `["CONVEX_DEPLOY_KEY"]`. The component removes the list before returning
the credential. It still rejects secrets in variable names, longer strings, unlisted variables, resource responses,
refusal reasons and error messages.

An id's format must rebuild the same id, reach and parts. After a create or list writes parsed parts back into its
arguments, reading those arguments must identify the same place. Operation `idArguments` name a string argument,
its resource type and its permission; each supplied argument is parsed, canonicalized, reach-checked, and checked
against enabled resource types.

Exchange and refresh failures use fixed words, optionally selected by a code in the system's static `refusals` map.
Their raw messages and refusal-shaped success values are never forwarded. Credential expiry must be finite or none;
a renewal that cannot be stored is ended, and a failed refresh releases its lock. Answers containing bytes are
refused, including under an `any` validator. Encoded or split secrets are not detected: the containment check is a
net, and each connector's `secretsOf` implementation and destinations still require review.

The connector's code is trusted: its `ctx` can invoke its component's internal sealed-value functions. If a sealing key
is lost, an owner can disconnect with `forgetUnreadable: true`; the `notEnded` answer warns that the credential may
still be valid at the provider. Ordinary disconnect refuses instead of silently forgetting an unreadable credential.

### Cleanup before disconnect

Use the optional `system.beforeEnd({ ctx, connection, token })` hook to revoke credentials or delete rows your connector
created for that connection. It receives the component's `SystemCtx`, the connection ID and the open sign-in token.
`connection.disconnect` waits for cleanup, then calls `end({ token })` even if cleanup fails or times out.
Make cleanup safe to repeat if disconnect retries. Replacing a credential or detaching an organization from a shared
sign-in skips the hook.

### Connector-owned cleanup

For cleanup that the connector owns, call `connector.maintainStoredResource(ctx, { connection, organization, resourceType, id }, run)`
from trusted provider code. Use the recorded connection, organization, resource type and full canonical resource ID.
The provider must verify the resource's owner and exact remote identity before deleting it. Never expose this method to workflows
or register it as a component function.

Before opening the credential and after each refresh, the method checks that the organization still has access
to that connection, the resource type is enabled and the resource ID is in reach.
The callback receives `{ token }` and returns
`Effect.Effect<void, SystemError>`. The method resolves to `{ status: "maintained" }` or a sanitized refusal.

## Connect code

`src/connect/index.ts` of a connector exports a `Connect`: an Effect program that opens the system's own page in the
person's own browser and succeeds with what the component exchanges. It runs in the Jive extension, which can read and
fill pages, or in the Jive app, which can only open the system's page. The person's part is that page's own one click;
connect code approves nothing for them.

## Upgrading a connector

A new version of this package can add functions to every connector's component, or change what they take and answer. The
connector's committed `src/component/_generated` then no longer describes its component, and its build fails with a line such
as "connection.schema does not have the contract's kind, arguments or return type". To take a new version:

1. Raise `jive-abstract-connector` in `package.json`, and run `bun install`.
2. Run `bun run codegen`, and commit what it changes in `src/component/_generated`.
3. Run `bun run jive:cicd:build`, then `bun run jive:cicd:audit`. The audit needs the build, since the example app imports the
   connector by its package name.

For 0.36.0, exporting `enableResources` (along with its internal helpers `inspectForEnable` and `applyEnabledResources`)
from `src/component/connection.ts` is optional on `ConnectorConnectionApi` for backwards compatibility and recommended
for connectors that implement `ConnectorSystem.coversOf` (or org-local connectors) so newly added resource types covered
by existing grants can be enabled without OAuth re-auth. Re-run `bun run codegen` after exporting `enableResources`.

For 0.35.0, authorization moves to the installing organization server: drop `allow` and `authorized` from
`src/component/connection.ts`, export `clearGrants` and `sealedOf` as shown in [A connector](#a-connector), export
`resolve` from each resource module (`connector.resourceType(...)`), update any system handlers that read `caller` or
`maybeImmutableIds` to read `organization` (and `reach` / optional `resolve` where vendor immutable IDs apply), and
re-run `bun run codegen`. The deprecated `grants` table remains in `connectionTables` during Step 1 so live deployments
can drain legacy rows in bounded batches via `connection.clearGrants({ limit? })` until `{ done: true }` before a
follow-up release removes the table.

For 0.34.0, re-running `bun run codegen` updates `connection.schema` and `connection.options` in `src/component/_generated/component.ts`
with optional `permissionCapabilities`, `canonicalType`, `signInHost`, `deviceCodeHasUserCode`, and `setupSteps` fields.
Exporting `setupSteps` from `src/component/connection.ts` is optional on `ConnectorConnectionApi` for backward compatibility,
and recommended for connectors that declare post-sign-in setup steps.

For 0.32.0, export `startSetupStep` and `pollSetupStep` from `src/component/connection.ts` as shown in
[A connector](#a-connector) before step 2, even if the connector only offers manual setup.

For 0.16.0, step 2 adds twelve lines to `component.ts` in a connector on 0.14.0, one line in one on 0.15.0, and nothing in one
on 0.15.1. None of Jive's own connectors had to change any other code for it. 0.17.0 changes no generated code, so a connector on
0.16.0 only raises its pin. 0.31.1 changes no generated code either, so a connector on 0.31.0 only raises its pin.

## Developing

- `bun run jive:cicd:audit` type-checks, tests, [lints and format-checks](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings)
  this package. The tests run on an in-memory Convex (convex-test) with a sample system that records every call that reached
  it. Every check in the gate has a test that fails without it.
- `test/wire/transcript.json` pins what a connector stores, takes and answers, byte for byte: each function's validators, and
  the documents and replies of one run through every kind of call. Version 0.12.0's code wrote it, and live organizations hold
  such documents, so a change to it needs a migration. 0.14.0 only added to it: the status and setup steps of each account,
  their two tables and five functions, and a connection's optional `signInExpired`.
- `test/created-connector.test.ts` audits a new connector as `jive create connector` and `jive-connector create` make it, and
  with one mistake at a time.
- `src/internal/public/complete-reads.test.ts` runs on an in-memory Convex held to Convex's own transaction limits: with 300
  organizations on one sign-in, or 300 accounts in one organization, organizations taken off lose access and those kept
  keep their updated reach, the gate, the export and the account list see every row, and what can't be done whole is
  refused and changes nothing.
- `tsconfig.json` is this package's own. `tsconfig.package.json` is the one it publishes for connectors to extend.
- Run `jive create connector` to start from the sample connector. Connector packages define the six plan-driven Jive CI/CD
  scripts (`jive:cicd:build:plan`, `jive:cicd:build`, `jive:cicd:audit`, `jive:cicd:deploy:plan`,
  `jive:cicd:upload-artifacts`, `jive:cicd:deploy`) pointing at `jive-connector cicd <hook>`, omit `jive.cicd` and
  `jive:cicd:get-config` (setting `"jive": {}`), and use `jive-connector codegen` and `jive-connector dev` locally:
  - `jive-connector cicd build-plan` validates the connector's `package.json` and prints a `BuildPlan` JSON scheduling
    a `base` build task and post-matrix `assemble` job on `ubuntu-latest`.
  - `jive-connector cicd build` validates `package.json`, emits the component into `dist/package`, checks the
    component implements `ConnectorComponentApi`, and writes `package.schema.json` (matching `jive-connector dev`).
  - `jive-connector cicd deploy-plan` in unified plan mode (`JIVE_DEPLOY_ENVIRONMENT` unset) validates `package.json`,
    reads `JIVE_PIPELINE_CONTEXT`, and prints a `UnifiedDeployPlan` JSON scheduling `Publish Tag latest` on
    `ubuntu-latest` requiring `["NPM_TOKEN"]` for non-private connectors on `COMMIT` / `DIRECT_WORKFLOW_RUN` runs of
    `main` whose version is not yet on npm (or `{"tasks":[],"ordering":"sequential"}` otherwise). When
    `JIVE_DEPLOY_ENVIRONMENT` is set (legacy fallback), it prints `{"deploy":false}` or
    `{"deploy":true,"url":"<npm page>"}`.
  - `jive-connector cicd get-config` remains available during transition for unmigrated connectors that still carry
    `jive.cicd`.
- `jive-connector cicd audit` first validates `package.json`, verifies `"$schema": "./package.schema.json"` is set, and
  checks that `package.schema.json` exists and matches the current schema (failing with instructions to run
  `bun run jive:cicd:build` or `bun run dev` if missing or out of date). It then runs [jive-abstract-library's audit](https://github.com/jive-sh/jive-abstract-library#the-six-hooks)
  on the connector: its type check, its tests, the lint that bans `null` and `undefined`, and the format check. Then it
  enforces `jive-abstract-backend-convex`'s Convex query-scan rules (`no-convex-full-table-scan`,
  `no-convex-unbounded-read`), checks that the committed generated code is current, validates the built
  `jive.connector` manifest, runs the **device sign-in initiation probe** (`audit:sign-in-probe`), and pushes the
  example app with the built package installed to a local Convex backend inside an ephemeral directory outside `dist/`
  (leaving zero temporary files in `dist/`).
  - **`audit:sign-in-probe`**: for connectors exporting `defineDeviceSignIn` from `src/component/deviceSignIn.ts`,
    inspects every declared `{ provider, resourceType }` from `connection.schema` (each individually plus all combined)
    and verifies concurrently (with bounded timeout) that `begin` returns `{ status: "granted", grant }` with an
    approved HTTPS verification URL (zero user credentials, zero account mutations). In CI it is change-scoped through
    `jive-abstract-library`'s import graph (`src/component/deviceSignIn.ts`, `src/component/connector.ts`,
    `src/client/index.ts`); locally it caches a SHA-256 digest of targets, scopes, built JS, and non-secret env vars in
    `dist/.sign-in-probe-cache.json` (bypassed in CI or when `JIVE_CONNECTOR_FORCE_SIGN_IN_PROBE=1`). Set
    `JIVE_CONNECTOR_SKIP_SIGN_IN_PROBE=1` only in strictly offline environments.
  - **`audit:example-app`**: aligned with `jive-abstract-library`'s change detection, skips pushing `example/convex` in
    CI when structural change analysis proves zero dependency changes and zero changes under `src/`, `example/`, or
    `convex.json` (such as docs-only or test-only edits).
  - When `JIVE_CI_STEP_TIMINGS_FILE` is set by Jive's reusable pipeline, `jive-connector`'s build and audit hooks
    record per-sub-step durations (`build:component`, `build:contract`, `build:package-schema`, `audit:package-schema`,
    `audit:check-generated`, `audit:manifest`, `audit:sign-in-probe`, `audit:example-app`, plus `audit:lint-scans` and
    `jive-abstract-library`'s audit sub-steps) via `withCiStepTiming`. A connector needs `@types/bun` in its
    `devDependencies` and this `tsconfig.json`:

  ```json
  { "extends": "jive-abstract-connector/tsconfig.package.json" }
  ```

  It covers every TypeScript file of the connector, its tests included. Before 0.13.0 the hook ran no tests and no lint, so
  a script that ends in `&& bun test` can drop that.
- The build publishes every connector with `"sideEffects": false`, so an app that imports only a connector's identity
  from its main entry bundles that identity and none of the component code behind the entry's other exports. A
  connector's modules must have no import-time side effects: a module imported only for its side effects is dropped.
- A connector with `"private": true` in its `package.json` is never published: the build writes the field into the published
  manifest, `deploy-plan` plans no deploy (`{"tasks":[],"ordering":"sequential"}` in unified plan mode, or
  `{"deploy":false}` in legacy mode) and logs why to stderr without asking npm or requesting `NPM_TOKEN`, and `deploy`
  refuses.
- From 0.10.2 the build writes what an organization needs to install the connector into the published manifest, under
  `jive.connector`:
  - `identity`: the one export of the main entry, `src/client/index.ts`, that is a `ConnectorIdentity`, such as
    `githubIdentity`;
  - `component`: the name the component's `defineComponent` gives it, such as `github`, which an organization mounts
    it under;
  - `environment`: every variable the component declares, in order.

  The build reads them by loading the built main entry and component config in Bun. It fails unless the main entry
  exports exactly one `ConnectorIdentity`, so every connector needs `src/client/index.ts`. A source package.json may
  not set `jive.connector`. An organization's Add connector reads this block from npm, so a connector published by an
  earlier build can be added only after it is rebuilt.
- The build checks the generated `ComponentApi` against all providers declared by the `connector` export of
  `src/component/connector.ts`. Existing packages that call a per-kind CLI such as `jive-resource-provider-git-host` get that
  command from the existing version of their provider package.
- The audit emits declarations for a generated connection against the candidate library API to check that a connector
  can build with installed dependencies.

## Decisions

- **The name**: an abstraction, so `jive-abstract-*` (Alex, 2026-12-02). From 0.3.0 the package has carried this name.
- **The sealed sign-in never leaves the component** (Alex, 2026-11-30: the connector acts "as an authorized github
  CLI", "made secure by having granular access implemented in jive that gates its usage"). So a connector's code gets a
  token only after the gate, and a job gets the narrowest credential the system can make, or none.
- Modules are plural (`repositories`) and deleting is `remove`, since reserved words can't name a Convex function.
- Nothing here is tied to one outside system.
