# jive-abstract-connector

What every Jive **connector** is written against. A connector links an organization to one outside system (GitHub, npm,
Jira): a Convex component that holds the organization's sign-in to that system and acts with it, and the code that
makes the sign-in. Jive's server (`@jive-sh/server`) installs the component and decides who is asking.

| Package | Is |
| --- | --- |
| `jive-abstract-connector` | This: the provider declaration, the shared functions, sealing, the connect types |
| A provider abstract, such as `jive-abstract-connector-git-host` | One kind of outside system: its resource types, each with its functions and permissions. It depends on this package, and its CLI drops "abstract" (`jive-connector-git-host`) |
| A connector, such as `jive-connector-git-host-github` | An implementation of one provider for one system. It depends on its provider abstract |

Package names follow Jive's conventions (`jive-abstract-*` for abstractions, `jive-connector-*` for connectors; Alex,
2026-12-02). Which provider a connector implements is its dependency, never read from its name.

## A provider

`defineProvider` declares the resource types, each from Convex validators: what `create` is asked for (`spec`), what the
system has (`resource`), what `update` may change, what `list` is limited to, the permissions an organization may
grant, the permission each function needs, and the type's own operations. The provider is the single source of the
contract type a connector's generated API is checked against (`ProviderComponentApi`).

## A connector

`connection.forOrganization` returns account metadata for each connection available to the organization. An installing
server checks organization membership before exposing the list. `connection.ofOrganization` refuses when more than one
connection is available and the caller must choose a connection ID.

```ts
// src/component/connector.ts
export const connector = defineConnector({ providers: [gitHost], system });
// src/component/connection.ts
export const { connect, store, status, ofOrganization, forOrganization, types, disconnect, forget, allow, issue, authorized, sealedOf, beginRefresh, reseal, releaseRefresh } = connector.connection;
// src/component/repositories.ts
export const { create, get, list, update, remove, archiveLink } = connector.resourceType("repository");
// src/component/schema.ts
export default defineSchema({ ...connectionTables });
```

`system` is a `ConnectorSystem`: how the sign-in is exchanged, refreshed and ended, the narrowest credential it can make
for one job (`issue`), and the functions of each resource type. One system may implement several providers, so they
share one sign-in. Each function is an Effect that fails with a `SystemFailure`, whose message never carries a
credential.

### The gate

A connection is kept sealed (AES-256-GCM under the component's `CONNECTION_KEY`), and no function answers with what it
seals. Every function checks, before any of the system's code runs:

1. the id parses: the type's format reads it into parts or refuses it, and the grant, the reach and the system's call all
   use those parts (`create` gets the parsed spec, `update` needs the same for the id it results in);
2. the connection exists and belongs to the caller's organization, in `allow`, `status` and `disconnect` too;
3. the resource is in the connection's reach (`reach`, the names the server set when the organization connected);
4. the caller's holder has a grant of the permission the function declares, on that resource or on every one (`*`).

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

## Connect code

`src/connect/index.ts` of a connector exports a `Connect`: an Effect program that opens the system's own page in the
person's own browser and succeeds with what the component exchanges. It runs in the Jive extension, which can read and
fill pages, or in the Jive app, which can only open the system's page. The person's part is that page's own one click;
connect code approves nothing for them.

## Developing

- `bun run jive:cicd:audit` type-checks and runs the tests, on an in-memory Convex (convex-test) with a sample system
  that records every call that reached it. Every check in the gate has a test that fails without it.
- `tools/provider-abstract.ts` builds a provider abstract's CLI. It ships as source and is imported from a provider
  abstract's entrypoint; the library code a component bundles never imports it.
- The audit emits declarations from a generated connection against the pinned published 0.5.0 connector, so its
  exported function types remain portable when a connector builds from installed dependencies.

## Decisions

- **The name**: an abstraction, so `jive-abstract-*` (Alex, 2026-12-02). From 0.3.0 the package has carried this name.
- **The sealed sign-in never leaves the component** (Alex, 2026-11-30: the connector acts "as an authorized github
  CLI", "made secure by having granular access implemented in jive that gates its usage"). So a connector's code gets a
  token only after the gate, and a job gets the narrowest credential the system can make, or none.
- Modules are plural (`repositories`) and deleting is `remove`, since reserved words can't name a Convex function.
- Nothing here is tied to one outside system.
