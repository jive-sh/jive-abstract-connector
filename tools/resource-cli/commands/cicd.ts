import { Effect, Option, Record, Schema, pipe } from "effect";
import { auditConvexScans } from "jive-abstract-backend-convex";
import {
  DeployPlan,
  LATEST_ENVIRONMENT,
  UnifiedDeployPlan,
  currentEnvironment,
  runLibraryHook,
  withCiStepTiming,
  type BuildPlan,
  type PipelineContext,
} from "jive-abstract-library";
import { makeResourceCicdCommandFactory } from "../common/command";
import { resourceModules } from "../modules";
import type { ResourceAbstract } from "../public/abstract";
import { JivePackageConfig } from "../public/manifest";

const DEFAULT_CONNECTOR_RUNNER = "ubuntu-latest";
const MAIN_BRANCH = "main";
const NPM_TOKEN_SECRET = "NPM_TOKEN";
const DEPLOY_ENVIRONMENT_ENV_VAR_NAME = "JIVE_DEPLOY_ENVIRONMENT";

/** Computes the plan-driven CI/CD `BuildPlan` for a connector package (single `base` task + `assemble` on `ubuntu-latest`). */
export function computeConnectorBuildPlan(): BuildPlan {
  return {
    tasks: [{ id: "base", runsOn: DEFAULT_CONNECTOR_RUNNER, requiredSecrets: [] }],
    ordering: "parallel",
    assemble: { runsOn: DEFAULT_CONNECTOR_RUNNER, requiredSecrets: [] },
  };
}

/** Returns whether this pipeline run is eligible to publish the `latest` npm dist-tag in unified plan mode. */
export function isEligibleForNpmPublish(context: PipelineContext): boolean {
  return (context.event.type === "COMMIT" || context.event.type === "DIRECT_WORKFLOW_RUN") && context.sourceBranch === MAIN_BRANCH;
}

/** Formats a `DeployPlan` decision for `latest` into the unified `UnifiedDeployPlan` wire format expected by Jive's `assemble` job. */
export function toUnifiedNpmDeployPlan(plan: DeployPlan): UnifiedDeployPlan {
  if (!plan.deploy) {
    return { tasks: [], ordering: "sequential" };
  }
  return {
    tasks: [
      {
        name: `Publish Tag ${LATEST_ENVIRONMENT}`,
        environment: LATEST_ENVIRONMENT,
        url: plan.url,
        runsOn: DEFAULT_CONNECTOR_RUNNER,
        requiredSecrets: [NPM_TOKEN_SECRET],
      },
    ],
    ordering: "sequential",
  };
}

/**
 * The hooks Jive's reusable pipeline calls, by the names `CICD_API.md` gives them (plus transitional `get-config`);
 * only `build` differs between resource kinds, by the contract it checks.
 */
