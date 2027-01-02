import { Array as Arr, Effect, FileSystem, Option, Predicate, Result, pipe } from "effect";
import { isValidBundleSha256, type WorkerBundleManifest, type WorkerMainModule } from "jive-abstract-connector";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { WORKER_BUNDLE_RELATIVE_PATH } from "../../common/constants";

export { WORKER_BUNDLE_RELATIVE_PATH };

/** Maximum permitted byte size for a pre-bundled `dist/worker.mjs` ESM bundle (`10 MiB` = `10_485_760` bytes). */
export const MAX_WORKER_BUNDLE_BYTES = 10 * 1024 * 1024;

/** Node.js built-in module base names disallowed inside self-contained Dynamic Worker ESM bundles. */
const NODE_ONLY_BUILTIN_MODULES: ReadonlySet<string> = new Set([
  "assert",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "domain",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "inspector",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "sqlite",
  "stream",
  "string_decoder",
  "sys",
  "test",
  "timers",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
]);

const NODE_BUILTIN_IMPORT_FILTER = new RegExp(`^(?:node:|(?:${[...NODE_ONLY_BUILTIN_MODULES].join("|")})(?:/|$))`);
const RUNTIME_IMPORT_KINDS: ReadonlySet<string> = new Set(["import-statement", "dynamic-import", "require-call", "require-resolve"]);
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/** Verified Worker ESM bundle artifact emitted or audited inside `dist/package/`. */
export interface WorkerBundleArtifact {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
}

/** Normalizes a validated `jive.connector.worker.mainModule` path (`"dist/worker.mjs"` or `"./dist/worker.mjs"`) to `"dist/worker.mjs"`. */
export const normalizeWorkerMainModule = (mainModule: WorkerMainModule): typeof WORKER_BUNDLE_RELATIVE_PATH =>
  mainModule === "./dist/worker.mjs" ? WORKER_BUNDLE_RELATIVE_PATH : mainModule;

/** Normalizes a package `files` entry path by stripping any leading `"./"`. */
const normalizePackageFilePath = (entry: string): string => (entry.startsWith("./") ? entry.slice(2) : entry);

/** Whether an import specifier references a Node.js built-in module (`node:*` or bare Node built-in name / subpath). */
export const isNodeBuiltinSpecifier = (specifier: string): boolean => {
  const trimmed = specifier.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("node:")) return true;
  if (trimmed.startsWith(".") || trimmed.startsWith("/") || trimmed.startsWith("@")) return false;
  const base = Option.getOrElse(Arr.head(trimmed.split("/")), () => "");
  return NODE_ONLY_BUILTIN_MODULES.has(base);
};

/** Computes the lowercase 64-character hexadecimal SHA-256 digest of a Worker ESM bundle (UTF-8 string or raw bytes). */
export const computeWorkerBundleSha256 = (content: string | Uint8Array): string => createHash("sha256").update(content).digest("hex");

/** Extracts deduplicated static/dynamic ESM and CommonJS runtime import specifiers from a JS/ESM bundle. */
export const scanWorkerBundleImports = (source: string): ReadonlyArray<string> => {
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const seen = new Set<string>();
  const specifiers: Array<string> = [];
  for (const entry of transpiler.scanImports(source)) {
    if (!RUNTIME_IMPORT_KINDS.has(entry.kind)) continue;
    if (!seen.has(entry.path)) {
      seen.add(entry.path);
      specifiers.push(entry.path);
    }
  }
  return specifiers;
};

/**
 * Validates that a Worker ESM bundle source is non-empty, within the `10 MiB` (`10_485_760`-byte) size cap, valid ESM
 * JavaScript, free of Node-only built-in leakage, and self-contained (zero unresolved external or relative imports).
 * Returns its SHA-256 hex digest on success.
 */
