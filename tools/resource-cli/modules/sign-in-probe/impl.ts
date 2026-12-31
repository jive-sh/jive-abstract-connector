import { createHash } from "node:crypto";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, FileSystem, Formatter, Option, Record, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { readDeviceSignInProbe, type ConnectorIdentity } from "jive-abstract-connector";
import { Git, TestSelector, currentEnvironment, type ChangedFiles } from "jive-abstract-library";
import { CLIENT_ENTRYPOINT, COMPONENT_DIR, PACKAGE_OUTDIR } from "../../common/constants";
import { CONNECTOR_MANIFEST_KEY, ConnectorIdentitySchema, ConnectorManifestSchema } from "../../public/connector-manifest";
import { resourceModules } from "../index";
import type { ISignInProbe } from "./interface";
import {
  DEFAULT_SIGN_IN_PROBE_CACHE_TTL_MS,
  DEFAULT_SIGN_IN_PROBE_CONCURRENCY,
  DEFAULT_SIGN_IN_PROBE_TIMEOUT_MS,
  FORCE_SIGN_IN_PROBE_ENV,
  SIGN_IN_PROBE_CACHE_FILE,
  SKIP_SIGN_IN_PROBE_ENV,
  SignInProbeCacheSchema,
  buildSignInProbePlan,
  computeSignInProbeDigest,
  executeSignInProbeTargets,
  formatSignInProbeFailures,
  identityDeclaresDeviceCode,
  isFreshProbeCache,
  isLoadedConnectorSurface,
  isTruthyEnvFlag,
} from "./probe";

const BUILT_DIST_DIR = `${PACKAGE_OUTDIR}/dist`;
const BUILT_CLIENT_ENTRY = `${BUILT_DIST_DIR}/client/index.js`;
const BUILT_CONNECTOR_MODULE = `${BUILT_DIST_DIR}/component/connector.js`;
const BUILT_DEVICE_SIGN_IN_MODULE = `${BUILT_DIST_DIR}/component/deviceSignIn.js`;
const SOURCE_DEVICE_SIGN_IN_FILE = `${COMPONENT_DIR}/deviceSignIn.ts`;
const SOURCE_CONNECTOR_FILE = `${COMPONENT_DIR}/connector.ts`;

const importBuiltModule = (path: string): Effect.Effect<Readonly<Record<string, unknown>>, string> =>
  Effect.tryPromise({
    try: async (): Promise<Readonly<Record<string, unknown>>> => ({ ...(await import(pathToFileURL(resolve(path)).href)) }),
    catch: (error) => `${path} couldn't be loaded for sign-in probe: ${error instanceof Error ? error.message : String(error)}`,
  });

const findIdentityExport = (entryExports: Readonly<Record<string, unknown>>): Option.Option<ConnectorIdentity> => {
  for (const value of Object.values(entryExports)) {
    const maybeIdentity = Schema.decodeUnknownOption(ConnectorIdentitySchema)(value);
    if (Option.isSome(maybeIdentity)) return maybeIdentity;
  }
  return Option.none();
};

