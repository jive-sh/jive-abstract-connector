import { Effect, Option, pipe } from "effect";
import { effunct } from "effective-modules";
import { Cli } from "jive-abstract-library";
import { basename, resolve } from "node:path";
import { layerLive } from "../common/layer";
import { resourceModules } from "../modules";
import type { ResourceAbstract } from "../public/abstract";
import { defaultComponentName, isComponentName } from "../public/scaffold";

/** `<cli> create <directory>`: scaffolds a new resource package of this abstract's kind. */
export function createCommand(abstract: ResourceAbstract) {
  const usage = `usage: ${abstract.cliName} create <directory> [--name <package>] [--component <name>] [--no-install]`;
  return Cli.command({
    description: `create a new ${abstract.abstractPackageName.replace(/^jive-abstract-/, "").replaceAll("-", " ")} package in <directory>, which must not exist yet, or be empty`,
    flags: {
      name: Cli.flag.string({ description: "the package's npm name (default: the directory's name)" }),
      component: Cli.flag.string({ description: "the component's name, a JavaScript identifier (default: derived from the package name)" }),
      "no-install": Cli.flag.boolean({ description: "only write the files: skip adding the abstract, installing, and generating the component's code" }),
    },
    *run({ flags, args }) {
      const directoryArg = args[0];
      if (directoryArg === undefined || args.length > 1) {
        return yield* Effect.andThen(Effect.logError(usage), Effect.fail(new Cli.CliError({ message: usage, exitCode: 2 })));
      }
      const directory = resolve(directoryArg);
      const packageName = Option.getOrElse(flags.name, () => basename(directory));
      const maybeComponentName = Option.orElse(flags.component, () => Option.fromUndefinedOr(defaultComponentName(packageName)));
      yield* pipe(
        effunct(function* () {
          if (Option.isNone(maybeComponentName) || !isComponentName(maybeComponentName.value)) {
            return yield* Effect.fail(
              `"${Option.getOrElse(maybeComponentName, () => packageName)}" cannot name a Convex component, which an app reaches as components.<name>; `
              + `pass --component <identifier>`,
            );
          }
          const written = yield* (yield* resourceModules.Scaffold).create({
            abstract,
            directory,
            scaffold: { packageName, componentName: maybeComponentName.value },
            install: !flags["no-install"],
          });
          yield* Effect.log(`Wrote ${written.length} files:\n  ${written.join("\n  ")}`);
        })(),
        Effect.provide(layerLive),
        // Cli.run leaves printing a command's own failure to the command, as the hooks do.
        Effect.catch((failure: string) => Effect.andThen(Effect.logError(`✗ ${failure}`), Effect.fail(new Cli.CliError({ message: failure, exitCode: 1 })))),
      );
    },
  });
}