export const validateWorkerBundleSource = (source: string): Result.Result<string, string> => {
  if (source.trim().length === 0) {
    return Result.fail("Worker ESM bundle is empty");
  }
  const byteLength = utf8Encoder.encode(source).byteLength;
  if (byteLength > MAX_WORKER_BUNDLE_BYTES) {
    return Result.fail(`Worker ESM bundle exceeds maximum size (${byteLength} bytes > ${MAX_WORKER_BUNDLE_BYTES} bytes)`);
  }
  const scanned = Result.try({
    try: () => scanWorkerBundleImports(source),
    catch: (error) => `Worker ESM bundle could not be parsed as JavaScript: ${error instanceof Error ? error.message : String(error)}`,
  });
  if (Result.isFailure(scanned)) {
    return Result.fail(scanned.failure);
  }
  const nodeBuiltins = scanned.success.filter(isNodeBuiltinSpecifier);
  if (nodeBuiltins.length > 0) {
    return Result.fail(`Worker ESM bundle leaks disallowed Node-only built-in import(s): ${nodeBuiltins.join(", ")}`);
  }
  if (scanned.success.length > 0) {
    return Result.fail(`Worker ESM bundle is not self-contained; unresolved import(s): ${scanned.success.join(", ")}`);
  }
  const sha256 = computeWorkerBundleSha256(source);
  if (!isValidBundleSha256(sha256)) {
    return Result.fail(`Computed invalid Worker bundle SHA-256 digest: ${sha256}`);
  }
  return Result.succeed(sha256);
};

/** Whether a built `package.json` `files` array explicitly includes the Worker bundle path (`"dist/worker.mjs"`). */
export const workerManifestIncludesBundleFile = (files: unknown, mainModule: WorkerMainModule): boolean => {
  if (!Array.isArray(files)) return false;
  const expected = normalizeWorkerMainModule(mainModule);
  return files.some((entry) => Predicate.isString(entry) && normalizePackageFilePath(entry) === expected);
};

const formatBuildError = (error: unknown): string => {
  if (error instanceof AggregateError && error.errors.length > 0) {
    return error.errors.map((entry) => (entry instanceof Error ? entry.message : String(entry))).join("; ");
  }
  return error instanceof Error ? error.message : String(error);
};

const fsOp = <A>(operation: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> =>
  pipe(
    operation,
    Effect.mapError((error) => error.message),
  );

/**
 * Compiles a Dynamic Worker connector source entrypoint into a single self-contained browser-targeted ESM bundle at
 * `outfile` (`dist/package/dist/worker.mjs`), enforcing the `10 MiB` size cap and zero Node-only built-in leakage, and
 * returning its SHA-256 digest.
 */
export function emitWorkerBundle(input: {
  readonly entrypoint: string;
  readonly outfile: string;
}): Effect.Effect<WorkerBundleArtifact, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const resolvedEntrypoint = resolve(input.entrypoint);
    if (!(yield* fsOp(fs.exists(resolvedEntrypoint)))) {
      return yield* Effect.fail(`Worker entrypoint ${input.entrypoint} does not exist`);
    }
    const built = yield* Effect.tryPromise({
      try: () =>
        Bun.build({
          entrypoints: [resolvedEntrypoint],
          target: "browser",
          format: "esm",
          splitting: false,
          plugins: [
            {
              name: "reject-node-builtins",
              setup(build) {
                build.onResolve({ filter: NODE_BUILTIN_IMPORT_FILTER }, (args) => {
                  throw new Error(`Worker ESM bundle leaks disallowed Node-only built-in import "${args.path}"`);
                });
              },
            },
          ],
        }),
      catch: (error) => `Failed to bundle Worker ESM from ${input.entrypoint}: ${formatBuildError(error)}`,
    });
    if (!built.success) {
      const messages = built.logs.map((entry) => entry.message).filter((message) => message.trim().length > 0);
      const detail = messages.length > 0 ? messages.join("; ") : "bundler reported failure";
      return yield* Effect.fail(`Failed to bundle Worker ESM from ${input.entrypoint}: ${detail}`);
    }
    if (built.outputs.length !== 1) {
      return yield* Effect.fail(`Worker ESM build from ${input.entrypoint} must produce exactly 1 self-contained module (produced ${built.outputs.length})`);
    }
    const maybeArtifact = Arr.head(built.outputs);
    if (Option.isNone(maybeArtifact)) {
      return yield* Effect.fail(`Worker ESM build from ${input.entrypoint} produced no output artifact`);
    }
    const bundleText = yield* Effect.tryPromise({
      try: () => maybeArtifact.value.text(),
      catch: (error) => `Failed to read bundled Worker ESM output: ${error instanceof Error ? error.message : String(error)}`,
    });
    const bytes = utf8Encoder.encode(bundleText);
    if (bytes.byteLength > MAX_WORKER_BUNDLE_BYTES) {
      return yield* Effect.fail(
        `Worker ESM bundle from ${input.entrypoint} exceeds maximum size (${bytes.byteLength} bytes > ${MAX_WORKER_BUNDLE_BYTES} bytes)`,
      );
    }
    const sha256 = yield* Effect.fromResult(validateWorkerBundleSource(bundleText));
    yield* fsOp(fs.makeDirectory(dirname(input.outfile), { recursive: true }));
    yield* fsOp(fs.writeFileString(input.outfile, bundleText));
    return { path: input.outfile, sha256, byteLength: bytes.byteLength };
  });
}

