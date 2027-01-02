import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Option, Record, Result, Schema } from "effect";
import { CONNECTOR_READY_TIMEOUT_MS_ENV_VAR } from "jive-abstract-connector";
import {
  BuildPlan,
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
  CI_TELEMETRY_DISABLED_ENV,
  DeployPlan,
  UnifiedDeployPlan,
  currentEnvironment,
  type PipelineContext,
} from "jive-abstract-library";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import packageJsonSelf from "../package.json";
import templatePackageJson from "../src/template/package.json";
import { connectorAbstract } from "../src/internal/cli/abstract";
import { computeConnectorBuildPlan, isEligibleForNpmPublish, toUnifiedNpmDeployPlan } from "../tools/resource-cli/commands/cicd";
import type { IPackageIndexWait, WaitForReleaseReadyInput } from "../tools/resource-cli/modules/package-index-wait/interface";
import { waitForPublishedConnectorReadiness, workerBundleMainModuleOf } from "../tools/resource-cli/modules/release/impl";
import { PackageJsonSchema } from "../tools/resource-cli/public/manifest";
import { commonScaffoldFiles } from "../tools/resource-cli/public/scaffold";

/** End-to-end and unit tests for `jive-connector cicd build-plan`, unified `deploy-plan`, and legacy fallback hooks. */

const TIMEOUT_MS = 60_000;
const CLI = resolve(import.meta.dir, "../src/entrypoints/jive-connector.ts");
const scratchParent = resolve(import.meta.dir, "../.scratch");
mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, "cicd-plan-"));

let registryRequests = 0;
let registryStatus = 404;

const PUBLISHED_PACKUMENT = JSON.stringify({
  name: "jive-connector-acme",
  "dist-tags": { latest: "0.1.0" },
  versions: { "0.1.0": { name: "jive-connector-acme", version: "0.1.0" } },
});

const registry = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => {
    registryRequests += 1;
    return new Response(registryStatus === 200 ? PUBLISHED_PACKUMENT : "{}", {
      status: registryStatus,
      headers: { "content-type": "application/json" },
    });
  },
});

beforeEach(() => {
  registryRequests = 0;
  registryStatus = 404;
});

afterAll(() => {
  registry.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

const MAIN_COMMIT_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "acme", name: "jive-connector-acme" },
  sourceBranch: "main",
  sourceCommitSha: "0123456789abcdef0123456789abcdef01234567",
  event: { type: "COMMIT" },
};

const MAIN_DISPATCH_CONTEXT: PipelineContext = {
  ...MAIN_COMMIT_CONTEXT,
  event: { type: "DIRECT_WORKFLOW_RUN" },
};

const FEATURE_COMMIT_CONTEXT: PipelineContext = {
  ...MAIN_COMMIT_CONTEXT,
  sourceBranch: "verify/build-plan-aot",
};

const PULL_REQUEST_CONTEXT: PipelineContext = {
  ...MAIN_COMMIT_CONTEXT,
  sourceBranch: "feature/plan-mode",
  event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
};

const LEGACY_JIVE_CICD = {
  cicd: {
    deploy: { verb: "Publish Tag", branches: { main: ["latest"] }, previews: false, sequentially: true },
    runsOnPullRequests: true,
    runsOn: "ubuntu-latest",
    requiredSecrets: ["NPM_TOKEN"],
  },
};

const ManifestFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeBuildPlanStrict = Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" });
const decodeUnifiedDeployPlanStrict = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" });
const decodeLegacyDeployPlanStrict = Schema.decodeUnknownSync(Schema.fromJsonString(DeployPlan), { onExcessProperty: "error" });

function makeConnectorDir(input: { readonly name: string; readonly overrides: Readonly<Record<string, unknown>> }): string {
  const dir = join(scratch, input.name);
  mkdirSync(join(dir, "dist/package"), { recursive: true });
  const files = commonScaffoldFiles(connectorAbstract, { packageName: "jive-connector-acme", componentName: "acme" });
  const base = Schema.decodeUnknownSync(ManifestFile)(Option.getOrThrow(Record.get(files, "package.json")));
  const manifest = { ...base, publishConfig: { registry: registry.url.href }, ...input.overrides };
  for (const path of ["package.json", "dist/package/package.json"]) {
    writeFileSync(join(dir, path), JSON.stringify(manifest));
  }
  return dir;
}

