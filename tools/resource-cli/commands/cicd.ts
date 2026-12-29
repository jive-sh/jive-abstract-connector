import { Effect, Option, Schema } from "effect";
import { auditConvexScans } from "jive-abstract-backend-convex";
import { runLibraryHook, withCiStepTiming } from "jive-abstract-library";
import { makeResourceCicdCommandFactory } from "../common/command";
import { resourceModules } from "../modules";
import type { ResourceAbstract } from "../public/abstract";
import { JivePackageConfig } from "../public/manifest";

/**
 * The six hooks Jive's reusable pipeline calls, by the names `CICD_API.md` gives them; only `build` differs
 * between resource kinds, by the contract it checks.
 */
export function cicdCommands(abstract: ResourceAbstract) {
  const { makeCicdCommand, makePipelineCommand, makeDeployCommand, makeDeployPlanCommand } = makeResourceCicdCommandFactory(abstract.abstractPackageName);
  const getConfig = makeCicdCommand("get-config", "print this package's validated jive config as JSON for the pipeline's context job", function* () {
    const { jive } = yield* (yield* resourceModules.Package).load();
    process.stdout.write(`${JSON.stringify(Schema.encodeUnknownSync(JivePackageConfig)(jive))}\n`);
  });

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
      const exampleApp = yield* resourceModules.ExampleApp;
      yield* withCiStepTiming(
        "audit:example-app",
        Effect.gen(() => exampleApp.pushWithBuiltPackage(packageJson)),
      );
      yield* Effect.log("Audit complete");
    },
  );

  const deployPlan = makeDeployPlanCommand(
    "deploy-plan",
    "print whether this environment has a version to publish and, if so, its npm page",
    function* (input) {
      const packageJson = yield* (yield* resourceModules.Package).load();
      return yield* (yield* resourceModules.Release).plan({ packageJson, ...input });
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
    "get-config": getConfig,
    build,
    audit,
    "deploy-plan": deployPlan,
    "upload-artifacts": uploadArtifacts,
    deploy,
  };
}
