import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Record } from "effect";
import { CI_STEP_TIMINGS_ENV, CI_TELEMETRY_ACTIVE_ENV, CI_TELEMETRY_DISABLED_ENV, currentEnvironment } from "jive-abstract-library";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { jive, version } from "../package.json";
import { devDependencies as templateDevDependencies, dependencies as templateDependencies } from "../src/template/package.json";
import { PackageJsonSchema } from "../tools/resource-cli/public/manifest";
import { PACKAGE_SCHEMA_FILE, renderPackageSchema } from "../tools/resource-cli/public/package-schema";

/**
 * The audit a connector gets, run as its pipeline runs it: on a new connector as `jive create` and `jive-connector create` make
 * it, then with one mistake at a time, each of which must fail it. A stand-in for `bunx` answers for the Convex CLI, so no test
 * here starts a backend: the audit's own checks of the generated code and the example app come after the library's.
 */

// An audit starts a type check, a test run and the linter, and these tests run them side by side.
const TIMEOUT_MS = 240_000;

const checkout = resolve(import.meta.dir, "..");
const CLI = join(checkout, "src/entrypoints/jive-connector.ts");
const ABSTRACT = "jive-abstract-connector";
/** Outside this repository, whose .gitignore and node_modules folder would hide a connector in it from the linter. */
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "created-connector-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const bin = join(scratch, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "bunx"), '#!/bin/sh\necho "bunx $*"\n');
chmodSync(join(bin, "bunx"), 0o755);
const ISOLATED_CI_ENV_VARS = new Set([
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
]);
/** This process's environment without Convex credentials or outer CI/telemetry vars, using the real PATH (for real `tsc` builds). */
const realEnvironment: Readonly<Record<string, string>> = {
  ...Record.filter(currentEnvironment(), (_, name) => !name.startsWith("CONVEX_") && !name.startsWith("JIVE_") && !ISOLATED_CI_ENV_VARS.has(name)),
  [CI_TELEMETRY_DISABLED_ENV]: "1",
};
/** Same isolated environment with the stub `bunx` prepended to PATH so audits don't boot a live Convex backend. */
const environment = Record.map(realEnvironment, (value, name) => (name === "PATH" ? `${bin}:${value}` : value));

async function run(
  command: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string>> = environment,
): Promise<{ readonly exitCode: number; readonly output: string }> {
  const child = Bun.spawn([...command], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, output: stdout + stderr };
}

/** Names as long as a system's can be, so a line that a longer name makes too long is found here. */
const names = { packageName: "jive-connector-continuous-integration", componentName: "continuousIntegration" };

/** The sample as `jive create connector` renders it: each literal of `jive.abstract.replacements`, replaced. */
function fromTemplate(connector: string): void {
  const template = join(checkout, "src/template");
  const literals = Object.entries(jive.abstract.replacements).map(([literal, input]) => ({
    literal,
    value: input === "packageName" ? names.packageName : names.componentName,
  }));
  for (const entry of readdirSync(template, { recursive: true, withFileTypes: true }).filter((each) => each.isFile())) {
    const from = join(entry.parentPath, entry.name);
    const to = join(connector, relative(template, from));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(
      to,
      literals.reduce((text, { literal, value }) => text.replaceAll(literal, value), readFileSync(from, "utf8")),
    );
  }
}

/** What `jive-connector create` writes, before it installs anything, with the code Convex generates for it. */
async function fromCli(connector: string): Promise<void> {
  const { exitCode, output } = await run(
    [process.execPath, CLI, "create", connector, "--name", names.packageName, "--component", names.componentName, "--no-install"],
    checkout,
  );
  expect({ exitCode, output: exitCode === 0 ? "" : output }).toEqual({ exitCode: 0, output: "" });
  cpSync(join(checkout, "src/template/src/component/_generated"), join(connector, "src/component/_generated"), { recursive: true });
}