export class SignInProbeImpl extends implementing(resourceModules.SignInProbe).uses(FileSystem.FileSystem, Git, TestSelector) implements ISignInProbe {
  *probeBuiltConnector(input: { readonly changed: ChangedFiles }): EffectGen<void, string> {
    const env = yield* Effect.sync(currentEnvironment);
    if (isTruthyEnvFlag(Record.get(env, SKIP_SIGN_IN_PROBE_ENV))) {
      yield* Effect.logWarning(`Skipping sign-in initiation probe because ${SKIP_SIGN_IN_PROBE_ENV} is set (explicit offline opt-out)`);
      return;
    }

    const hasDeviceSignIn = yield* this.exists(BUILT_DEVICE_SIGN_IN_MODULE);
    const maybeIdentity = (yield* this.exists(BUILT_CLIENT_ENTRY))
      ? findIdentityExport(yield* importBuiltModule(BUILT_CLIENT_ENTRY))
      : Option.none<ConnectorIdentity>();

    if (!hasDeviceSignIn) {
      if (Option.isSome(maybeIdentity) && identityDeclaresDeviceCode(maybeIdentity.value)) {
        return yield* Effect.fail(
          `${maybeIdentity.value.name} declares a "device-code" sign-in step in ${CLIENT_ENTRYPOINT}, but ${BUILT_DEVICE_SIGN_IN_MODULE} was not built (missing ${SOURCE_DEVICE_SIGN_IN_FILE})`,
        );
      }
      yield* Effect.log("No deviceSignIn module built; skipping sign-in initiation probe");
      return;
    }

    const forceProbe = isTruthyEnvFlag(Record.get(env, FORCE_SIGN_IN_PROBE_ENV));
    if (!forceProbe && input.changed._tag === "Compared") {
      const tracked = yield* this.dependencies.Git.listTrackedFiles();
      const candidates = [SOURCE_DEVICE_SIGN_IN_FILE, SOURCE_CONNECTOR_FILE, CLIENT_ENTRYPOINT].filter((file) => tracked.includes(file));
      if (candidates.length > 0) {
        const selection = yield* this.dependencies.TestSelection.selectFilesAffectedBy({
          changedFiles: input.changed.files,
          candidateFiles: candidates,
          maybeBaseCommit: Option.some(input.changed.commitSha),
        });
        if (selection._tag === "Affected" && selection.testFiles.length === 0) {
          yield* Effect.log(`Skipping sign-in initiation probe: no sign-in, connector, or dependency inputs changed since ${input.changed.commitSha}`);
          return;
        }
      }
    }

    const deviceSignInExports = yield* importBuiltModule(BUILT_DEVICE_SIGN_IN_MODULE);
    const maybeDescriptor = readDeviceSignInProbe(deviceSignInExports);
    if (Option.isNone(maybeDescriptor)) {
      yield* Effect.log(`${BUILT_DEVICE_SIGN_IN_MODULE} does not export a defineDeviceSignIn start action; skipping sign-in initiation probe`);
      return;
    }

    if (!(yield* this.exists(BUILT_CONNECTOR_MODULE))) {
      return yield* Effect.fail(`${BUILT_CONNECTOR_MODULE} is missing: run jive:cicd:build before running audit`);
    }
    const connectorExports = yield* importBuiltModule(BUILT_CONNECTOR_MODULE);
    const maybeConnector = Option.filter(Record.get(connectorExports, "connector"), isLoadedConnectorSurface);
    if (Option.isNone(maybeConnector)) {
      return yield* Effect.fail(`${BUILT_CONNECTOR_MODULE} does not export a defineConnector "connector" instance`);
    }

    const plan = yield* Effect.fromResult(
      buildSignInProbePlan({
        connector: maybeConnector.value,
        descriptor: maybeDescriptor.value,
        maybeIdentity,
      }),
    );

    for (const skipped of plan.skippedMethods) {
      yield* Effect.log(`Sign-in initiation probe skipping method "${skipped.methodLabel}": ${skipped.reason}`);
    }
    if (plan.targets.length === 0) {
      yield* Effect.log("All deviceSignIn methods opted out of sign-in initiation probing");
      return;
    }

    const declaredEnvNames = yield* this.readDeclaredEnvNames();
    const builtFileDigests = yield* this.hashBuiltJsFiles(BUILT_DIST_DIR);
    const digest = computeSignInProbeDigest({
      targets: plan.targets,
      builtFileDigests,
      declaredEnvNames,
      env,
    });

    const isCi = isTruthyEnvFlag(Record.get(env, "CI")) || isTruthyEnvFlag(Record.get(env, "GITHUB_ACTIONS"));
    if (!forceProbe && !isCi) {
      const maybeCache = yield* this.readProbeCache();
      if (
        Option.exists(maybeCache, (cache) =>
          isFreshProbeCache({
            cache,
            digest,
            nowMs: Date.now(),
            ttlMs: DEFAULT_SIGN_IN_PROBE_CACHE_TTL_MS,
          }),
        )
      ) {
        yield* Effect.log(
          `Sign-in initiation probe cache hit (${digest.slice(0, 12)}, ${plan.targets.length} target(s) verified recently; set ${FORCE_SIGN_IN_PROBE_ENV}=1 to re-run)`,
        );
        return;
      }
    }

    const report = yield* executeSignInProbeTargets({
      targets: plan.targets,
      maybeConcurrency: Option.some(DEFAULT_SIGN_IN_PROBE_CONCURRENCY),
      maybeTimeoutMs: Option.some(DEFAULT_SIGN_IN_PROBE_TIMEOUT_MS),
    });

    if (report.failed.length > 0) {
      return yield* Effect.fail(
        formatSignInProbeFailures({
          system: maybeDescriptor.value.system,
          failed: report.failed,
          totalTargets: plan.targets.length,
        }),
      );
    }

    if (!isCi) {
      yield* this.writeProbeCache({
        version: "v1",
        digest,
        verifiedAt: Date.now(),
        targetCount: plan.targets.length,
      });
    }

    yield* Effect.log(
      `Sign-in initiation probe passed for ${maybeDescriptor.value.name} (${report.passed.length} target(s) verified in ${report.totalDurationMs}ms)`,
    );
  }

