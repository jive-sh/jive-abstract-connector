# Connector peer checks

Each connector runs `audit:peer-matrix` in hosted CI through its existing `jive-connector cicd audit` script. A connector pinned to an earlier abstract picks up the check when it updates its dependency and lockfile to the release containing this hook. The reusable pipeline and release artifact stay unchanged.

The check starts from the published package built by the current run. It installs the tarball alone to exercise Bun’s automatic peer installation. It also installs the tarball with three sets of direct dependencies.

| Case | Effect and Convex | Source tests |
| --- | --- | --- |
| Minimum | The exact lower bounds of the declared caret ranges | Build, typecheck and full suite |
| Newest | A clean resolution of only those ranges, without the connector’s development pins or lockfile | Build, typecheck and full suite |
| Organization | Effect 4.1.7 and Convex 1.51.0 | Packed consumer check |

For Effect 4.1.7 the fixture declares the same direct `@effect/platform-bun` 4.1.7 dependency as the organization. A newer adapter can require a newer Effect even when the connector still supports 4.1.7. The standalone install remains free of fixture pins. The audit still rejects a nested runtime or an unsatisfied range.

The workflow platform participates when the connector itself declares that peer. An optional dependency of a provider does not make it a requirement of every connector.

Each packed install loads the client and Convex configuration. Each source run uses a fresh copy of the tracked files and keeps the connector’s test preload. The audit checks installed versions and every installed package’s dependency and peer constraints. A nested runtime, a version substitution or an incompatible transitive peer fails the audit. Inspect the reported package path and range before changing a minimum. An override can hide an unsupported runtime.

These fixtures cannot establish which versions an existing organization lockfile installs. The organization must check its own refreshed lockfile and run its hosted audit after publication.
