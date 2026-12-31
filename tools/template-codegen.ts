import { Effect, FileSystem, Formatter, Option, Record, Schema, Stream, pipe } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { currentEnvironment } from "jive-abstract-library";
import { symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { COMPONENT_DIR, COMPONENT_GENERATED_DIR, LOCAL_DEPLOYMENT_ENV } from "./resource-cli/common/constants";

export const TEMPLATE_DIR = "src/template";
export const TEMPLATE_GENERATED_DIR = `${TEMPLATE_DIR}/${COMPONENT_GENERATED_DIR}`;
export const ABSTRACT_PACKAGE_NAME = "jive-abstract-connector";

const EXCLUDED_TEMPLATE_TOP_LEVEL = new Set(["node_modules", "dist", ".convex", ".env.local"]);
const RootManifestSchema = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

/** Result of comparing committed generated files against freshly regenerated files byte-for-byte. */
export interface GeneratedFilesDiff {
  readonly changed: ReadonlyArray<string>;
  readonly missing: ReadonlyArray<string>;
  readonly extra: ReadonlyArray<string>;
  readonly modified: ReadonlyArray<string>;
}

/** Runner that regenerates `src/component/_generated` inside a staged throwaway copy of `src/template`. */
export type TemplateCodegenRunner = (workDir: string) => Effect.Effect<void, string>;

/** Outcome of `verifyTemplateCodegen` and `checkTemplateCodegen`. */
export interface VerifyTemplateCodegenResult {
  readonly diff: GeneratedFilesDiff;
  readonly wrote: boolean;
}

function fsOp<A>(operation: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> {
  return pipe(
    operation,
    Effect.mapError((error) => error.message),
  );
}

function symlinkPath(target: string, linkPath: string): Effect.Effect<void, string> {
  return Effect.try({
    try: () => {
      symlinkSync(target, linkPath);
    },
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  const leftView = new DataView(left.buffer, left.byteOffset, left.byteLength);
  const rightView = new DataView(right.buffer, right.byteOffset, right.byteLength);
  for (let index = 0; index < left.byteLength; index += 1) {
    if (leftView.getUint8(index) !== rightView.getUint8(index)) return false;
  }
  return true;
}

/**
 * Compares committed generated files against freshly regenerated files byte-for-byte.
 * Returns sorted relative paths partitioned into missing, extra, modified, and combined changed lists.
 */
export function diffGeneratedFiles(input: {
  readonly committed: Readonly<Record<string, Uint8Array>>;
  readonly generated: Readonly<Record<string, Uint8Array>>;
}): GeneratedFilesDiff {
  const names = [...new Set([...Object.keys(input.committed), ...Object.keys(input.generated)])].sort();
  const missing: Array<string> = [];
  const extra: Array<string> = [];
  const modified: Array<string> = [];

  for (const name of names) {
    const maybeCommitted = Record.get(input.committed, name);
    const maybeGenerated = Record.get(input.generated, name);
    if (Option.isNone(maybeCommitted) && Option.isSome(maybeGenerated)) {
      missing.push(name);
    } else if (Option.isSome(maybeCommitted) && Option.isNone(maybeGenerated)) {
      extra.push(name);
    } else if (Option.isSome(maybeCommitted) && Option.isSome(maybeGenerated) && !bytesEqual(maybeCommitted.value, maybeGenerated.value)) {
      modified.push(name);
    }
  }

  return {
    changed: [...missing, ...extra, ...modified].sort(),
    missing,
    extra,
    modified,
  };
}

/** Formats an actionable audit failure naming every file that differed between committed and regenerated code. */
export function formatTemplateCodegenFailure(diff: GeneratedFilesDiff): string {
  const details: Array<string> = [];
  if (diff.modified.length > 0) details.push(`modified: ${diff.modified.join(", ")}`);
  if (diff.missing.length > 0) details.push(`missing: ${diff.missing.join(", ")}`);
  if (diff.extra.length > 0) details.push(`extra: ${diff.extra.join(", ")}`);
  const detailSuffix = details.length > 0 ? ` (${details.join("; ")})` : "";
  return (
    `The committed ${TEMPLATE_GENERATED_DIR} did not match the template component; regenerating changed ` +
    `${diff.changed.join(", ")}${detailSuffix}. Run \`bun tools/check-template-codegen.ts --write\` and commit the regenerated files.`
  );
}

/**
 * Strips any outer `CONVEX_*` variables so codegen always runs against a throwaway anonymous local backend
 * rather than any cloud or developer deployment in the caller's environment.
 */
export function cleanConvexEnvironment(env: Readonly<Record<string, string>> = currentEnvironment()): Readonly<Record<string, string>> {
  return {
    ...Record.filter(env, (_, name) => !name.startsWith("CONVEX_")),
    ...LOCAL_DEPLOYMENT_ENV,
  };
}

/** Recursively reads every file under `dir` into a map keyed by POSIX-style relative path. */
export function readDirectoryFiles(dir: string): Effect.Effect<Readonly<Record<string, Uint8Array>>, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fsOp(fs.exists(dir)))) return {};
    const files: Record<string, Uint8Array> = {};
    const visit = (currentDir: string, prefix: string): Effect.Effect<void, string> =>
      Effect.gen(function* () {
        const entries = [...(yield* fsOp(fs.readDirectory(currentDir)))].sort();
        for (const entry of entries) {
          const fullPath = join(currentDir, entry);
          const relPath = prefix === "" ? entry : `${prefix}/${entry}`;
          const info = yield* fsOp(fs.stat(fullPath));
          if (info.type === "Directory") {
            yield* visit(fullPath, relPath);
          } else {
            files[relPath] = yield* fsOp(fs.readFile(fullPath));
          }
        }
      });
    yield* visit(dir, "");
    return files;
  });
}