  private *readDeclaredEnvNames(): EffectGen<ReadonlyArray<string>, string> {
    const manifestPath = `${PACKAGE_OUTDIR}/package.json`;
    if (!(yield* this.exists(manifestPath))) return [];
    const fs = this.getDependency(FileSystem.FileSystem);
    const raw = yield* this.fsOp(fs.readFileString(manifestPath));
    const maybeParsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(raw);
    if (Option.isNone(maybeParsed)) return [];
    const maybeJive = Option.flatMap(Record.get(maybeParsed.value, "jive"), Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown)));
    const maybeConnectorManifest = Option.flatMap(
      Option.flatMap(maybeJive, Record.get(CONNECTOR_MANIFEST_KEY)),
      Schema.decodeUnknownOption(ConnectorManifestSchema),
    );
    return Option.match(maybeConnectorManifest, {
      onNone: () => [],
      onSome: (manifest) => manifest.environment,
    });
  }

  private *hashBuiltJsFiles(dir: string): EffectGen<ReadonlyArray<{ readonly path: string; readonly sha256: string }>, string> {
    if (!(yield* this.exists(dir))) return [];
    const fs = this.getDependency(FileSystem.FileSystem);
    const root = resolve(dir);
    const entries: Array<{ readonly path: string; readonly sha256: string }> = [];
    const stack: Array<string> = [root];
    while (stack.length > 0) {
      const current = Option.getOrThrow(Option.fromUndefinedOr(stack.pop()));
      const names = yield* this.fsOp(fs.readDirectory(current));
      for (const name of names) {
        const full = resolve(current, name);
        const stat = yield* this.fsOp(fs.stat(full));
        if (stat.type === "Directory") {
          stack.push(full);
        } else if (stat.type === "File" && name.endsWith(".js")) {
          const bytes = yield* this.fsOp(fs.readFile(full));
          entries.push({
            path: relative(root, full).split("\\").join("/"),
            sha256: createHash("sha256").update(bytes).digest("hex"),
          });
        }
      }
    }
    return entries;
  }

  private *readProbeCache(): EffectGen<Option.Option<typeof SignInProbeCacheSchema.Type>, string> {
    if (!(yield* this.exists(SIGN_IN_PROBE_CACHE_FILE))) return Option.none();
    const fs = this.getDependency(FileSystem.FileSystem);
    const raw = yield* this.fsOp(fs.readFileString(SIGN_IN_PROBE_CACHE_FILE));
    return Schema.decodeUnknownOption(Schema.fromJsonString(SignInProbeCacheSchema))(raw);
  }

  private *writeProbeCache(cache: typeof SignInProbeCacheSchema.Type): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    yield* this.fsOp(fs.makeDirectory("dist", { recursive: true }));
    yield* this.fsOp(fs.writeFileString(SIGN_IN_PROBE_CACHE_FILE, `${Formatter.formatJson(cache, { space: 2 })}\n`));
  }

  private *exists(path: string): EffectGen<boolean, string> {
    return yield* this.fsOp(this.getDependency(FileSystem.FileSystem).exists(path));
  }

  private *fsOp<A>(operation: Effect.Effect<A, { readonly message: string }>): EffectGen<A, string> {
    return yield* pipe(
      operation,
      Effect.mapError((e) => e.message),
    );
  }
}
