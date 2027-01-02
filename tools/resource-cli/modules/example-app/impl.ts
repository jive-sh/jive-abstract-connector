import { Effect, FileSystem, Formatter, Option, Record, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { join } from "node:path";
import { EXAMPLE_APP_DIR, OUTDIR, PACKAGE_OUTDIR } from "../../common/constants";
import type { PackageJson } from "../../public/manifest";
import { resourceModules } from "../index";
import type { IExampleApp } from "./interface";

const TARBALL = "audit-package.tgz";
const LEGACY_AUDIT_APP_DIR = `${OUTDIR}/audit-app`;
const LEGACY_TARBALL_PATH = `${OUTDIR}/${TARBALL}`;

export class ExampleAppImpl
  extends implementing(resourceModules.ExampleApp).uses(FileSystem.FileSystem, resourceModules.Process, resourceModules.ConvexCli)
  implements IExampleApp
{
  *pushWithBuiltPackage(packageJson: PackageJson): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const fsOp = <A>(operation: Effect.Effect<A, { readonly message: string }>) =>
      pipe(
        operation,
        Effect.mapError((e) => e.message),
      );

    if (!(yield* fsOp(fs.exists(`${PACKAGE_OUTDIR}/package.json`)))) {
      return yield* Effect.fail(`${PACKAGE_OUTDIR} has no built package: run the jive:cicd:build hook first`);
    }
    if (!(yield* fsOp(fs.exists(`${EXAMPLE_APP_DIR}/convex.config.ts`)))) {
      return yield* Effect.fail(`${EXAMPLE_APP_DIR}/convex.config.ts is missing: it is the app that installs this resource with app.use`);
    }

    // Remove any legacy audit artifacts previously left inside dist/ so build artifacts stay minimal.
    yield* fsOp(fs.remove(LEGACY_AUDIT_APP_DIR, { recursive: true, force: true }));
    yield* fsOp(fs.remove(LEGACY_TARBALL_PATH, { recursive: true, force: true }));

    const processDep = this.dependencies.Process;
    const convexCliDep = this.dependencies.ConvexCli;

    yield* Effect.acquireUseRelease(
      fsOp(fs.makeTempDirectory({ prefix: "jive-connector-audit-app-" })),
      (tempRoot) =>
        Effect.gen(function* () {
          const tarballPath = join(tempRoot, TARBALL);
          const auditAppDir = join(tempRoot, "app");

          yield* processDep.run({
            command: "bun",
            args: ["pm", "pack", "--quiet", "--filename", tarballPath],
            cwd: PACKAGE_OUTDIR,
            extendEnv: true,
            env: {},
            purpose: "pack the built package",
          });

          yield* fsOp(fs.makeDirectory(auditAppDir, { recursive: true }));
          yield* fsOp(fs.copy(EXAMPLE_APP_DIR, join(auditAppDir, "convex")));
          yield* fsOp(fs.remove(join(auditAppDir, "convex", "_generated"), { recursive: true, force: true }));

          const devDependency = (name: string) => Option.flatMap(packageJson.devDependencies, Record.get(name));
          const maybeTypescript = devDependency("typescript");
          yield* fsOp(
            fs.writeFileString(
              join(auditAppDir, "package.json"),
              `${Formatter.formatJson(
                {
                  name: "audit-app",
                  private: true,
                  type: "module",
                  dependencies: {
                    convex: Option.getOrElse(devDependency("convex"), () => "*"),
                    [packageJson.name]: `file:../${TARBALL}`,
                  },
                  ...Option.match(maybeTypescript, { onNone: () => ({}), onSome: (range) => ({ devDependencies: { typescript: range } }) }),
                },
                { space: 2 },
              )}\n`,
            ),
          );

          yield* Effect.log(`Installing the built ${packageJson.name} into an ephemeral copy of ${EXAMPLE_APP_DIR}`);
          yield* processDep.run({
            command: "bun",
            args: ["install"],
            cwd: auditAppDir,
            extendEnv: true,
            env: {},
            purpose: "install the built package into the audit app",
          });
          yield* convexCliDep.pushApp(auditAppDir);
          yield* Effect.log(`The built ${packageJson.name} installs into ${EXAMPLE_APP_DIR} and pushes to a Convex backend`);
        }),
      (tempRoot) => Effect.ignore(fs.remove(tempRoot, { recursive: true, force: true })),
    );
  }
}