/**
 * Copies `src/template` into `workDir` without its committed `_generated` directory or local untracked artifacts,
 * symlinks `<repoRoot>/node_modules/*`, and links `jive-abstract-connector` directly to this checkout's `src/index.ts`
 * and `tsconfig.package.json`. This works even when `src/template/package.json` names an unpublished next version.
 */
export function stageTemplateWorkspace(input: { readonly repoRoot: string; readonly workDir: string }): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repoRoot = resolve(input.repoRoot);
    const workDir = resolve(input.workDir);
    const templateDir = join(repoRoot, TEMPLATE_DIR);
    const repoNodeModules = join(repoRoot, "node_modules");
    const rootManifestPath = join(repoRoot, "package.json");

    if (!(yield* fsOp(fs.exists(templateDir)))) {
      return yield* Effect.fail(`${TEMPLATE_DIR} is missing in ${repoRoot}`);
    }
    if (!(yield* fsOp(fs.exists(repoNodeModules)))) {
      return yield* Effect.fail(`node_modules is missing in ${repoRoot}: run \`bun install\` first`);
    }
    if (!(yield* fsOp(fs.exists(rootManifestPath)))) {
      return yield* Effect.fail(`package.json is missing in ${repoRoot}`);
    }

    const rawRootManifest = yield* fsOp(fs.readFileString(rootManifestPath));
    const { version } = yield* pipe(
      Schema.decodeUnknownEffect(RootManifestSchema)(rawRootManifest),
      Effect.mapError((error) => `${rootManifestPath} does not declare a valid string version: ${error.message}`),
    );

    yield* fsOp(fs.makeDirectory(workDir, { recursive: true }));
    const templateEntries = [...(yield* fsOp(fs.readDirectory(templateDir)))].sort();
    for (const entry of templateEntries) {
      if (EXCLUDED_TEMPLATE_TOP_LEVEL.has(entry)) continue;
      yield* fsOp(fs.copy(join(templateDir, entry), join(workDir, entry)));
    }
    yield* fsOp(fs.remove(join(workDir, COMPONENT_GENERATED_DIR), { recursive: true, force: true }));

    const workNodeModules = join(workDir, "node_modules");
    yield* fsOp(fs.makeDirectory(workNodeModules, { recursive: true }));
    const installedEntries = [...(yield* fsOp(fs.readDirectory(repoNodeModules)))].sort();
    for (const entry of installedEntries) {
      if (entry === ABSTRACT_PACKAGE_NAME) continue;
      yield* symlinkPath(join(repoNodeModules, entry), join(workNodeModules, entry));
    }

    const abstractDir = join(workNodeModules, ABSTRACT_PACKAGE_NAME);
    yield* fsOp(fs.makeDirectory(abstractDir, { recursive: true }));
    yield* fsOp(
      fs.writeFileString(
        join(abstractDir, "package.json"),
        `${Formatter.formatJson(
          {
            name: ABSTRACT_PACKAGE_NAME,
            version,
            type: "module",
            main: "./src/index.ts",
            types: "./src/index.ts",
            exports: {
              ".": "./src/index.ts",
              "./tsconfig.package.json": "./tsconfig.package.json",
            },
          },
          { space: 2 },
        )}\n`,
      ),
    );
    for (const shipped of ["src", "tsconfig.package.json"]) {
      yield* symlinkPath(join(repoRoot, shipped), join(abstractDir, shipped));
    }
  });
}

