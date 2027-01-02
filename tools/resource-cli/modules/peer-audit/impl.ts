import { Effect, FileSystem, Formatter, Option, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { currentEnvironment } from "jive-abstract-library";
import { join } from "node:path";
import { PACKAGE_OUTDIR } from "../../common/constants";
import type { PackageJson } from "../../public/manifest";
import { resourceModules } from "../index";
import type { IPeerAudit } from "./interface";
import { Installed, fixtureAdapters, fixtureEnvironment, peerFailures, peerPlan, type Versions } from "./plan";

const TARBALL = "connector.tgz";
const DIRECTORY = "node_modules";
const CLIENT_TEST = [
  'import { test, expect } from "bun:test";',
  'test("load source client", async () => { expect(Object.keys(await import("./src/client/index")).length).toBeGreaterThan(0); });',
  "",
].join("\n");

export class PeerAuditImpl extends implementing(resourceModules.PeerAudit).uses(FileSystem.FileSystem, resourceModules.Process) implements IPeerAudit {
  *check(pkg: PackageJson): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const peerDeps = Option.getOrElse(pkg.peerDependencies, () => ({}));
    const directDeps = Option.getOrElse(pkg.dependencies, () => ({}));
    const plan = peerPlan(peerDeps, directDeps);
    if (plan.errors.length > 0) return yield* Effect.fail(plan.errors.join("\n"));
    yield* Effect.acquireUseRelease(
      pipe(
        fs.makeTempDirectory({ prefix: "connector-peers-" }),
        Effect.mapError((error) => error.message),
      ),
      (root) => Effect.gen(() => this.checkIn(root, pkg, plan)),
      (root) => pipe(fs.remove(root, { recursive: true, force: true }), Effect.orDie),
    );
  }

  private *checkIn(root: string, pkg: PackageJson, plan: ReturnType<typeof peerPlan>): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    yield* this.dependencies.Process.run({
      command: "bun",
      args: ["pm", "pack", "--quiet", "--filename", join(root, TARBALL)],
      cwd: PACKAGE_OUTDIR,
      ...fixtureEnvironment(currentEnvironment(), root),
      purpose: "pack the connector for compatibility checks",
    });

    // Resolve without the connector, its development pins or its lock. Reuse exact results in both test environments.
    const resolver = join(root, "resolve");
    yield* this.install(resolver, { dependencies: plan.newest });
    const newest = yield* this.versions(resolver, plan.newest);
    const packed = { [pkg.name]: `file:../${TARBALL}` };
    const standalone = join(root, "standalone");
    yield* this.install(standalone, { dependencies: packed });
    const automatic = yield* this.versions(standalone, plan.newest);
    yield* this.inspect(standalone, automatic);
    yield* this.smoke(standalone, pkg.name);

    for (const [target, selected] of Object.entries({ minimum: plan.minimum, newest, organization: plan.host })) {
      yield* Effect.log(`Testing ${pkg.name} (${target}) with ${Formatter.formatJson(selected)}`);
      const app = join(root, target);
      const adapters = fixtureAdapters(selected);
      yield* this.install(app, { dependencies: { ...packed, ...adapters, ...selected } });
      yield* this.inspect(app, selected);
      yield* this.smoke(app, pkg.name);
      if (target === "organization") continue;

      const source = join(root, `${target}-source`);
      yield* this.io(fs.makeDirectory(source));
      yield* this.dependencies.Process.run({
        command: "git",
        args: ["checkout-index", "--all", `--prefix=${source}/`],
        cwd: ".",
        ...fixtureEnvironment(currentEnvironment(), root),
        purpose: "stage tracked connector sources without the checkout's installed dependencies",
      });
      yield* this.io(fs.remove(join(source, "bun.lock"), { force: true }));
      const raw = yield* this.io(fs.readFileString(join(source, "package.json")));
      const manifest = yield* pipe(
        Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(raw),
        Effect.mapError((error) => error.message),
      );
      const devDeps = Option.getOrElse(pkg.devDependencies, () => ({}));
      yield* this.install(source, { ...manifest, devDependencies: { ...adapters, ...devDeps, ...selected } });
      yield* this.inspect(source, selected);
      // Test the manifest built with these peers. The build hook does not re-enter the audit.
      yield* this.run(source, ["run", "jive:cicd:build"], "build the connector with the selected peers");
      yield* this.run(source, ["./node_modules/typescript/bin/tsc", "--noEmit", "-p", "tsconfig.json"], "type-check the connector");
      // The empty scaffold has only a test preload. Make it exercise the actual client as well.
      yield* this.io(fs.writeFileString(join(source, "connector-peer-client.test.ts"), CLIENT_TEST));
      yield* this.run(source, ["test"], "run the full connector suite");
    }
  }

  private *install(cwd: string, manifest: Readonly<Record<string, unknown>>): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    yield* this.io(fs.makeDirectory(cwd, { recursive: true }));
    yield* this.io(fs.writeFileString(join(cwd, "package.json"), Formatter.formatJson({ private: true, ...manifest })));
    yield* this.run(cwd, ["install", "--ignore-scripts", "--no-cache", "--linker", "hoisted"], "install compatibility fixture");
  }

  private *smoke(cwd: string, name: string): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const installed = yield* this.readPackage(join(cwd, DIRECTORY, name));
    const peerDeps = Option.getOrElse(installed.peerDependencies, () => ({}));
    const directDeps = Option.getOrElse(installed.dependencies, () => ({}));
    const manifest = peerPlan(peerDeps, directDeps);
    if (manifest.errors.length > 0) return yield* Effect.fail(manifest.errors.join("\n"));
    yield* this.io(fs.writeFileString(join(cwd, "bunfig.toml"), '[install]\nauto = "disable"\n'));
    const smokeScript = `await import(${Formatter.formatJson(name)}); await import(${Formatter.formatJson(`${name}/convex.config.js`)});`;
    yield* this.run(cwd, ["-e", smokeScript], "load the installed client and Convex configuration");
  }

  private *readPackage(root: string): EffectGen<typeof Installed.Type, string> {
    const path = join(root, "package.json");
    const content = yield* this.io(this.getDependency(FileSystem.FileSystem).readFileString(path));
    return yield* pipe(
      Schema.decodeUnknownEffect(Schema.fromJsonString(Installed))(content),
      Effect.mapError((error) => `${path}: ${error.message}`),
    );
  }

  private *versions(cwd: string, ranges: Versions): EffectGen<Versions, string> {
    const selected: Record<string, string> = {};
    for (const [name, range] of Object.entries(ranges)) {
      const installed = yield* this.readPackage(join(cwd, DIRECTORY, name));
      if (installed.name !== name || !Bun.semver.satisfies(installed.version, range)) {
        return yield* Effect.fail(`${cwd}: expected ${name} ${range}, found ${installed.name}@${installed.version}`);
      }
      selected[name] = installed.version;
    }
    return selected;
  }

  private *inspect(cwd: string, selected: Versions): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    yield* this.versions(cwd, selected);
    // Walk real installed manifests. Another copy at the very same version still has a distinct module identity.
    const root = join(cwd, DIRECTORY);
    const queue = [root];
    const visited = new Set<string>();
    for (const modules of queue) {
      const real = yield* this.io(fs.realPath(modules));
      if (visited.has(real)) continue;
      visited.add(real);
      for (const entry of yield* this.io(fs.readDirectory(modules))) {
        if (entry.startsWith(".")) continue;
        const names = entry.startsWith("@") ? (yield* this.io(fs.readDirectory(join(modules, entry)))).map((child) => join(entry, child)) : [entry];
        for (const name of names) {
          const location = join(modules, name);
          const installed = yield* this.readPackage(location);
          const failures = peerFailures({ installed, location, atRoot: modules === root && installed.name === name, selected });
          if (failures.length > 0) return yield* Effect.fail(failures.join("\n"));
          const nested = join(location, DIRECTORY);
          if (yield* this.io(fs.exists(nested))) queue.push(nested);
        }
      }
    }
  }

  private *run(cwd: string, args: ReadonlyArray<string>, purpose: string): EffectGen<void, string> {
    yield* this.dependencies.Process.run({ command: "bun", args, cwd, ...fixtureEnvironment(currentEnvironment(), cwd), purpose });
  }

  private *io<A>(operation: Effect.Effect<A, { readonly message: string }>): EffectGen<A, string> {
    return yield* pipe(
      operation,
      Effect.mapError((error) => error.message),
    );
  }
}