/** This checkout's source as the package the build makes of it, for `connector` to import. */
function installAbstract(connector: string): void {
  const installed = join(connector, "node_modules", ABSTRACT);
  mkdirSync(installed);
  writeFileSync(
    join(installed, "package.json"),
    JSON.stringify({ name: ABSTRACT, version, type: "module", exports: { ".": "./src/index.ts", "./tsconfig.package.json": "./tsconfig.package.json" } }),
  );
  for (const shipped of ["src", "tsconfig.package.json"]) symlinkSync(join(checkout, shipped), join(installed, shipped));
}

/** A new connector as a clone and `bun install` leave it: this checkout stands in for the abstract, and what it has installed for the rest. */
async function newConnector(name: string, make: (connector: string) => void | Promise<void>): Promise<string> {
  const connector = join(scratch, name);
  mkdirSync(connector);
  await make(connector);
  mkdirSync(join(connector, "node_modules"));
  const installed = join(checkout, "node_modules");
  for (const entry of readdirSync(installed).filter((each) => each !== ABSTRACT)) symlinkSync(join(installed, entry), join(connector, "node_modules", entry));
  installAbstract(connector);
  expect((await run(["git", "init", "--quiet", "."], connector)).exitCode).toBe(0);
  return connector;
}

/**
 * The connector's package as far as a type check needs it, since a real build runs the TypeScript that this `bunx` stands in for. It
 * is not in dist/package, so the audit still ends at the check that needs the real one, before it installs anything.
 */
function addBuiltPackage(connector: string): void {
  const built = join(connector, "dist/for-type-check");
  mkdirSync(built, { recursive: true });
  writeFileSync(join(built, "package.json"), JSON.stringify({ name: names.packageName, exports: { "./convex.config.js": { types: "./convex.config.ts" } } }));
  writeFileSync(join(built, "convex.config.ts"), 'export { default } from "../../src/component/convex.config";\n');
  writeFileSync(join(connector, PACKAGE_SCHEMA_FILE), renderPackageSchema(PackageJsonSchema));
}

async function audit(connector: string): Promise<{ readonly exitCode: number; readonly output: string }> {
  expect((await run(["git", "add", "--all"], connector)).exitCode).toBe(0);
  return await run([process.execPath, CLI, "cicd", "audit"], connector);
}

// An installed command that no install script set up replaces its own file the first time it runs. Another start of it at that
// moment fails, and the audits below start it side by side.
beforeAll(async () => {
  expect((await run([join(checkout, "node_modules/.bin/jive-library"), "--version"], checkout)).exitCode).toBe(0);
}, TIMEOUT_MS);

