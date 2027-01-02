/** Where a resource's Convex component lives in its package, as Convex's own component template lays it out. */
export const COMPONENT_DIR = "src/component";
export const COMPONENT_CONFIG_FILE = `${COMPONENT_DIR}/convex.config.ts`;
/** Written by `convex codegen --component-dir`, which needs a running backend, so it is committed like any source. */
export const COMPONENT_GENERATED_DIR = `${COMPONENT_DIR}/_generated`;
/** Optional typed wrapper an installing app imports as the package's main entry. */
export const CLIENT_ENTRYPOINT = "src/client/index.ts";
/** A connector's connect code, which the Jive extension and app import: never part of the component. */
export const CONNECT_ENTRYPOINT = "src/connect/index.ts";
/** A Dynamic Worker connector's ESM source entrypoint bundled into `dist/worker.mjs`. */
export const WORKER_ENTRYPOINT = "src/worker/index.ts";
/** Alternative top-level Dynamic Worker ESM source entrypoint when `src/worker/index.ts` is absent. */
export const WORKER_ENTRYPOINT_FALLBACK = "src/worker.ts";
/** Package-relative path of the emitted self-contained Worker ESM bundle. */
export const WORKER_BUNDLE_RELATIVE_PATH = "dist/worker.mjs";
/** The Convex app that installs the component with `app.use`: its usage example and what audit pushes. */
export const EXAMPLE_APP_DIR = "example/convex";

export const OUTDIR = "dist";
/** The package exactly as it is published: emitted JS and declarations under dist/, the source under src/. */
export const PACKAGE_OUTDIR = `${OUTDIR}/package`;
export const BUILD_TSCONFIG_FILE = `${OUTDIR}/tsconfig.build.json`;
export const CONTRACT_CHECK_FILE = `${OUTDIR}/contract-check.ts`;
export const CONTRACT_TSCONFIG_FILE = `${OUTDIR}/tsconfig.contract.json`;

/**
 * Makes `convex init` configure an anonymous deployment on a local backend the CLI downloads and runs itself,
 * with no Convex account. Every command this abstract runs against a backend uses one, so neither a developer
 * nor CI needs Convex credentials to audit or regenerate a resource.
 */
export const LOCAL_DEPLOYMENT_ENV = { CONVEX_AGENT_MODE: "anonymous" } as const;

/** The Convex release scaffolded packages start on; 1.39.0 added component environment variables. */
export const CONVEX_VERSION_RANGE = "^1.48.0";
export const TYPESCRIPT_VERSION_RANGE = "^5.9.3";
/** The shared tsconfig names Bun's types, which tests and Convex's web globals use. */
export const BUN_TYPES_VERSION_RANGE = "^1.3.14";