/**
 * Audits a built `cloudflare-worker` package directory (`dist/package`): verifies `package.json`'s `files` list includes
 * `"dist/worker.mjs"`, that the bundle file exists, is non-empty, within the `10 MiB` size cap, and valid self-contained
 * UTF-8 ESM with zero Node-only built-in leakage, and computes its verified SHA-256 hex digest.
 */
export function auditBuiltWorkerBundle(input: {
  readonly packageDir: string;
  readonly manifestFiles: unknown;
  readonly worker: WorkerBundleManifest;
}): Effect.Effect<WorkerBundleArtifact, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const normalizedMainModule = normalizeWorkerMainModule(input.worker.mainModule);
    if (!workerManifestIncludesBundleFile(input.manifestFiles, input.worker.mainModule)) {
      return yield* Effect.fail(
        `${input.packageDir}/package.json "files" must include "${normalizedMainModule}" for jive.connector.runtime "cloudflare-worker"`,
      );
    }
    const bundlePath = `${input.packageDir}/${normalizedMainModule}`;
    if (!(yield* fsOp(fs.exists(bundlePath)))) {
      return yield* Effect.fail(
        `${bundlePath} is missing: run jive:cicd:build to emit the self-contained Worker ESM bundle for jive.connector.worker.mainModule "${input.worker.mainModule}"`,
      );
    }
    const bytes = yield* fsOp(fs.readFile(bundlePath));
    if (bytes.byteLength === 0) {
      return yield* Effect.fail(`${bundlePath} is empty: Worker ESM bundle must be non-empty`);
    }
    if (bytes.byteLength > MAX_WORKER_BUNDLE_BYTES) {
      return yield* Effect.fail(`${bundlePath} exceeds maximum Worker bundle size (${bytes.byteLength} bytes > ${MAX_WORKER_BUNDLE_BYTES} bytes)`);
    }
    const decoded = yield* Effect.fromResult(
      Result.try({
        try: () => utf8Decoder.decode(bytes),
        catch: () => `${bundlePath} is not valid UTF-8 ESM text`,
      }),
    );
    yield* Effect.fromResult(Result.mapError(validateWorkerBundleSource(decoded), (reason) => `${bundlePath} failed Worker bundle audit: ${reason}`));
    const sha256 = computeWorkerBundleSha256(bytes);
    if (!isValidBundleSha256(sha256)) {
      return yield* Effect.fail(`${bundlePath} produced an invalid SHA-256 digest: ${sha256}`);
    }
    return { path: bundlePath, sha256, byteLength: bytes.byteLength };
  });
}