describe("a new connector's audit", () => {
  test.concurrent.each([
    { name: "jive create connector", make: fromTemplate },
    { name: "jive-connector create", make: fromCli },
  ])(
    "passes the library's checks as $name makes it, then checks the generated code",
    async ({ name, make }) => {
      const connector = await newConnector(name.replaceAll(" ", "-"), make);
      addBuiltPackage(connector);
      const { output } = await audit(connector);
      expect(output).toContain("--noEmit -p tsconfig.json");
      expect(output).toContain("0 problem(s) in ");
      expect(output).not.toContain("✗ bun fmt failed");
      // The example app is type-checked as Convex reads it, by a tsconfig.json of its own.
      expect(output).toContain("Type-checking 1 TypeScript file(s) more with the options of example/convex/tsconfig.json");
      expect(output).not.toContain("error TS");
      // Then the connector's own checks, up to the one that needs a build.
      expect(output).toContain("bunx convex codegen --component-dir ./src/component");
      expect(output).toEndWith("✗ dist/package has no built package: run the jive:cicd:build hook first\n");
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "leaves no dist/audit-app or dist/audit-package.tgz behind after a built connector passes jive-connector cicd audit",
    async () => {
      const connector = await newConnector("built-audit-hygiene", fromTemplate);
      const manifestPath = join(connector, "package.json");
      // The candidate version under test is not published to npm yet, so point the throwaway audit install at latest.
      const updatedManifest = readFileSync(manifestPath, "utf8").replaceAll(`"${ABSTRACT}": "${version}"`, `"${ABSTRACT}": "latest"`);
      writeFileSync(manifestPath, updatedManifest);
      const buildResult = await run([process.execPath, CLI, "cicd", "build"], connector, realEnvironment);
      expect({ exitCode: buildResult.exitCode, output: buildResult.exitCode === 0 ? "" : buildResult.output }).toEqual({ exitCode: 0, output: "" });
      const { exitCode, output } = await audit(connector);
      expect({ exitCode, output: exitCode === 0 ? "" : output }).toEqual({ exitCode: 0, output: "" });
      expect(existsSync(join(connector, "dist/audit-app"))).toBe(false);
      expect(existsSync(join(connector, "dist/audit-package.tgz"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test.concurrent(
    "fails before the first build, since the example app imports the package as the build leaves it",
    async () => {
      const connector = await newConnector("not-built", fromTemplate);
      writeFileSync(join(connector, PACKAGE_SCHEMA_FILE), renderPackageSchema(PackageJsonSchema));
      const { exitCode, output } = await audit(connector);
      expect(Bun.stripANSI(output)).toContain(`error TS2307: Cannot find module '${names.packageName}/convex.config.js'`);
      expect(output).toEndWith("✗ jive-library cicd audit exited 1\n");
      expect(exitCode).toBe(1);
    },
    TIMEOUT_MS,
  );

  const mistakes: ReadonlyArray<{ readonly name: string; readonly file: string; readonly text: string; readonly says: ReadonlyArray<string> }> = [
    {
      name: "a null",
      file: "src/component/broken.ts",
      text: "export const broken = null;\n",
      says: ["null is banned", "src/component/broken.ts:1:23", "✗ bun lint failed"],
    },
    {
      name: "a document used as Convex gives it",
      file: "src/component/broken.ts",
      text: 'import { query } from "./_generated/server";\n\nexport const broken = query({ args: {}, handler: async (ctx) => [await ctx.db.query("connections").withIndex("by_creation_time").first()] });\n',
      says: ["This can be null: pass it to Option.fromNullOr right here.  no-inferred-nullish", "✗ type-aware rules failed"],
    },
    {
      name: "an Option whose name doesn't start with maybe",
      file: "src/component/broken.ts",
      text: 'import { Option } from "effect";\n\nexport const broken = Option.some(1);\n',
      says: ["start its name with maybe, as in maybeBroken.  maybe-prefix", "✗ type-aware rules failed"],
    },
    {
      name: "a file that isn't formatted",
      file: "src/component/broken.ts",
      text: "export const broken = [1,2]\n",
      says: ["src/component/broken.ts\n", "✗ bun fmt failed"],
    },
    {
      name: "a type error in a test",
      file: "test/broken.ts",
      text: "export const broken: string = 1;\n",
      says: ["test/broken.ts(1,14): error TS2322", "✗ tsc exited"],
    },
  ];
  mistakes.forEach(({ name, file, text, says }, index) => {
    test.concurrent(
      `fails on ${name}, before the connector's own checks`,
      async () => {
        const connector = await newConnector(`mistake-${index}`, fromTemplate);
        addBuiltPackage(connector);
        mkdirSync(dirname(join(connector, file)), { recursive: true });
        writeFileSync(join(connector, file), text);
        const { exitCode, output } = await audit(connector);
        for (const each of says) expect(output).toContain(each);
        expect(output).not.toContain("bunx convex");
        expect(output).toEndWith("✗ jive-library cicd audit exited 1\n");
        expect(exitCode).toBe(1);
      },
      TIMEOUT_MS,
    );
  });
});

test("the sample connector names this version, and the types its tsconfig.json asks for", () => {
  expect(templateDependencies[ABSTRACT]).toBe(version);
  expect(Object.keys(templateDevDependencies)).toContain("@types/bun");
});
