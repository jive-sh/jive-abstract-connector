# jive-abstract-connector

What every Jive **connector** is written against. A connector links an organization to one outside system, such as
GitHub, npm or Jira. Its Convex component keeps one sign-in sealed and uses it to serve the resources that account
offers. This package supplies the provider contract, sign-in and permission checks, and the CLI that builds and
publishes connectors. The organization server installs the component and checks who is asking.

| Package | Is |
| --- | --- |
| `jive-abstract-connector` | The shared library and `jive-connector` CLI |
| `jive-abstract-resource-provider-<kind>` | The resource types, functions and permissions for a kind of system, such as `jive-abstract-resource-provider-git-host` |
| `jive-connector-<system>` | The component implementing every provider its account offers. For example, `jive-connector-github` implements the git-host and static-site-host providers with one sign-in |

## A provider

`defineProvider` declares the resource types, each from Convex validators: what `create` is asked for (`spec`), what the
system has (`resource`), what `update` may change, what `list` is limited to, the permissions an organization may
grant, the permission each function needs, and the type's own operations. Each type also requires a plural `label`,
such as “Repositories”, and a one-line `description`. `connection.offers` returns those fields with the provider,
resource type and permissions for each type the connector implements.

### Operations on a creation parent

By default, a custom operation takes the resource's `id`. Set `authorizeAt: "createdIn"` when the operation acts on
the parent where the resource is created. For example, if repositories are created in organizations, a caller can
preview an import into `acme` before the new repository has an ID.

```ts
operations: {
  previewImport: {
    authorizeAt: "createdIn",
    requires: "read",
    args: { spec: v.object({ name: v.string() }), source: v.optional(v.string()) },
    idArguments: [{ argument: "source", resourceType: "repository", permission: "read" }],
    returns: v.null(),
  },
}
```

Only custom operations with `authorizeAt: "createdIn"` can declare a `spec` argument. The caller passes
`id: "acme"` and `spec: { name: "site" }` on the selected connection. The component parses `id` with `createdIn.id`, checks the
parent's reach and requires a grant of `read` on the repository type naming exactly `acme`. A grant on `*`, another
organization or an individual repository cannot authorize the operation. The handler receives the canonical parent
`id` and its parsed `parts`. If supplied, `source` still needs its own repository permission and reach checks.

## A connector

`connection.forOrganization` returns account metadata for each connection available to the organization. An installing
server checks organization membership before exposing the list. `connection.ofOrganization` refuses when more than one
connection is available and the caller must choose a connection ID.

```ts
// src/component/connector.ts
export const connector = defineConnector({ providers: [gitHost, staticSiteHost], system });
// src/component/connection.ts
export const { offers, status, forOrganization, types, forget, allow, issue, sealedOf, exportSealed, beginRefresh, reseal, releaseRefresh } = connector.connection;
export const connect: typeof connector.connection.connect = connector.connection.connect;
export const request: typeof connector.connection.request = connector.connection.request;
export const importSealed: typeof connector.connection.importSealed = connector.connection.importSealed;
export const store: typeof connector.connection.store = connector.connection.store;
export const ofOrganization: typeof connector.connection.ofOrganization = connector.connection.ofOrganization;
export const disconnect: typeof connector.connection.disconnect = connector.connection.disconnect;
export const authorized: typeof connector.connection.authorized = connector.connection.authorized;
// src/component/repositories.ts
export const { create, get, list, update, remove, archiveLink } = connector.resourceType("repository");
// src/component/schema.ts
export default defineSchema({ ...connectionTables });
```

`system` is a `ConnectorSystem`: how the sign-in is exchanged, refreshed and ended, the narrowest credential it can make
for one job (`issue`), and the functions of each resource type. One system may implement several providers, so they
share one sign-in. System operations use Effect and report failures as `SystemFailure`. Keep credentials out of
failure messages.

### Requested resources

A sign-in requests a list of `{ provider, resourceType }` pairs from `connection.offers`. Each selected type requests
all the permissions it declares. The system's `credentialFor({ requested })` specifies what to ask the outside system
for and explains what the resulting credential can do. Call `connection.request({ requested })` to preview that warning.
When the user is replacing a sign-in for the same account, pass `replacing: { connection, organization }` with the
existing connection ID. The warning also names every enabled resource type the new selection omits.