function runConvexCommand(input: {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly purpose: string;
}): Effect.Effect<void, string, ChildProcessSpawner.ChildProcessSpawner> {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const command = ChildProcess.make("bunx", ["convex", ...input.args], {
      cwd: input.cwd,
      extendEnv: false,
      env: { ...cleanConvexEnvironment() },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    const exitCode = yield* pipe(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(command);
          const [code] = yield* Effect.all(
            [
              handle.exitCode,
              Stream.runForEach(handle.stdout, (chunk) =>
                Effect.sync(() => {
                  process.stderr.write(chunk);
                }),
              ),
            ],
            { concurrency: 2 },
          );
          return code;
        }),
      ),
      Effect.mapError((error) => `Could not ${input.purpose}: ${error.message}`),
    );
    if (exitCode !== 0) {
      return yield* Effect.fail(`Could not ${input.purpose}: \`bunx convex ${input.args.join(" ")}\` exited with code ${exitCode}`);
    }
  });
}

/** Runs `convex init` and `convex codegen --component-dir ./src/component` in a staged template directory. */
export function runConvexTemplateCodegen(workDir: string): Effect.Effect<void, string, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const convexBin = join(workDir, "node_modules", ".bin", "convex");
    if (!(yield* fsOp(fs.exists(convexBin)))) {
      return yield* Effect.fail(`Local convex binary is missing at ${convexBin}: run \`bun install\` first`);
    }
    yield* runConvexCommand({ cwd: workDir, args: ["init"], purpose: "configure a local Convex deployment for the template" });
    yield* runConvexCommand({
      cwd: workDir,
      args: ["codegen", "--component-dir", `./${COMPONENT_DIR}`],
      purpose: "regenerate the template component's Convex code",
    });
  });
}

/**
 * Stages a throwaway copy of `src/template`, runs `runCodegen`, and compares the regenerated `_generated` files
 * byte-for-byte against committed `src/template/src/component/_generated`. Fails loudly when stale unless `write` is true.
 */
export function verifyTemplateCodegen(input: {
  readonly repoRoot: string;
  readonly write: boolean;
  readonly runCodegen: TemplateCodegenRunner;
}): Effect.Effect<VerifyTemplateCodegenResult, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repoRoot = resolve(input.repoRoot);
    const committedGeneratedDir = join(repoRoot, TEMPLATE_GENERATED_DIR);
    const committed = yield* readDirectoryFiles(committedGeneratedDir);

    return yield* Effect.acquireUseRelease(
      fsOp(fs.makeTempDirectory({ prefix: "jive-template-codegen-" })),
      (tempDir) =>
        Effect.gen(function* () {
          yield* stageTemplateWorkspace({ repoRoot, workDir: tempDir });
          yield* input.runCodegen(tempDir);
          const generatedDir = join(tempDir, COMPONENT_GENERATED_DIR);
          const generated = yield* readDirectoryFiles(generatedDir);
          if (Object.keys(generated).length === 0) {
            return yield* Effect.fail(`Codegen produced no files in ${COMPONENT_GENERATED_DIR}`);
          }

          const diff = diffGeneratedFiles({ committed, generated });
          if (diff.changed.length === 0) {
            yield* Effect.log(`${TEMPLATE_GENERATED_DIR} matches the template component`);
            return { diff, wrote: false };
          }
          if (input.write) {
            yield* fsOp(fs.remove(committedGeneratedDir, { recursive: true, force: true }));
            yield* fsOp(fs.copy(generatedDir, committedGeneratedDir));
            yield* Effect.log(`Updated ${TEMPLATE_GENERATED_DIR} (${diff.changed.join(", ")})`);
            return { diff, wrote: true };
          }
          return yield* Effect.fail(formatTemplateCodegenFailure(diff));
        }),
      (tempDir) => Effect.ignore(fs.remove(tempDir, { recursive: true, force: true })),
    );
  });
}

/** Runs `verifyTemplateCodegen` using the local `convex` CLI against a throwaway anonymous local backend. */
export function checkTemplateCodegen(input: {
  readonly repoRoot: string;
  readonly write: boolean;
}): Effect.Effect<VerifyTemplateCodegenResult, string, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* verifyTemplateCodegen({
      repoRoot: input.repoRoot,
      write: input.write,
      runCodegen: (workDir) =>
        pipe(
          runConvexTemplateCodegen(workDir),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
    });
  });
}
