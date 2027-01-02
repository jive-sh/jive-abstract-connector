# jive-connector-example

A Jive resource: a Convex component, `exampleConnector`, published to npm. It extends
`jive-abstract-connector`, whose `jive-connector` CLI builds, audits and publishes it.

## Install it in a Convex app

```ts
// convex/convex.config.ts
import exampleConnector from "jive-connector-example/convex.config.js";

const app = defineApp();
app.use(exampleConnector); // pass { env: { ... } } if the component declares environment variables
export default app;
```

The app then calls its functions through `components.exampleConnector`. `example/convex` is a working example.

The app supplies Convex and Effect. Keep their ranges in `peerDependencies` and pin the versions used for
tests in `devDependencies`.

## Work on it

- `src/component/` is the component. After changing its functions, run `bun run codegen`, which regenerates
  `src/component/_generated` against a local Convex backend (no Convex account needed). Commit the result.
- `src/client/index.ts` is the package's main entry. It exports the connector's identity, `exampleConnectorIdentity`.
  The build records that export's name, the component's name and its environment variables in the published
  package.json's `jive.connector`, which an organization reads to install the connector.
- `bun run jive:cicd:build` validates `package.json`, emits the package into `dist/package`, and writes
  `package.schema.json` (matching `bun run dev`). `bun run jive:cicd:audit` validates `package.json` and
  `package.schema.json`, type-checks the package, runs its tests, lints it, checks its formatting, checks that the
  committed generated code is current, validates the built manifest, probes `defineDeviceSignIn` initiation for every
  declared resource type when present, and pushes `example/convex` with the built package installed to a local backend
  in an ephemeral directory outside `dist/`.
- Use `defineConnectorConformanceTests` from `jive-abstract-connector` in your test suite to verify `connection.schema`,
  `connection.request` (every declared resource type individually, combined, empty, invalid, and `replacing` diff
  warnings), `connection.forOrganization`, organization/reach isolation, `signInExpired` handling, and `secretsOf` leak
  rejection.
- The lint bans `null` and `undefined`: a value that may be absent is Effect's `Option`.
- A push to `main` publishes the version in package.json to npm, so bump it with every change meant for `main`.