export function cicdCommands(abstract: ResourceAbstract) {
  const { makeCicdCommand, makeBuildPlanCommand, makePipelineCommand, makeDeployCommand } = makeResourceCicdCommandFactory(abstract.abstractPackageName);

  const buildPlan = makeBuildPlanCommand(
    "build-plan",
    "validate package.json and print this connector's CI/CD build plan as JSON for Jive's context job",
    function* () {
      yield* (yield* resourceModules.Package).load();
      return computeConnectorBuildPlan();
    },
  );

  const getConfig = makeCicdCommand(
    "get-config",
    "legacy fallback: print this package's validated jive config as JSON for the pipeline's context job",
    function* () {
      const { jive } = yield* (yield* resourceModules.Package).load();
      if (Option.isNone(jive.cicd)) {
        return yield* Effect.fail(
          "jive.cicd is missing from package.json — get-config is only for packages using legacy jive.cicd config; migrated packages use jive:cicd:build:plan instead",
        );
      }
      const encoded = yield* pipe(
        Schema.encodeUnknownEffect(JivePackageConfig)(jive),
        Effect.mapError((e) => `get-config produced invalid config: ${e.message}`),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
    },
  );

  const build = makeCicdCommand(
    "build",
    Option.match(abstract.contract, {
      onNone: () => "emit the component into dist/package with the manifest an installing app needs",
      onSome: ({ componentApiType }) => `emit the component into dist/package, and check it implements ${componentApiType}`,
    }),
    function* () {
      const packageJson = yield* (yield* resourceModules.Package).load();
      const componentPackage = yield* resourceModules.ComponentPackage;
      yield* withCiStepTiming(
        "build:component",
        Effect.gen(() => componentPackage.build(packageJson)),
      );
      if (Option.isSome(abstract.contract)) {
        const contract = yield* resourceModules.Contract;
        const contractSpec = abstract.contract.value;
        yield* withCiStepTiming(
          "build:contract",
          Effect.gen(() =>
            contract.check({
              contract: contractSpec,
              abstractPackageName: abstract.abstractPackageName,
            }),
          ),
        );
      }
      yield* Effect.log("Build complete");
    },
  );

  const audit = makeCicdCommand(
    "audit",
    "run jive-abstract-library's audit (type check, tests, lint and format check), verify Convex query scan rules, check the committed generated code is current, and push the example app with the built package installed to a local Convex backend",
    function* () {
      const packageJson = yield* (yield* resourceModules.Package).load();
      yield* runLibraryHook("audit");
      yield* auditConvexScans({ rootDir: process.cwd(), maybeFiles: Option.none() });
      const componentPackage = yield* resourceModules.ComponentPackage;
      yield* withCiStepTiming(
        "audit:check-generated",
        Effect.gen(() => componentPackage.checkGeneratedCodeCurrent()),
      );
      yield* withCiStepTiming(
        "audit:manifest",
        Effect.gen(() => componentPackage.validateBuiltManifest()),
      );
      const exampleApp = yield* resourceModules.ExampleApp;
      yield* withCiStepTiming(
        "audit:example-app",
        Effect.gen(() => exampleApp.pushWithBuiltPackage(packageJson)),
      );
      yield* Effect.log("Audit complete");
    },
  );

  const deployPlan = makePipelineCommand(
    "deploy-plan",
    "print the unified deploy plan (or, when JIVE_DEPLOY_ENVIRONMENT is set, the legacy per-environment deploy decision) as JSON",
    function* (context) {
      const packageJson = yield* (yield* resourceModules.Package).load();
      const maybeEnvironment = yield* Effect.sync(() =>
        Option.filter(Record.get(currentEnvironment(), DEPLOY_ENVIRONMENT_ENV_VAR_NAME), (value) => value !== ""),
      );

      if (Option.isSome(maybeEnvironment)) {
        const legacyPlan = yield* (yield* resourceModules.Release).plan({ packageJson, environment: maybeEnvironment.value, context });
        const encoded = yield* pipe(
          Schema.encodeUnknownEffect(DeployPlan, { onExcessProperty: "error" })(legacyPlan),
          Effect.mapError((e) => `deploy-plan produced an invalid plan: ${e.message}`),
        );
        process.stdout.write(`${JSON.stringify(encoded)}\n`);
        return;
      }

      const unifiedPlan: UnifiedDeployPlan = isEligibleForNpmPublish(context)
        ? toUnifiedNpmDeployPlan(yield* (yield* resourceModules.Release).plan({ packageJson, environment: LATEST_ENVIRONMENT, context }))
        : { tasks: [], ordering: "sequential" };

      if (!isEligibleForNpmPublish(context)) {
        yield* Effect.log(`Skipping npm publish: branch "${context.sourceBranch}" on event ${context.event.type} does not publish to npm`);
      }

      const encoded = yield* pipe(
        Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })(unifiedPlan),
        Effect.mapError((e) => `deploy-plan produced an invalid unified plan: ${e.message}`),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
    },
  );

  const uploadArtifacts = makePipelineCommand("upload-artifacts", "no-op: the package is published in deploy, per environment", function* (context) {
    yield* Effect.log(`Nothing to upload for ${context.repository.owner}/${context.repository.name}`);
  });

  const deploy = makeDeployCommand("deploy", "publish the built package to npm under this environment's version and dist-tag", function* (input) {
    const packageJson = yield* (yield* resourceModules.Package).load();
    yield* (yield* resourceModules.Release).publish({ packageJson, ...input });
  });

  return {
    "build-plan": buildPlan,
    "get-config": getConfig,
    build,
    audit,
    "deploy-plan": deployPlan,
    "upload-artifacts": uploadArtifacts,
    deploy,
  };
}
