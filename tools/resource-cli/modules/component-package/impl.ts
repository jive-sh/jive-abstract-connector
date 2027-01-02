import { Effect, FileSystem, Formatter, Option, Predicate, Record, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { relative, resolve } from "node:path";
import { connectorRuntimeOf, WORKER_MANIFEST_STRICT_PARSE_OPTIONS } from "jive-abstract-connector";
import { LOCAL_ENVIRONMENT, releaseVersion } from "jive-abstract-library";
import {
  BUILD_TSCONFIG_FILE,
  CLIENT_ENTRYPOINT,
  COMPONENT_CONFIG_FILE,
  COMPONENT_GENERATED_DIR,
  CONNECT_ENTRYPOINT,
  OUTDIR,
  PACKAGE_OUTDIR,
  WORKER_ENTRYPOINT,
  WORKER_ENTRYPOINT_FALLBACK,
} from "../../common/constants";
import { CONNECTOR_MANIFEST_KEY, ConnectorManifestSchema } from "../../public/connector-manifest";
import type { PackageJson } from "../../public/manifest";
import { resourceModules } from "../index";
import type { IComponentPackage } from "./interface";
import { publishedManifestOf } from "./published-manifest";
import { auditBuiltWorkerBundle, emitWorkerBundle, normalizeWorkerMainModule } from "./worker-bundle";

/** Files copied into the published package when the source package has them. */
const ROOT_FILES = ["README.md", "LICENSE"] as const;

function emitTsconfig(): string {
  // Paths in a tsconfig are relative to the file itself, which lives in dist/.
  const fromOutdir = (path: string) => relative(resolve(OUTDIR), resolve(path));
  return `${Formatter.formatJson(
    {
      compilerOptions: {
        target: "ESNext",
        lib: ["ES2023", "dom"],
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        skipLibCheck: true,
        isolatedModules: true,
        declaration: true,
        declarationMap: true,
        sourceMap: true,
        noEmit: false,
        rootDir: fromOutdir("src"),
        outDir: fromOutdir(`${PACKAGE_OUTDIR}/dist`),
      },
      include: [`${fromOutdir("src")}/**/*.ts`],
      exclude: [`${fromOutdir("src")}/**/*.test.ts`],
    },
    { space: 2 },
  )}\n`;
}

/** Where the build emits the main entry and the component's config, which it loads to read `jive.connector`. */
const BUILT_ENTRY = `${PACKAGE_OUTDIR}/dist/client/index.js`;
const BUILT_COMPONENT_CONFIG = `${PACKAGE_OUTDIR}/dist/component/convex.config.js`;

export class ComponentPackageImpl
  extends implementing(resourceModules.ComponentPackage).uses(
    FileSystem.FileSystem,
    resourceModules.TypeScript,
    resourceModules.ConvexCli,
    resourceModules.ConnectorManifest,
  )
  implements IComponentPackage
{
  *build(packageJson: PackageJson): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    if (!(yield* this.exists(COMPONENT_CONFIG_FILE))) {
      return yield* Effect.fail(`${COMPONENT_CONFIG_FILE} is missing: a resource is a Convex component, defined there with defineComponent`);
    }
    if (!(yield* this.exists(`${COMPONENT_GENERATED_DIR}/component.ts`))) {
      return yield* Effect.fail(`${COMPONENT_GENERATED_DIR} is missing: run the package's "codegen" script and commit what it writes`);
    }
    if (!(yield* this.exists(CLIENT_ENTRYPOINT))) {
      return yield* Effect.fail(`${CLIENT_ENTRYPOINT} is missing: a connector's main entry exports its identity, which its published manifest names`);
    }
    const hasConnect = yield* this.exists(CONNECT_ENTRYPOINT);

    yield* this.fsOp(fs.remove(PACKAGE_OUTDIR, { recursive: true, force: true }));
    yield* this.fsOp(fs.makeDirectory(PACKAGE_OUTDIR, { recursive: true }));
    yield* this.fsOp(fs.writeFileString(BUILD_TSCONFIG_FILE, emitTsconfig()));
    yield* Effect.log(`Emitting ${packageJson.name} into ${PACKAGE_OUTDIR}`);
    yield* this.dependencies.TypeScript.compile({ project: BUILD_TSCONFIG_FILE, purpose: "typecheck and emit the component" });

    yield* this.fsOp(fs.copy("src", `${PACKAGE_OUTDIR}/src`));
    const rootFiles: Array<string> = [];
    for (const file of ROOT_FILES) {
      if (yield* this.exists(file)) {
        yield* this.fsOp(fs.copyFile(file, `${PACKAGE_OUTDIR}/${file}`));
        rootFiles.push(file);
      }
    }

    const version = releaseVersion(packageJson.version, LOCAL_ENVIRONMENT, "");
    const connector = yield* this.dependencies.ConnectorManifest.read({ entry: BUILT_ENTRY, componentConfig: BUILT_COMPONENT_CONFIG });
    if (connectorRuntimeOf(connector) === "cloudflare-worker") {
      const maybeWorker = Option.fromUndefinedOr(connector.worker);
      if (Option.isNone(maybeWorker)) {
        return yield* Effect.fail(`jive.${CONNECTOR_MANIFEST_KEY}.worker is required when jive.${CONNECTOR_MANIFEST_KEY}.runtime is "cloudflare-worker"`);
      }
      const workerEntrypoint = yield* this.resolveWorkerEntrypoint();
      const workerOutfile = `${PACKAGE_OUTDIR}/${normalizeWorkerMainModule(maybeWorker.value.mainModule)}`;
      const emitted = yield* pipe(emitWorkerBundle({ entrypoint: workerEntrypoint, outfile: workerOutfile }), Effect.provideService(FileSystem.FileSystem, fs));
      const manifest = publishedManifestOf({ packageJson, version, rootFiles, hasConnect, connector });
      yield* this.fsOp(fs.writeFileString(`${PACKAGE_OUTDIR}/package.json`, `${Formatter.formatJson(manifest, { space: 2 })}\n`));
      yield* Effect.log(
        `Built ${packageJson.name}@${version}: identity ${connector.identity}, component ${connector.component}, worker ${emitted.path} (sha256: ${emitted.sha256})`,
      );
      return;
    }
    const manifest = publishedManifestOf({ packageJson, version, rootFiles, hasConnect, connector });
    yield* this.fsOp(fs.writeFileString(`${PACKAGE_OUTDIR}/package.json`, `${Formatter.formatJson(manifest, { space: 2 })}\n`));
    yield* Effect.log(`Built ${packageJson.name}@${version}: identity ${connector.identity}, component ${connector.component}`);
  }

  *checkGeneratedCodeCurrent(): EffectGen<void, string> {
    const before = yield* this.readGenerated();
    yield* this.dependencies.ConvexCli.codegenComponent(".");
    const after = yield* this.readGenerated();
    const isSame = Option.makeEquivalence((a: string, b: string) => a === b);
    const changed = Object.keys({ ...before, ...after })
      .filter((file) => !isSame(Record.get(before, file), Record.get(after, file)))
      .sort();
    if (changed.length > 0) {
      return yield* Effect.fail(
        `The committed ${COMPONENT_GENERATED_DIR} did not match the component; regenerating changed ` + `${changed.join(", ")}. Commit the regenerated files.`,
      );
    }
    yield* Effect.log(`${COMPONENT_GENERATED_DIR} matches the component`);
  }

  *validateBuiltManifest(): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const manifestPath = `${PACKAGE_OUTDIR}/package.json`;
    if (!(yield* this.exists(manifestPath))) {
      return yield* Effect.fail(`${PACKAGE_OUTDIR} has no built package: run the jive:cicd:build hook first`);
    }
    const raw = yield* this.fsOp(fs.readFileString(manifestPath));
    const parsed = yield* pipe(
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(raw),
      Effect.mapError((error) => `${manifestPath} is not a valid JSON object: ${error.message}`),
    );
    const maybeJive = Option.filter(Record.get(parsed, "jive"), Predicate.isObject);
    const maybeConnector = Option.flatMap(maybeJive, Record.get(CONNECTOR_MANIFEST_KEY));
    if (Option.isNone(maybeConnector)) {
      return yield* Effect.fail(`${manifestPath} is missing jive.${CONNECTOR_MANIFEST_KEY}: run jive:cicd:build first`);
    }
    const connector = yield* pipe(
      Schema.decodeUnknownEffect(ConnectorManifestSchema, WORKER_MANIFEST_STRICT_PARSE_OPTIONS)(maybeConnector.value),
      Effect.mapError((error) => `${manifestPath} has invalid jive.${CONNECTOR_MANIFEST_KEY}: ${error.message}`),
    );
    if ((yield* this.exists(BUILT_ENTRY)) && (yield* this.exists(BUILT_COMPONENT_CONFIG))) {
      yield* this.dependencies.ConnectorManifest.read({ entry: BUILT_ENTRY, componentConfig: BUILT_COMPONENT_CONFIG });
    }
    if (connectorRuntimeOf(connector) === "cloudflare-worker") {
      const maybeWorker = Option.fromUndefinedOr(connector.worker);
      if (Option.isNone(maybeWorker)) {
        return yield* Effect.fail(`${manifestPath} is missing jive.${CONNECTOR_MANIFEST_KEY}.worker for runtime "cloudflare-worker"`);
      }
      const audited = yield* pipe(
        auditBuiltWorkerBundle({
          packageDir: PACKAGE_OUTDIR,
          manifestFiles: Option.getOrElse(Record.get(parsed, "files"), () => []),
          worker: maybeWorker.value,
        }),
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      yield* Effect.log(`${audited.path} is valid (sha256: ${audited.sha256}, ${audited.byteLength} bytes)`);
    }
    yield* Effect.log(`${manifestPath} jive.${CONNECTOR_MANIFEST_KEY} manifest is valid`);
  }

  private *resolveWorkerEntrypoint(): EffectGen<string, string> {
    if (yield* this.exists(WORKER_ENTRYPOINT)) return WORKER_ENTRYPOINT;
    if (yield* this.exists(WORKER_ENTRYPOINT_FALLBACK)) return WORKER_ENTRYPOINT_FALLBACK;
    return yield* Effect.fail(
      `Worker entrypoint is missing (${WORKER_ENTRYPOINT}): a connector with jive.${CONNECTOR_MANIFEST_KEY}.runtime "cloudflare-worker" must provide ${WORKER_ENTRYPOINT}`,
    );
  }

  /** The text of each generated file, by its name. */
  private *readGenerated(): EffectGen<Readonly<Record<string, string>>, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const contents: Record<string, string> = {};
    if (!(yield* this.exists(COMPONENT_GENERATED_DIR))) return contents;
    for (const file of yield* this.fsOp(fs.readDirectory(COMPONENT_GENERATED_DIR))) {
      contents[file] = yield* this.fsOp(fs.readFileString(`${COMPONENT_GENERATED_DIR}/${file}`));
    }
    return contents;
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