Pass `requested` through the device or redirect sign-in to `connection.connect` or `connection.connectShared`. The
exchange reports the resource types the outside system actually granted. The component checks that the credential
covers the selection and stores the selection as the connection's `resources`. `connection.forOrganization` returns
those enabled resource types with the account metadata.

Connections saved by 0.9.0 have no `resources` field. They are read as having every resource type covered by
that system's old fixed sign-in, as declared by `system.legacyResources`. When migrating between components on the
same server, the installing app passes the sealed credential and the types it already covers to
`connection.importSealed`. The destination re-seals the credential for its own system inside the component.

### The gate

A connection is kept sealed (AES-256-GCM under the component's `CONNECTION_KEY`), and no function answers with what it
seals. Every function checks, before any of the system's code runs:

1. the id parses: the type's format reads it into parts or refuses it, and the grant, the reach and the system's call all
   use those parts (`create` gets the parsed spec, `update` needs the same for the id it results in);
2. the connection exists and belongs to the caller's organization, in `allow`, `status` and `disconnect` too;
3. the resource is in the connection's reach (`reach`, the names the server set when the organization connected);
4. the caller's holder has the required permission on the target or on every instance (`*`), with an exact grant
   required for [operations on a creation parent](#operations-on-a-creation-parent);
5. the connection enables the function's resource type.

A sign-in that replaces another ends the one before it (`previousNotEnded` says when that failed), and `list` drops what
is outside the reach. Only then is the credential opened, refreshed if it is about to end, and given to the system's code as `token`. `list`
needs the grant on `*`. `issue` refuses `*`: it makes a credential for one resource. A grant is
`{ resourceType, instance, permission }` and belongs to a holder (a code repository's deploy job, a workflow, an
account); the server writes them with `allow`. A grant may pin the system's own lasting id (`immutableId`), which the
system's code compares, so a name that is reused isn't granted.

What the system's code throws, fails with or answers is checked before it leaves: an answer must have its declared shape
and hold none of the token's secrets (`secretsOf`), a call to the system has 30 seconds, and a refresh is followed by
every check again.

An id's format must rebuild the same id, reach and parts. After a create or list writes parsed parts back into its
arguments, reading those arguments must identify the same place. Operation `idArguments` name a string argument,
its resource type and its permission. A grant records whether it names a resource, a creation place or every resource;
an ambiguous spelling is refused. A call's `immutableIds` contains every pin on its primary id, or null if any matching
grant is unpinned. A pinned secondary id is refused because the system cannot compare it through this interface.

Exchange and refresh failures use fixed words, optionally selected by a code in the system's static `refusals` map.
Their raw messages and refusal-shaped success values are never forwarded. Credential expiry must be finite or null;
a renewal that cannot be stored is ended, and a failed refresh releases its lock. Answers containing bytes are
refused, including under an `any` validator. Encoded or split secrets are not detected: the containment check is a
net, and each connector's `secretsOf` implementation and destinations still require review.

The connector's code is trusted: its `ctx` can invoke its component's internal sealed-value functions. If a sealing key
is lost, an owner can disconnect with `forgetUnreadable: true`; the `notEnded` answer warns that the credential may
still be valid at the provider. Ordinary disconnect refuses instead of silently forgetting an unreadable credential.

### Cleanup after a grant ends

For cleanup that the connector owns, call `connector.withStoredConnection(ctx, { connection, organization, resourceType, id }, run)`
from trusted provider code. Use the recorded connection, organization, resource type and full canonical resource ID.
The provider must verify the resource's owner and exact remote identity before deleting it. Never expose this method to workflows
or register it as a component function.

Before opening the credential and after each refresh, the method checks that the organization still has access
to that connection, the resource type is enabled and the resource ID is in reach.
It neither requires nor creates a holder grant. The callback receives `{ token }` and returns
`Effect.Effect<null, SystemFailure>`. The method resolves to `null` or a sanitized refusal.

## Connect code

`src/connect/index.ts` of a connector exports a `Connect`: an Effect program that opens the system's own page in the
person's own browser and succeeds with what the component exchanges. It runs in the Jive extension, which can read and
fill pages, or in the Jive app, which can only open the system's page. The person's part is that page's own one click;
connect code approves nothing for them.

### Declarative extension page flows

Connectors can declare MV3-safe browser page flows as structured data on `ConnectorConnectDeclaration.extensionFlows`
(without raw JavaScript or `eval`) so `@jive-sh/extension` can load and execute page guidance and allow-listed actions
dynamically, and `@jive-sh/app` can read `requiresSecurityKey` and `mobilePasskeyProviderSupported` to prompt desktop
web users to install the Jive extension or mobile users to enable the Jive Passkey Provider.

- **Types:** `ExtensionPageFlow`, `ExtensionPageFlowStep` (`open`, `waitFor`, `guide`, `click`, `fill`, `select`,
  `securityKey`, `done`), `OpenStep`, `WaitForStep`, `GuideStep`, `GuideHighlight`, `ClickStep`, `FillStep`,
  `SelectStep`, `SecurityKeyStep`, `SecurityKeyCeremony`, `SecurityKeyCeremonyKind`, `DoneStep`, `WaitForCondition`,
  `LabelMatcher`, `LabelMatchMode`, `AccessibleControlRole`, `ForbiddenClickTerm`, `SafeTemplateVariable`.
- **Effect Schemas:** `ExtensionPageFlowSchema`, `ExtensionPageFlowStepSchema`, `WaitForConditionSchema`,
  `LabelMatcherSchema`, `LabelMatchModeSchema`, `AccessibleControlRoleSchema`.
- **Convex validators:** `extensionPageFlow`, `extensionPageFlowStep`, `waitForCondition`, `labelMatcher`,
  `labelMatchMode`, `accessibleControlRole`.
- **Validation & safety helpers:** `validateExtensionPageFlow`, `validateExtensionPageFlows`, `isForbiddenClickLabel`,
  `isValidRpIdForOrigins`, `renderFlowTemplate`, `FORBIDDEN_CLICK_TERMS`, `SAFE_TEMPLATE_VARIABLES`,
  `ACCESSIBLE_CONTROL_ROLES`.

Validation fails closed on unknown excess properties, non-canonical or non-HTTPS `allowedOrigins`, `open` URLs outside
`allowedOrigins` or carrying credentials/path traversal, disallowed template variables outside
`SAFE_TEMPLATE_VARIABLES`, `click` labels matching `FORBIDDEN_CLICK_TERMS` (`remove`, `delete`, `disable`, `turn off`,
`deactivate`, `reset`, `revoke`, `replace`, `sign out`, `log out`), `securityKey` `rpId` values outside
`allowedOrigins`, empty `steps`, or flows not ending in a `done` step. When a connector declares `connect.extensionFlows`,
the build validates them fail-closed and writes non-empty flows into `jive.connector.extensionFlows`.

## Developing

- `bun run jive:cicd:audit` type-checks and runs the tests, on an in-memory Convex (convex-test) with a sample system
  that records every call that reached it. Every check in the gate has a test that fails without it.
- Run `jive create connector` to start from the sample connector. Connector packages call `jive-connector cicd <hook>`
  from their six Jive CI/CD scripts, and use `jive-connector codegen` and `jive-connector dev` locally.
- The build publishes every connector with `"sideEffects": false`, so an app that imports only a connector's identity
  from its main entry bundles that identity and none of the component code behind the entry's other exports. A
  connector's modules must have no import-time side effects: a module imported only for its side effects is dropped.
- From 0.10.2 the build writes what an organization needs to install the connector into the published manifest, under
  `jive.connector`:
  - `identity`: the one export of the main entry, `src/client/index.ts`, that is a `ConnectorIdentity`, such as
    `githubIdentity`;
  - `component`: the name the component's `defineComponent` gives it, such as `github`, which an organization mounts
    it under;
  - `environment`: every variable the component declares, in order;
  - `extensionFlows` (optional): validated declarative `ExtensionPageFlow` entries declared on
    `identity.connect.extensionFlows`, omitted when the connector declares none.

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
