import { BunChildProcessSpawner, BunFileSystem, BunPath, BunRuntime } from "@effect/platform-bun";
import { Effect, Layer, Runtime, pipe } from "effect";
import { Cli, withCiStepTiming } from "jive-abstract-library";
import { resolve } from "node:path";
import { checkTemplateCodegen } from "./template-codegen";

const servicesLayer = pipe(BunChildProcessSpawner.layer, Layer.provideMerge(BunFileSystem.layer), Layer.provideMerge(BunPath.layer));

function runCheckTemplateCodegenCli(): void {
  const args = process.argv.slice(2);
  const unknownArgs = args.filter((arg) => arg !== "--write");
  const write = args.includes("--write");
  const repoRoot = resolve(import.meta.dir, "..");
  let exitCode = 0;

  const program = pipe(
    Effect.gen(function* () {
      if (unknownArgs.length > 0) {
        return yield* Effect.fail(`Unknown arguments: ${unknownArgs.join(", ")}. Usage: bun tools/check-template-codegen.ts [--write]`);
      }
      yield* withCiStepTiming("audit:template-codegen", checkTemplateCodegen({ repoRoot, write }));
    }),
    Effect.catch((failure: string) =>
      Effect.gen(function* () {
        yield* Effect.logError(`✗ ${failure}`);
        exitCode = 1;
      }),
    ),
    Effect.provide(Cli.terminalLogger),
    Effect.provide(servicesLayer),
  );

  BunRuntime.runMain(program, {
    teardown: (exit, onExit) =>
      Runtime.defaultTeardown(exit, (code) => {
        onExit(code);
        process.exit(code !== 0 ? code : exitCode);
      }),
  });
}

if (import.meta.main) {
  runCheckTemplateCodegenCli();
}