const ISOLATED_CI_ENV_VARS = new Set([
  "NPM_TOKEN",
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "JIVE_DEPLOY_ENVIRONMENT",
  "JIVE_PIPELINE_CONTEXT",
  "JIVE_PACKAGE_INDEX_URL",
  "JIVE_CONNECTOR_READY_TIMEOUT_MS",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
]);

async function runHook(input: {
  readonly connector: string;
  readonly hook: string;
  readonly maybeContext: Option.Option<PipelineContext>;
  readonly maybeEnvironment: Option.Option<string>;
}) {
  const env: Record<string, string> = {
    ...Record.filter(currentEnvironment(), (_, name) => !ISOLATED_CI_ENV_VARS.has(name)),
    [CI_TELEMETRY_DISABLED_ENV]: "1",
    TMPDIR: scratch,
  };
  if (Option.isSome(input.maybeContext)) {
    env["JIVE_PIPELINE_CONTEXT"] = JSON.stringify(input.maybeContext.value);
  }
  if (Option.isSome(input.maybeEnvironment)) {
    env["JIVE_DEPLOY_ENVIRONMENT"] = input.maybeEnvironment.value;
  }
  const child = Bun.spawn(["bun", CLI, "cicd", input.hook], {
    cwd: input.connector,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

describe("connector build-plan and deploy-plan helpers", () => {
  test("computeConnectorBuildPlan produces a valid BuildPlan with strict excess-property checking", () => {
    const plan = computeConnectorBuildPlan();
    expect(Schema.decodeUnknownSync(BuildPlan, { onExcessProperty: "error" })(plan)).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  });

  test.each([
    { name: "COMMIT on main", context: MAIN_COMMIT_CONTEXT, expected: true },
    { name: "DIRECT_WORKFLOW_RUN on main", context: MAIN_DISPATCH_CONTEXT, expected: true },
    { name: "COMMIT on feature branch", context: FEATURE_COMMIT_CONTEXT, expected: false },
    { name: "PULL_REQUEST targeting main", context: PULL_REQUEST_CONTEXT, expected: false },
  ])("isEligibleForNpmPublish is $expected for $name", ({ context, expected }) => {
    expect(isEligibleForNpmPublish(context)).toBe(expected);
  });

  test("toUnifiedNpmDeployPlan formats publish and no-op decisions against UnifiedDeployPlan", () => {
    const publish = toUnifiedNpmDeployPlan({ deploy: true, url: "https://www.npmjs.com/package/jive-connector-acme/v/0.1.0" });
    expect(Schema.decodeUnknownSync(UnifiedDeployPlan, { onExcessProperty: "error" })(publish)).toEqual({
      tasks: [
        {
          name: "Publish Tag latest",
          environment: "latest",
          url: "https://www.npmjs.com/package/jive-connector-acme/v/0.1.0",
          runsOn: "ubuntu-latest",
          requiredSecrets: ["NPM_TOKEN"],
        },
      ],
      ordering: "sequential",
    });

    const skipped = toUnifiedNpmDeployPlan({ deploy: false });
    expect(Schema.decodeUnknownSync(UnifiedDeployPlan, { onExcessProperty: "error" })(skipped)).toEqual({
      tasks: [],
      ordering: "sequential",
    });
  });
});

describe("manifest schema and package migration", () => {
  test("jive-abstract-connector and its template use jive:cicd:build:plan and omit jive.cicd and jive:cicd:get-config", () => {
    expect(packageJsonSelf.scripts["jive:cicd:build:plan"]).toBe("jive-abstraction cicd build-plan");
    expect(Object.keys(packageJsonSelf.scripts)).not.toContain("jive:cicd:get-config");
    expect(Object.keys(packageJsonSelf.jive)).not.toContain("cicd");

    expect(templatePackageJson.scripts["jive:cicd:build:plan"]).toBe("jive-connector cicd build-plan");
    expect(Object.keys(templatePackageJson.scripts)).not.toContain("jive:cicd:get-config");
    expect(Object.keys(templatePackageJson.jive)).not.toContain("cicd");
    expect(Schema.decodeUnknownSync(PackageJsonSchema)(templatePackageJson).name).toBe("jive-connector-example");
  });

  test("PackageJsonSchema refuses a legacy manifest without jive:cicd:build:plan when jive.cicd is omitted", () => {
    const legacyScripts = {
      "jive:cicd:get-config": "jive-connector cicd get-config",
      "jive:cicd:build": "jive-connector cicd build",
      "jive:cicd:audit": "jive-connector cicd audit",
      "jive:cicd:deploy:plan": "jive-connector cicd deploy-plan",
      "jive:cicd:upload-artifacts": "jive-connector cicd upload-artifacts",
      "jive:cicd:deploy": "jive-connector cicd deploy",
    };
    const withoutCicd = { ...templatePackageJson, scripts: legacyScripts, jive: {} };
    expect(() => Schema.decodeUnknownSync(PackageJsonSchema)(withoutCicd)).toThrow(`jive.cicd is required when scripts does not define "jive:cicd:build:plan"`);

    const withCicd = { ...templatePackageJson, scripts: legacyScripts, jive: LEGACY_JIVE_CICD };
    expect(Option.isSome(Schema.decodeUnknownSync(PackageJsonSchema)(withCicd).jive.cicd)).toBe(true);
  });
});

describe("jive-connector cicd CLI hooks", () => {
  test(
    "build-plan validates the connector manifest and emits a strict BuildPlan with or without JIVE_PIPELINE_CONTEXT",
    async () => {
      const connector = makeConnectorDir({ name: "build-plan-valid", overrides: {} });
      for (const maybeContext of [Option.none(), Option.some(MAIN_COMMIT_CONTEXT), Option.some(PULL_REQUEST_CONTEXT)]) {
        const result = await runHook({ connector, hook: "build-plan", maybeContext, maybeEnvironment: Option.none() });
        expect(result.exitCode).toBe(0);
        expect(decodeBuildPlanStrict(result.stdout)).toEqual({
          tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
          ordering: "parallel",
        });
      }
    },
    TIMEOUT_MS,
  );

  test(
    "build-plan fails when the connector manifest violates connector rules",
    async () => {
      const invalid = makeConnectorDir({ name: "build-plan-invalid", overrides: { peerDependencies: {} } });
      const result = await runHook({ connector: invalid, hook: "build-plan", maybeContext: Option.none(), maybeEnvironment: Option.none() });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`"convex" must be in peerDependencies`);
    },
    TIMEOUT_MS,
  );

  test(
    "unified deploy-plan plans Publish Tag latest for unpublished main COMMIT and DIRECT_WORKFLOW_RUN",
    async () => {
      const connector = makeConnectorDir({ name: "unified-publish", overrides: {} });
      for (const context of [MAIN_COMMIT_CONTEXT, MAIN_DISPATCH_CONTEXT]) {
        const result = await runHook({ connector, hook: "deploy-plan", maybeContext: Option.some(context), maybeEnvironment: Option.none() });
        expect(result.exitCode).toBe(0);
        expect(decodeUnifiedDeployPlanStrict(result.stdout)).toEqual({
          tasks: [
            {
              name: "Publish Tag latest",
              environment: "latest",
              url: "https://www.npmjs.com/package/jive-connector-acme/v/0.1.0",
              runsOn: "ubuntu-latest",
              requiredSecrets: ["NPM_TOKEN"],
            },
          ],
          ordering: "sequential",
        });
      }
      expect(registryRequests).toBeGreaterThan(0);
    },
    TIMEOUT_MS,
  );

  test(
    "unified deploy-plan returns empty tasks when the version is already published on npm",
    async () => {
      registryStatus = 200;
      const connector = makeConnectorDir({ name: "unified-already-published", overrides: {} });
      const result = await runHook({ connector, hook: "deploy-plan", maybeContext: Option.some(MAIN_COMMIT_CONTEXT), maybeEnvironment: Option.none() });
      expect(result.exitCode).toBe(0);
      expect(decodeUnifiedDeployPlanStrict(result.stdout)).toEqual({ tasks: [], ordering: "sequential" });
      expect(registryRequests).toBeGreaterThan(0);
    },
    TIMEOUT_MS,
  );

  test(
    "unified deploy-plan skips non-main commits and pull requests without querying npm",
    async () => {
      const connector = makeConnectorDir({ name: "unified-ineligible", overrides: {} });
      for (const context of [FEATURE_COMMIT_CONTEXT, PULL_REQUEST_CONTEXT]) {
        const result = await runHook({ connector, hook: "deploy-plan", maybeContext: Option.some(context), maybeEnvironment: Option.none() });
        expect(result.exitCode).toBe(0);
        expect(decodeUnifiedDeployPlanStrict(result.stdout)).toEqual({ tasks: [], ordering: "sequential" });
        expect(result.stderr).toContain("Skipping npm publish");
      }
      expect(registryRequests).toBe(0);
    },
    TIMEOUT_MS,
  );

  test(
    "unified deploy-plan skips private connectors on main without querying npm",
    async () => {
      const connector = makeConnectorDir({ name: "unified-private", overrides: { private: true } });
      const result = await runHook({ connector, hook: "deploy-plan", maybeContext: Option.some(MAIN_COMMIT_CONTEXT), maybeEnvironment: Option.none() });
      expect(result.exitCode).toBe(0);
      expect(decodeUnifiedDeployPlanStrict(result.stdout)).toEqual({ tasks: [], ordering: "sequential" });
      expect(result.stderr).toContain("jive-connector-acme is marked private in its package.json, so it is never published");
      expect(registryRequests).toBe(0);
    },
    TIMEOUT_MS,
  );

  test(
    "legacy deploy-plan (JIVE_DEPLOY_ENVIRONMENT set) and legacy get-config remain working during transition",
    async () => {
      const legacyScripts = {
        "jive:cicd:get-config": "jive-connector cicd get-config",
        "jive:cicd:build": "jive-connector cicd build",
        "jive:cicd:audit": "jive-connector cicd audit",
        "jive:cicd:deploy:plan": "jive-connector cicd deploy-plan",
        "jive:cicd:upload-artifacts": "jive-connector cicd upload-artifacts",
        "jive:cicd:deploy": "jive-connector cicd deploy",
      };
      const legacyConnector = makeConnectorDir({ name: "legacy-connector", overrides: { scripts: legacyScripts, jive: LEGACY_JIVE_CICD } });

      const config = await runHook({ connector: legacyConnector, hook: "get-config", maybeContext: Option.none(), maybeEnvironment: Option.none() });
      expect(config.exitCode).toBe(0);
      expect(Schema.decodeUnknownSync(ManifestFile)(config.stdout)).toEqual(LEGACY_JIVE_CICD);

      const deployPlan = await runHook({
        connector: legacyConnector,
        hook: "deploy-plan",
        maybeContext: Option.some(MAIN_COMMIT_CONTEXT),
        maybeEnvironment: Option.some("latest"),
      });
      expect(deployPlan.exitCode).toBe(0);
      expect(decodeLegacyDeployPlanStrict(deployPlan.stdout)).toEqual({
        deploy: true,
        url: "https://www.npmjs.com/package/jive-connector-acme/v/0.1.0",
      });

      const migratedConnector = makeConnectorDir({ name: "migrated-no-cicd", overrides: {} });
      const migratedGetConfig = await runHook({
        connector: migratedConnector,
        hook: "get-config",
        maybeContext: Option.none(),
        maybeEnvironment: Option.none(),
      });
      expect(migratedGetConfig.exitCode).toBe(1);
      expect(migratedGetConfig.stdout).toBe("");
      expect(migratedGetConfig.stderr).toContain("jive.cicd is missing from package.json");
    },
    TIMEOUT_MS,
  );
});

describe("jive-connector cicd wait-ready and worker release detection", () => {
  const VALID_SHA = "c".repeat(64);
  const WRONG_SHA = "d".repeat(64);
  const UPDATED_AT = "2027-01-02T06:25:00.000Z";

  test("workerBundleMainModuleOf detects cloudflare-worker mainModule and ignores legacy convex-component manifests", () => {
    expect(workerBundleMainModuleOf({ name: "jive-connector-acme", jive: {} })).toEqual(Result.succeed(Option.none()));
    expect(
      workerBundleMainModuleOf({
        name: "jive-connector-acme",
        jive: {
          connector: {
            identity: "acmeIdentity",
            component: "acme",
            environment: [],
          },
        },
      }),
    ).toEqual(Result.succeed(Option.none()));
    expect(
      workerBundleMainModuleOf({
        name: "jive-connector-acme",
        jive: {
          connector: {
            identity: "acmeIdentity",
            component: "acme",
            environment: [],
            runtime: "cloudflare-worker",
            worker: {
              connector: "acme",
              mainModule: "dist/worker.mjs",
              compatibilityDate: "2026-01-01",
              allowedHosts: ["api.acme.example"],
            },
          },
        },
      }),
    ).toEqual(Result.succeed(Option.some("dist/worker.mjs")));
    expect(
      Result.isFailure(
        workerBundleMainModuleOf({
          name: "jive-connector-acme",
          jive: {
            connector: {
              identity: "acmeIdentity",
              component: "acme",
              environment: [],
              runtime: "cloudflare-worker",
            },
          },
        }),
      ),
    ).toBe(true);
  });

  test("waitForPublishedConnectorReadiness gates wait on distTag === latest and enforces JIVE_CONNECTOR_READY_TIMEOUT_MS", async () => {
    const waitCalls: Array<WaitForReleaseReadyInput> = [];
    const fakePackageIndexWait: IPackageIndexWait = {
      *poll() {
        return yield* Effect.die("unexpected poll call");
      },
      *waitUntilReady(input) {
        waitCalls.push(input);
        return yield* Effect.succeed({
          status: "ready" as const,
          packageName: input.packageName,
          version: input.version,
          maybeBundleSha256: Option.fromUndefinedOr(input.expectedBundleSha256),
          updatedAt: UPDATED_AT,
          attempts: 1,
          elapsedMs: 0,
        });
      },
    };

    // 1. distTag === "latest" runs package-index readiness wait with default timeout (no explicit timeoutMs override)
    const waitedLatest = await Effect.runPromise(
      Effect.gen(() =>
        waitForPublishedConnectorReadiness({
          packageName: "jive-connector-acme",
          version: "0.1.0",
          distTag: "latest",
          maybeExpectedBundleSha256: Option.some(VALID_SHA),
          env: {},
          packageIndexWait: fakePackageIndexWait,
        }),
      ),
    );
    expect(waitedLatest).toBe(true);
    expect(waitCalls).toEqual([
      {
        packageName: "jive-connector-acme",
        version: "0.1.0",
        expectedBundleSha256: VALID_SHA,
        acceptSuperseded: true,
      },
    ]);

    // 2. Non-"latest" dist-tags ("pr-123", "canary") skip waiting cleanly without calling waitUntilReady
    waitCalls.length = 0;
    for (const distTag of ["pr-123", "canary"]) {
      const waited = await Effect.runPromise(
        Effect.gen(() =>
          waitForPublishedConnectorReadiness({
            packageName: "jive-connector-acme",
            version: `0.1.0-${distTag}.1`,
            distTag,
            maybeExpectedBundleSha256: Option.some(VALID_SHA),
            env: {},
            packageIndexWait: fakePackageIndexWait,
          }),
        ),
      );
      expect(waited).toBe(false);
    }
    expect(waitCalls).toEqual([]);

    // 3. Legacy convex-component connectors (Option.none()) skip waiting even for distTag === "latest"
    const waitedLegacy = await Effect.runPromise(
      Effect.gen(() =>
        waitForPublishedConnectorReadiness({
          packageName: "jive-connector-acme",
          version: "0.1.0",
          distTag: "latest",
          maybeExpectedBundleSha256: Option.none(),
          env: {},
          packageIndexWait: fakePackageIndexWait,
        }),
      ),
    );
    expect(waitedLegacy).toBe(false);
    expect(waitCalls).toEqual([]);

    // 4. Valid JIVE_CONNECTOR_READY_TIMEOUT_MS is forwarded to waitUntilReady
    const waitedWithOverride = await Effect.runPromise(
      Effect.gen(() =>
        waitForPublishedConnectorReadiness({
          packageName: "jive-connector-acme",
          version: "0.1.0",
          distTag: "latest",
          maybeExpectedBundleSha256: Option.some(VALID_SHA),
          env: { [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: "1500000" },
          packageIndexWait: fakePackageIndexWait,
        }),
      ),
    );
    expect(waitedWithOverride).toBe(true);
    expect(waitCalls).toEqual([
      {
        packageName: "jive-connector-acme",
        version: "0.1.0",
        expectedBundleSha256: VALID_SHA,
        timeoutMs: 1_500_000,
        acceptSuperseded: true,
      },
    ]);

    // 5. Invalid JIVE_CONNECTOR_READY_TIMEOUT_MS fails cleanly before invoking waitUntilReady
    waitCalls.length = 0;
    for (const invalid of ["abc", "0", "-500", "12.5"]) {
      const outcome = await Effect.runPromise(
        Effect.result(
          Effect.gen(() =>
            waitForPublishedConnectorReadiness({
              packageName: "jive-connector-acme",
              version: "0.1.0",
              distTag: "latest",
              maybeExpectedBundleSha256: Option.some(VALID_SHA),
              env: { [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: invalid },
              packageIndexWait: fakePackageIndexWait,
            }),
          ),
        ),
      );
      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome)) {
        expect(outcome.failure).toContain(CONNECTOR_READY_TIMEOUT_MS_ENV_VAR);
      }
    }
    expect(waitCalls).toEqual([]);
  });

  test(
    "cicd wait-ready confirms ready, retries transient errors, fast-fails failed/sha256 mismatch, and enforces superseded policy with zero Cloudflare credentials",
    async () => {
      const connector = makeConnectorDir({ name: "wait-ready-connector", overrides: {} });
      let step = 0;
      let scenario: "retry-ready" | "failed" | "sha-mismatch" | "superseded" = "retry-ready";

      const indexServer = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => {
          step += 1;
          if (scenario === "retry-ready") {
            if (step === 1) return new Response("unavailable", { status: 503 });
            if (step === 2) {
              return new Response(JSON.stringify({ schemaVersion: 1, updatedAt: UPDATED_AT, packages: [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(
              JSON.stringify({
                schemaVersion: 1,
                updatedAt: UPDATED_AT,
                packages: [
                  {
                    name: "jive-connector-acme",
                    connectorReleases: {
                      "0.1.0": { status: "ready", bundleSha256: VALID_SHA, updatedAt: UPDATED_AT },
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (scenario === "failed") {
            return new Response(
              JSON.stringify({
                schemaVersion: 1,
                updatedAt: UPDATED_AT,
                packages: [
                  {
                    name: "jive-connector-acme",
                    connectorReleases: {
                      "0.1.0": { status: "failed", updatedAt: UPDATED_AT },
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (scenario === "sha-mismatch") {
            return new Response(
              JSON.stringify({
                schemaVersion: 1,
                updatedAt: UPDATED_AT,
                packages: [
                  {
                    name: "jive-connector-acme",
                    connectorReleases: {
                      "0.1.0": { status: "ready", bundleSha256: WRONG_SHA, updatedAt: UPDATED_AT },
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              schemaVersion: 1,
              updatedAt: UPDATED_AT,
              packages: [
                {
                  name: "jive-connector-acme",
                  connectorReleases: {
                    "0.1.0": { status: "superseded", bundleSha256: VALID_SHA, updatedAt: UPDATED_AT },
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

      const runWaitReady = async (extraArgs: ReadonlyArray<string>, extraEnv: Readonly<Record<string, string>> = {}) => {
        const env: Record<string, string> = {
          ...Record.filter(currentEnvironment(), (_, name) => !ISOLATED_CI_ENV_VARS.has(name)),
          [CI_TELEMETRY_DISABLED_ENV]: "1",
          TMPDIR: scratch,
          ...extraEnv,
        };
        const child = Bun.spawn(
          [
            "bun",
            CLI,
            "cicd",
            "wait-ready",
            "--index-url",
            `${indexServer.url.href}index.json`,
            "--allow-insecure-loopback",
            "--poll-interval-ms",
            "0",
            "--max-attempts",
            "5",
            "--json",
            ...extraArgs,
          ],
          { cwd: connector, env, stdout: "pipe", stderr: "pipe" },
        );
        const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { stdout, stderr, exitCode };
      };

      try {
        // 1. Retries 503 + absent package until ready (defaulting package & version from package.json)
        scenario = "retry-ready";
        step = 0;
        const ready = await runWaitReady(["--bundle-sha256", VALID_SHA]);
        expect(ready.exitCode).toBe(0);
        const readyJson = Schema.decodeUnknownSync(ManifestFile)(ready.stdout);
        expect(readyJson["status"]).toBe("ready");
        expect(readyJson["packageName"]).toBe("jive-connector-acme");
        expect(readyJson["version"]).toBe("0.1.0");
        expect(readyJson["bundleSha256"]).toBe(VALID_SHA);
        expect(readyJson["attempts"]).toBe(3);

        // 2. Fast-fails on status "failed" in 1 attempt
        scenario = "failed";
        step = 0;
        const failed = await runWaitReady([]);
        expect(failed.exitCode).toBe(1);
        expect(step).toBe(1);
        expect(Schema.decodeUnknownSync(ManifestFile)(failed.stdout)["status"]).toBe("failed");

        // 3. Rejects SHA-256 mismatch fail-closed
        scenario = "sha-mismatch";
        step = 0;
        const mismatch = await runWaitReady(["--bundle-sha256", VALID_SHA]);
        expect(mismatch.exitCode).toBe(1);
        expect(step).toBe(1);
        expect(Schema.decodeUnknownSync(ManifestFile)(mismatch.stdout)["status"]).toBe("sha256_mismatch");

        // 4. Accepts superseded by default, rejects with --reject-superseded
        scenario = "superseded";
        step = 0;
        const supersededAllowed = await runWaitReady(["--bundle-sha256", VALID_SHA]);
        expect(supersededAllowed.exitCode).toBe(0);
        expect(Schema.decodeUnknownSync(ManifestFile)(supersededAllowed.stdout)["status"]).toBe("superseded");

        const supersededRejected = await runWaitReady(["--bundle-sha256", VALID_SHA, "--reject-superseded"]);
        expect(supersededRejected.exitCode).toBe(1);
        expect(Schema.decodeUnknownSync(ManifestFile)(supersededRejected.stdout)["status"]).toBe("superseded");

        // 5. Honors valid JIVE_CONNECTOR_READY_TIMEOUT_MS and fails cleanly on invalid env override
        scenario = "superseded";
        step = 0;
        const validEnvTimeout = await runWaitReady(["--bundle-sha256", VALID_SHA], { [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: "60000" });
        expect(validEnvTimeout.exitCode).toBe(0);

        step = 0;
        const invalidEnvTimeout = await runWaitReady(["--bundle-sha256", VALID_SHA], { [CONNECTOR_READY_TIMEOUT_MS_ENV_VAR]: "0" });
        expect(invalidEnvTimeout.exitCode).toBe(1);
        expect(step).toBe(0);
        expect(Schema.decodeUnknownSync(ManifestFile)(invalidEnvTimeout.stdout)["status"]).toBe("invalid_config");
      } finally {
        indexServer.stop(true);
      }
    },
    TIMEOUT_MS,
  );
});
