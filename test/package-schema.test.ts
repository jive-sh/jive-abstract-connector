import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Effect, Formatter, Option, Record, Result, Schema, pipe } from "effect";
import { CI_STEP_TIMINGS_ENV, CI_TELEMETRY_ACTIVE_ENV, CI_TELEMETRY_DISABLED_ENV, currentEnvironment } from "jive-abstract-library";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { version } from "../package.json";
import { PackageJsonSchema } from "../tools/resource-cli/public/manifest";
import { PACKAGE_SCHEMA_FILE, renderPackageSchema, verifyPackageSchema } from "../tools/resource-cli/public/package-schema";

const TIMEOUT_MS = 120_000;
setDefaultTimeout(TIMEOUT_MS);

const checkout = resolve(import.meta.dir, "..");
const CLI = join(checkout, "src/entrypoints/jive-connector.ts");
const scratchParent = join(checkout, ".scratch");
mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, "package-schema-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ISOLATED_CI_ENV_VARS = new Set([
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
]);

const baseEnv = {
  ...Record.filter(currentEnvironment(), (_, name) => !name.startsWith("CONVEX_") && !ISOLATED_CI_ENV_VARS.has(name)),
  [CI_TELEMETRY_DISABLED_ENV]: "1",
  HOME: scratch,
  TMPDIR: scratch,
};

async function runCli(args: ReadonlyArray<string>, cwd: string) {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd,
    env: baseEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, stdout, stderr };
}

function makeTemplateConnector(name: string): string {
  const dir = join(scratch, name);
  cpSync(join(checkout, "src/template"), dir, { recursive: true });
  const installed = join(checkout, "node_modules");
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  for (const entry of readdirSync(installed).filter((each) => each !== "jive-abstract-connector")) {
    symlinkSync(join(installed, entry), join(dir, "node_modules", entry));
  }
  const abstractDir = join(dir, "node_modules/jive-abstract-connector");
  mkdirSync(abstractDir, { recursive: true });
  writeFileSync(
    join(abstractDir, "package.json"),
    JSON.stringify({
      name: "jive-abstract-connector",
      version,
      type: "module",
      exports: { ".": "./src/index.ts", "./tsconfig.package.json": "./tsconfig.package.json" },
    }),
  );
  for (const shipped of ["src", "tsconfig.package.json"]) {
    symlinkSync(join(checkout, shipped), join(abstractDir, shipped));
  }
  return dir;
}

describe("connector package.schema.json generation and audit checks", () => {
  test("build writes Draft-07 package.schema.json matching jive-connector dev byte-for-byte", async () => {
    const builtDir = makeTemplateConnector("build-writes-schema");
    const built = await runCli(["cicd", "build"], builtDir);
    expect({ exitCode: built.exitCode, output: built.exitCode === 0 ? "" : `${built.stdout}${built.stderr}` }).toEqual({ exitCode: 0, output: "" });

    const schemaPath = join(builtDir, PACKAGE_SCHEMA_FILE);
    expect(existsSync(schemaPath)).toBe(true);
    const builtSchema = readFileSync(schemaPath, "utf8");
    const expectedSchema = renderPackageSchema(PackageJsonSchema);
    expect(builtSchema).toBe(expectedSchema);

    const parsed = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          $schema: Schema.String,
          additionalProperties: Schema.Boolean,
          properties: Schema.Record(Schema.String, Schema.Unknown),
        }),
      ),
    )(builtSchema);
    expect(parsed.$schema).toBe("http://json-schema.org/draft-07/schema#");
    expect(parsed.additionalProperties).toBe(true);
    expect(Record.get(parsed.properties, "files")).toEqual(Option.some(false));
    expect(Record.get(parsed.properties, "exports")).toEqual(Option.some(false));
    expect(Record.get(parsed.properties, "repository")).toEqual(Option.some(false));

    const devDir = makeTemplateConnector("dev-writes-schema");
    const devSchemaPath = join(devDir, PACKAGE_SCHEMA_FILE);
    const dev = Bun.spawn([process.execPath, CLI, "dev"], {
      cwd: devDir,
      env: baseEnv,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    try {
      while (!existsSync(devSchemaPath)) await Bun.sleep(50);
    } finally {
      dev.kill();
      await dev.exited;
    }
    expect(readFileSync(devSchemaPath, "utf8")).toBe(builtSchema);
  });

  test("audit fails cleanly on missing or stale package.schema.json, missing $schema, or wrong $schema, and passes when current", async () => {
    const dir = makeTemplateConnector("audit-schema-checks");
    const manifestPath = join(dir, "package.json");
    const originalManifest = readFileSync(manifestPath, "utf8");
    const manifestObj = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(originalManifest);
    const schemaPath = join(dir, PACKAGE_SCHEMA_FILE);

    // 1. Missing package.schema.json fails cleanly before library audit.
    const missingSchema = await runCli(["cicd", "audit"], dir);
    expect(missingSchema.exitCode).toBe(1);
    expect(missingSchema.stdout).toBe("");
    expect(missingSchema.stderr).toContain("package.schema.json is missing. Run `bun run jive:cicd:build` (or `bun run dev`) to generate it.");

    // 2. Stale package.schema.json fails cleanly with refresh instructions.
    writeFileSync(schemaPath, '{"$schema":"http://json-schema.org/draft-07/schema#"}\n');
    const staleSchema = await runCli(["cicd", "audit"], dir);
    expect(staleSchema.exitCode).toBe(1);
    expect(staleSchema.stdout).toBe("");
    expect(staleSchema.stderr).toContain("package.schema.json is out of date");
    expect(staleSchema.stderr).toContain("bun run jive:cicd:build");

    // 3. Wrong $schema fails cleanly even when package.schema.json is current.
    writeFileSync(schemaPath, renderPackageSchema(PackageJsonSchema));
    writeFileSync(manifestPath, `${Formatter.formatJson({ ...manifestObj, $schema: "./other.schema.json" }, { space: 2 })}\n`);
    const wrongRef = await runCli(["cicd", "audit"], dir);
    expect(wrongRef.exitCode).toBe(1);
    expect(wrongRef.stdout).toBe("");
    expect(wrongRef.stderr).toContain("package.json does not match the abstract's schema:");
    expect(wrongRef.stderr).toContain("./package.schema.json");

    // 4. Missing $schema fails manifest validation cleanly.
    writeFileSync(manifestPath, `${Formatter.formatJson(Record.remove(manifestObj, "$schema"), { space: 2 })}\n`);
    const missingRef = await runCli(["cicd", "audit"], dir);
    expect(missingRef.exitCode).toBe(1);
    expect(missingRef.stdout).toBe("");
    expect(missingRef.stderr).toContain("package.json does not match the abstract's schema:");
    expect(missingRef.stderr).toContain("$schema");

    // 5. Restored manifest + current package.schema.json passes verifyPackageSchema.
    writeFileSync(manifestPath, originalManifest);
    const decoded = Schema.decodeUnknownSync(PackageJsonSchema)(manifestObj);
    const verified = await Effect.runPromise(
      pipe(verifyPackageSchema({ rootDir: dir, packageJson: decoded, schema: PackageJsonSchema }), Effect.provide(BunFileSystem.layer), Effect.result),
    );
    expect(Result.isSuccess(verified)).toBe(true);
  });
});
