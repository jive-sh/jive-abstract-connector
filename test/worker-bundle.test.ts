import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { defineComponent } from "convex/server";
import { Effect, Formatter, Option, Predicate, Record, Result, Schema, pipe } from "effect";
import { CI_TELEMETRY_DISABLED_ENV, currentEnvironment } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  FORBIDDEN_WORKER_MANIFEST_FIELDS,
  isValidBundleSha256,
  type ConnectorIdentity,
  type WebhookIngressDescriptor,
  type WorkerBundleManifest,
} from "../src/index";
import { connectorAbstract } from "../src/internal/cli/abstract";
import { layerLive } from "../tools/resource-cli/common/layer";
import { publishedManifestOf } from "../tools/resource-cli/modules/component-package/published-manifest";
import {
  auditBuiltWorkerBundle,
  computeWorkerBundleSha256,
  emitWorkerBundle,
  isNodeBuiltinSpecifier,
  MAX_WORKER_BUNDLE_BYTES,
  normalizeWorkerMainModule,
  validateWorkerBundleSource,
  WORKER_BUNDLE_RELATIVE_PATH,
  workerManifestIncludesBundleFile,
} from "../tools/resource-cli/modules/component-package/worker-bundle";
import { resourceModules } from "../tools/resource-cli/modules/index";
import { ConnectorIdentitySchema, ConnectorManifestSchema, connectorManifestOf } from "../tools/resource-cli/public/connector-manifest";
import { PackageJsonSchema } from "../tools/resource-cli/public/manifest";
import { commonScaffoldFiles } from "../tools/resource-cli/public/scaffold";

const SAMPLE_WORKER: WorkerBundleManifest = {
  connector: "worker-sample",
  mainModule: "dist/worker.mjs",
  compatibilityDate: "2026-01-01",
  compatibilityFlags: ["nodejs_compat"],
  allowedHosts: ["api.worker-sample.example", "*.worker-sample.example"],
  allowDynamicConnectionHost: true,
};

const SAMPLE_WEBHOOK_INGRESS: WebhookIngressDescriptor = {
  connector: "worker-sample",
  edgeVerify: {
    kind: "ip-allowlist-feed",
    url: "https://api.worker-sample.example/meta",
    jsonPath: ["hooks"],
    refreshIntervalSeconds: 3600,
  },
  handshake: { kind: "header-equals-ok", header: "x-sample-event", value: "ping" },
  routingKey: { from: "jsonPath", path: ["installation", "id"] },
  deliveryId: { from: "header", name: "x-sample-delivery" },
  maxBodyBytes: 1_048_576,
};

const SAMPLE_BASE_IDENTITY: ConnectorIdentity = {
  system: "worker-sample",
  name: "Worker Sample",
  signIn: { _tag: "NotOffered" },
  reach: "account",
  passkeySites: [],
};

const fileIn = (files: Readonly<Record<string, string>>, path: string): string => Option.getOrThrow(Record.get(files, path));

interface WorkerDefaultExport {
  readonly fetch: (request: Request, env: Readonly<Record<string, unknown>>) => Promise<Response>;
}

const isWorkerDefaultExport = (value: unknown): value is WorkerDefaultExport =>
  Predicate.isObject(value) && Predicate.hasProperty(value, "fetch") && Predicate.isFunction(value.fetch);

describe("Worker ESM bundle pure helpers", () => {
  test("normalizes mainModule paths and verifies SHA-256 computation", () => {
    expect(WORKER_BUNDLE_RELATIVE_PATH).toBe("dist/worker.mjs");
    expect(normalizeWorkerMainModule("dist/worker.mjs")).toBe("dist/worker.mjs");
    expect(normalizeWorkerMainModule("./dist/worker.mjs")).toBe("dist/worker.mjs");

    const emptyDigest = computeWorkerBundleSha256("");
    expect(emptyDigest).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(isValidBundleSha256(emptyDigest)).toBe(true);

    const sampleText = "export default { async fetch() { return new Response('ok'); } };\n";
    const fromText = computeWorkerBundleSha256(sampleText);
    const fromBytes = computeWorkerBundleSha256(new TextEncoder().encode(sampleText));
    expect(fromText).toBe(fromBytes);
    expect(isValidBundleSha256(fromText)).toBe(true);
    expect(computeWorkerBundleSha256("hello\n")).toBe("5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03");
  });

  test("identifies disallowed Node.js built-in specifiers", () => {
    for (const builtin of ["node:fs", "node:crypto", "node:path", "node:child_process", "fs", "fs/promises", "path", "child_process", "os", "net", "http"]) {
      expect({ builtin, blocked: isNodeBuiltinSpecifier(builtin) }).toEqual({ builtin, blocked: true });
    }
    for (const nonBuiltin of ["", "./helper.mjs", "../shared.js", "/abs.js", "@scope/pkg", "effect", "jive-abstract-connector"]) {
      expect({ nonBuiltin, blocked: isNodeBuiltinSpecifier(nonBuiltin) }).toEqual({ nonBuiltin, blocked: false });
    }
  });

  test("validates self-contained ESM bundle source and rejects empty, Node built-in, and unbundled imports", () => {
    const validBundle = [
      `// mentioning "node:fs" in a comment or string literal must not trigger a false positive`,
      `const doc = 'import fs from "node:fs"';`,
      `export default { async fetch() { return new Response(doc); } };`,
      "",
    ].join("\n");
    expect(validateWorkerBundleSource(validBundle)).toEqual(Result.succeed(computeWorkerBundleSha256(validBundle)));

    expect(Result.isFailure(validateWorkerBundleSource(""))).toBe(true);
    expect(Result.isFailure(validateWorkerBundleSource("   \n\t  "))).toBe(true);
    expect(Result.isFailure(validateWorkerBundleSource("export default {{{"))).toBe(true);

    for (const leakedBundle of [
      `import fs from "node:fs"; export default fs;`,
      `import { execFile } from "child_process"; export default execFile;`,
      `import { readFile } from "fs/promises"; export default readFile;`,
      `export async function load() { return await import("node:os"); }`,
      `const net = require("node:net"); export default net;`,
    ]) {
      const checked = validateWorkerBundleSource(leakedBundle);
      expect(Result.isFailure(checked) && checked.failure).toContain("disallowed Node-only built-in");
    }

    for (const unbundled of [`import { Effect } from "effect"; export default Effect;`, `import helper from "./chunk.mjs"; export default helper;`]) {
      const checked = validateWorkerBundleSource(unbundled);
      expect(Result.isFailure(checked) && checked.failure).toContain("not self-contained");
    }
  });

  test("enforces the 10 MiB (10_485_760-byte) maximum Worker ESM bundle size boundary", () => {
    expect(MAX_WORKER_BUNDLE_BYTES).toBe(10_485_760);

    const prefix = "export default { fetch() { return new Response('ok'); } };\n// ";
    const atLimit = `${prefix}${"a".repeat(MAX_WORKER_BUNDLE_BYTES - prefix.length)}`;
    expect(new TextEncoder().encode(atLimit).byteLength).toBe(MAX_WORKER_BUNDLE_BYTES);
    expect(validateWorkerBundleSource(atLimit)).toEqual(Result.succeed(computeWorkerBundleSha256(atLimit)));

    const overLimit = `${prefix}${"a".repeat(MAX_WORKER_BUNDLE_BYTES - prefix.length + 1)}`;
    expect(new TextEncoder().encode(overLimit).byteLength).toBe(MAX_WORKER_BUNDLE_BYTES + 1);
    const overLimitChecked = validateWorkerBundleSource(overLimit);
    expect(Result.isFailure(overLimitChecked)).toBe(true);
    expect(Result.isFailure(overLimitChecked) && overLimitChecked.failure).toContain("10485761");
    expect(Result.isFailure(overLimitChecked) && overLimitChecked.failure).toContain("10485760");

    // Multi-byte UTF-8 characters count by encoded byte length rather than UTF-16 string length.
    const utf8OverLimit = `${prefix}${"é".repeat((MAX_WORKER_BUNDLE_BYTES - prefix.length) / 2)}a`;
    expect(utf8OverLimit.length).toBeLessThan(MAX_WORKER_BUNDLE_BYTES);
    expect(new TextEncoder().encode(utf8OverLimit).byteLength).toBe(MAX_WORKER_BUNDLE_BYTES + 1);
    const utf8Checked = validateWorkerBundleSource(utf8OverLimit);
    expect(Result.isFailure(utf8Checked)).toBe(true);
    expect(Result.isFailure(utf8Checked) && utf8Checked.failure).toContain("10485761");
    expect(Result.isFailure(utf8Checked) && utf8Checked.failure).toContain("10485760");
  });

  test("checks package.json files array inclusion for dist/worker.mjs", () => {
    expect(workerManifestIncludesBundleFile(["dist", "dist/worker.mjs", "src"], "dist/worker.mjs")).toBe(true);
    expect(workerManifestIncludesBundleFile(["dist", "dist/worker.mjs", "src"], "./dist/worker.mjs")).toBe(true);
    expect(workerManifestIncludesBundleFile(["dist", "./dist/worker.mjs", "src"], "dist/worker.mjs")).toBe(true);
    expect(workerManifestIncludesBundleFile(["dist", "src"], "dist/worker.mjs")).toBe(false);
    expect(workerManifestIncludesBundleFile([], "dist/worker.mjs")).toBe(false);
    expect(workerManifestIncludesBundleFile("dist/worker.mjs", "dist/worker.mjs")).toBe(false);
  });
});

describe("Worker manifest emission and Convex-component backward compatibility", () => {
  const Source = Schema.StructWithRest(Schema.Struct({ jive: Schema.Record(Schema.String, Schema.Unknown) }), [Schema.Record(Schema.String, Schema.Unknown)]);
  const files = commonScaffoldFiles(connectorAbstract, { packageName: "jive-connector-worker-sample", componentName: "workerSample" });
  const source = Schema.decodeUnknownSync(Schema.fromJsonString(Source))(fileIn(files, "package.json"));
  const packageJson = Schema.decodeUnknownSync(PackageJsonSchema)(source);
  const component = defineComponent("workerSample");

  test("publishedManifestOf includes dist/worker.mjs in files only for cloudflare-worker connectors", () => {
    const workerConnector = {
      identity: "workerSampleIdentity",
      component: "workerSample",
      environment: [],
      runtime: "cloudflare-worker" as const,
      worker: SAMPLE_WORKER,
      webhookIngress: SAMPLE_WEBHOOK_INGRESS,
    };
    const workerManifest = publishedManifestOf({
      packageJson,
      version: "0.1.0-local",
      rootFiles: ["README.md"],
      hasConnect: false,
      connector: workerConnector,
    });
    expect(workerManifest["files"]).toEqual(["dist", "dist/worker.mjs", "src", "README.md"]);
    expect(workerManifest["jive"]).toEqual({ connector: workerConnector });

    const dotSlashWorker = { ...workerConnector, worker: { ...SAMPLE_WORKER, mainModule: "./dist/worker.mjs" as const } };
    const dotSlashManifest = publishedManifestOf({ packageJson, version: "0.1.0-local", rootFiles: [], hasConnect: false, connector: dotSlashWorker });
    expect(dotSlashManifest["files"]).toEqual(["dist", "dist/worker.mjs", "src"]);

    const legacyConvex = { identity: "workerSampleIdentity", component: "workerSample", environment: [] };
    const legacyManifest = publishedManifestOf({ packageJson, version: "0.1.0-local", rootFiles: ["README.md"], hasConnect: false, connector: legacyConvex });
    expect(legacyManifest["files"]).toEqual(["dist", "src", "README.md"]);

    const explicitConvex = { ...legacyConvex, runtime: "convex-component" as const };
    const explicitConvexManifest = publishedManifestOf({ packageJson, version: "0.1.0-local", rootFiles: [], hasConnect: false, connector: explicitConvex });
    expect(explicitConvexManifest["files"]).toEqual(["dist", "src"]);
  });

  test("connectorManifestOf emits runtime/worker/webhookIngress and rejects forbidden fields or mismatches", () => {
    const validIdentity = { ...SAMPLE_BASE_IDENTITY, runtime: "cloudflare-worker" as const, worker: SAMPLE_WORKER, webhookIngress: SAMPLE_WEBHOOK_INGRESS };
    expect(Schema.is(ConnectorIdentitySchema)(validIdentity)).toBe(true);
    expect(connectorManifestOf({ entry: { workerSampleIdentity: validIdentity }, component })).toEqual(
      Result.succeed({
        identity: "workerSampleIdentity",
        component: "workerSample",
        environment: [],
        runtime: "cloudflare-worker",
        worker: SAMPLE_WORKER,
        webhookIngress: SAMPLE_WEBHOOK_INGRESS,
      }),
    );

    const legacyConvexIdentity = { ...SAMPLE_BASE_IDENTITY };
    expect(connectorManifestOf({ entry: { workerSampleIdentity: legacyConvexIdentity }, component })).toEqual(
      Result.succeed({
        identity: "workerSampleIdentity",
        component: "workerSample",
        environment: [],
      }),
    );

    for (const forbiddenField of FORBIDDEN_WORKER_MANIFEST_FIELDS) {
      const invalidIdentity = { ...validIdentity, worker: { ...SAMPLE_WORKER, [forbiddenField]: "forbidden-value" } };
      const read = connectorManifestOf({ entry: { workerSampleIdentity: invalidIdentity }, component });
      expect({ forbiddenField, failed: Result.isFailure(read) }).toEqual({ forbiddenField, failed: true });
      expect(Result.isFailure(read) && read.failure).toStartWith("Invalid runtime/worker manifest on workerSampleIdentity:");
    }

    const mismatchedWebhook = connectorManifestOf({
      entry: {
        workerSampleIdentity: {
          ...validIdentity,
          webhookIngress: { ...SAMPLE_WEBHOOK_INGRESS, connector: "other-connector" },
        },
      },
      component,
    });
    expect(Result.isFailure(mismatchedWebhook) && mismatchedWebhook.failure).toContain("must match jive.connector.worker.connector");

    const missingWorker = connectorManifestOf({ entry: { workerSampleIdentity: { ...SAMPLE_BASE_IDENTITY, runtime: "cloudflare-worker" } }, component });
    expect(Result.isFailure(missingWorker) && missingWorker.failure).toContain("jive.connector.worker is required");

    const workerOnConvex = connectorManifestOf({
      entry: { workerSampleIdentity: { ...SAMPLE_BASE_IDENTITY, runtime: "convex-component", worker: SAMPLE_WORKER } },
      component,
    });
    expect(Result.isFailure(workerOnConvex) && workerOnConvex.failure).toContain('requires jive.connector.runtime to be "cloudflare-worker"');
  });
});

describe("emitWorkerBundle and auditBuiltWorkerBundle", () => {
  const scratchParent = resolve(import.meta.dir, "../.scratch");
  mkdirSync(scratchParent, { recursive: true });
  const root = mkdtempSync(join(scratchParent, "worker-bundle-unit-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("emits a self-contained runnable ESM Worker bundle with verified SHA-256 and zero Node leakage", async () => {
    const projectDir = join(root, "valid-sandbox");
    mkdirSync(join(projectDir, "src/worker"), { recursive: true });
    mkdirSync(join(projectDir, "node_modules/jive-abstract-connector"), { recursive: true });
    symlinkSync(resolve(import.meta.dir, "../node_modules/effect"), join(projectDir, "node_modules/effect"));
    symlinkSync(resolve(import.meta.dir, "../node_modules/convex"), join(projectDir, "node_modules/convex"));
    symlinkSync(resolve(import.meta.dir, "../node_modules/jive-abstract-resource-provider"), join(projectDir, "node_modules/jive-abstract-resource-provider"));
    symlinkSync(resolve(import.meta.dir, "../src"), join(projectDir, "node_modules/jive-abstract-connector/src"));
    writeFileSync(
      join(projectDir, "node_modules/jive-abstract-connector/package.json"),
      JSON.stringify({ name: "jive-abstract-connector", version: "0.35.0", type: "module", sideEffects: false, exports: { ".": "./src/index.ts" } }),
    );
    writeFileSync(join(projectDir, "src/worker/helper.ts"), `export const formatGreeting = (who: string): string => \`hello-\${who}\`;\n`);
    writeFileSync(
      join(projectDir, "src/worker/index.ts"),
      [
        `import { Effect } from "effect";`,
        `import { defineSandboxConnector } from "jive-abstract-connector";`,
        `import { formatGreeting } from "./helper";`,
        `const sandbox = defineSandboxConnector({`,
        `  connector: "worker-sample",`,
        `  allowedHosts: ["api.worker-sample.example"],`,
        `  tokenOf: (credential) => (typeof credential === "string" ? credential : "token"),`,
        `  secretsOf: (token) => [token],`,
        `  invoke: ({ operation, args }) => Effect.succeed({ operation, greeting: formatGreeting(String(args["name"])) }),`,
        `});`,
        `export default { fetch: sandbox.fetch };`,
        "",
      ].join("\n"),
    );

    const packageDir = join(projectDir, "dist/package");
    const outfile = join(packageDir, WORKER_BUNDLE_RELATIVE_PATH);
    const emittedResult = await Effect.runPromise(
      pipe(emitWorkerBundle({ entrypoint: join(projectDir, "src/worker/index.ts"), outfile }), Effect.provide(BunFileSystem.layer), Effect.result),
    );
    expect(Result.isSuccess(emittedResult)).toBe(true);
    if (Result.isFailure(emittedResult)) return;

    const emitted = emittedResult.success;
    expect(existsSync(outfile)).toBe(true);
    const diskBytes = readFileSync(outfile);
    expect(emitted.byteLength).toBe(diskBytes.byteLength);
    expect(emitted.byteLength).toBeGreaterThan(0);
    expect(emitted.sha256).toBe(computeWorkerBundleSha256(diskBytes));
    expect(isValidBundleSha256(emitted.sha256)).toBe(true);

    const auditedResult = await Effect.runPromise(
      pipe(
        auditBuiltWorkerBundle({ packageDir, manifestFiles: ["dist", "dist/worker.mjs", "src"], worker: SAMPLE_WORKER }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(auditedResult).toEqual(Result.succeed(emitted));

    // Dynamically import the bundled self-contained dist/worker.mjs and verify zero-binding sandbox invocation.
    const loaded: Readonly<Record<string, unknown>> = await import(pathToFileURL(outfile).href);
    const maybeDefaultExport = Record.get(loaded, "default");
    expect(Option.isSome(maybeDefaultExport) && isWorkerDefaultExport(maybeDefaultExport.value)).toBe(true);
    if (Option.isNone(maybeDefaultExport) || !isWorkerDefaultExport(maybeDefaultExport.value)) return;
    const handler = maybeDefaultExport.value;
    const okRes = await handler.fetch(
      new Request("https://sandbox.internal/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential: "secret-tok", operation: "greet", args: { name: "world" } }),
      }),
      {},
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ status: "ok", result: { operation: "greet", greeting: "hello-world" } });

    const forbiddenEnvRes = await handler.fetch(
      new Request("https://sandbox.internal/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credential: "secret-tok", operation: "greet", args: { name: "world" } }),
      }),
      { DB: "forbidden" },
    );
    expect(forbiddenEnvRes.status).toBe(500);
    expect(await forbiddenEnvRes.json()).toMatchObject({ status: "error", code: "bindings_forbidden" });
  });

  test("refuses bundling entrypoints that leak Node-only built-ins and refuses invalid built bundles on audit", async () => {
    const leakyDir = join(root, "leaky-worker");
    mkdirSync(join(leakyDir, "src/worker"), { recursive: true });
    writeFileSync(
      join(leakyDir, "src/worker/index.ts"),
      [`import { readFileSync } from "node:fs";`, `export default { fetch() { return new Response(readFileSync("/etc/hosts", "utf8")); } };`, ""].join("\n"),
    );
    const leakyResult = await Effect.runPromise(
      pipe(
        emitWorkerBundle({ entrypoint: join(leakyDir, "src/worker/index.ts"), outfile: join(leakyDir, "dist/package/dist/worker.mjs") }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(Result.isFailure(leakyResult)).toBe(true);
    expect(Result.isFailure(leakyResult) && leakyResult.failure).toContain("disallowed Node-only built-in");

    const auditDir = join(root, "audit-failures");
    mkdirSync(join(auditDir, "dist"), { recursive: true });

    const missingFilesEntry = await Effect.runPromise(
      pipe(
        auditBuiltWorkerBundle({ packageDir: auditDir, manifestFiles: ["dist", "src"], worker: SAMPLE_WORKER }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(Result.isFailure(missingFilesEntry) && missingFilesEntry.failure).toContain('"files" must include "dist/worker.mjs"');

    const missingBundle = await Effect.runPromise(
      pipe(
        auditBuiltWorkerBundle({ packageDir: auditDir, manifestFiles: ["dist", "dist/worker.mjs", "src"], worker: SAMPLE_WORKER }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(Result.isFailure(missingBundle) && missingBundle.failure).toContain("dist/worker.mjs is missing");

    writeFileSync(join(auditDir, "dist/worker.mjs"), "");
    const emptyBundle = await Effect.runPromise(
      pipe(
        auditBuiltWorkerBundle({ packageDir: auditDir, manifestFiles: ["dist", "dist/worker.mjs", "src"], worker: SAMPLE_WORKER }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(Result.isFailure(emptyBundle) && emptyBundle.failure).toContain("is empty");

    writeFileSync(join(auditDir, "dist/worker.mjs"), `import fs from "node:fs"; export default fs;\n`);
    const tamperedBundle = await Effect.runPromise(
      pipe(
        auditBuiltWorkerBundle({ packageDir: auditDir, manifestFiles: ["dist", "dist/worker.mjs", "src"], worker: SAMPLE_WORKER }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(Result.isFailure(tamperedBundle) && tamperedBundle.failure).toContain("disallowed Node-only built-in");
  });

  test("enforces the 10 MiB size cap during both emitWorkerBundle and auditBuiltWorkerBundle", async () => {
    const sizeDir = join(root, "size-cap");
    const auditPkgDir = join(sizeDir, "audit-pkg");
    mkdirSync(join(auditPkgDir, "dist"), { recursive: true });
    const auditBundlePath = join(auditPkgDir, "dist/worker.mjs");

    const prefix = "export default { fetch() { return new Response('ok'); } };\n// ";
    const atLimit = `${prefix}${"a".repeat(MAX_WORKER_BUNDLE_BYTES - prefix.length)}`;
    writeFileSync(auditBundlePath, atLimit);
    const atLimitAudit = await Effect.runPromise(
      pipe(
        auditBuiltWorkerBundle({ packageDir: auditPkgDir, manifestFiles: ["dist", "dist/worker.mjs", "src"], worker: SAMPLE_WORKER }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(atLimitAudit).toEqual(Result.succeed({ path: auditBundlePath, sha256: computeWorkerBundleSha256(atLimit), byteLength: MAX_WORKER_BUNDLE_BYTES }));

    const overLimit = `${prefix}${"a".repeat(MAX_WORKER_BUNDLE_BYTES - prefix.length + 1)}`;
    writeFileSync(auditBundlePath, overLimit);
    const overLimitAudit = await Effect.runPromise(
      pipe(
        auditBuiltWorkerBundle({ packageDir: auditPkgDir, manifestFiles: ["dist", "dist/worker.mjs", "src"], worker: SAMPLE_WORKER }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(Result.isFailure(overLimitAudit)).toBe(true);
    expect(Result.isFailure(overLimitAudit) && overLimitAudit.failure).toContain("10485761");
    expect(Result.isFailure(overLimitAudit) && overLimitAudit.failure).toContain("10485760");

    const oversizedDir = join(sizeDir, "oversized-emit");
    mkdirSync(join(oversizedDir, "src/worker"), { recursive: true });
    const oversizedEntry = join(oversizedDir, "src/worker/index.ts");
    const oversizedOutfile = join(oversizedDir, "dist/package/dist/worker.mjs");
    const oversizedSource = `const payload = "${"a".repeat(MAX_WORKER_BUNDLE_BYTES)}";\nexport default { fetch() { return new Response(payload); } };\n`;
    writeFileSync(oversizedEntry, oversizedSource);
    const oversizedEmit = await Effect.runPromise(
      pipe(emitWorkerBundle({ entrypoint: oversizedEntry, outfile: oversizedOutfile }), Effect.provide(BunFileSystem.layer), Effect.result),
    );
    expect(Result.isFailure(oversizedEmit)).toBe(true);
    expect(Result.isFailure(oversizedEmit) && oversizedEmit.failure).toMatch(/\(\d+ bytes > 10485760 bytes\)/);
    expect(existsSync(oversizedOutfile)).toBe(false);
  }, 30_000);
});

describe("end-to-end ComponentPackage build and audit for cloudflare-worker and convex-component", () => {
  const scratchParent = resolve(import.meta.dir, "../.scratch");
  mkdirSync(scratchParent, { recursive: true });

  const createFixture = (prefix: string) => {
    const root = mkdtempSync(join(scratchParent, prefix));
    const scaffolded = commonScaffoldFiles(connectorAbstract, { packageName: "jive-connector-worker-sample", componentName: "workerSample" });
    writeFileSync(join(root, "package.json"), fileIn(scaffolded, "package.json"));
    mkdirSync(join(root, "src/client"), { recursive: true });
    mkdirSync(join(root, "src/component/_generated"), { recursive: true });
    mkdirSync(join(root, "node_modules/jive-abstract-connector"), { recursive: true });
    symlinkSync(resolve(import.meta.dir, "../node_modules/convex"), join(root, "node_modules/convex"));
    symlinkSync(resolve(import.meta.dir, "../node_modules/effect"), join(root, "node_modules/effect"));
    symlinkSync(resolve(import.meta.dir, "../node_modules/jive-abstract-resource-provider"), join(root, "node_modules/jive-abstract-resource-provider"));
    symlinkSync(resolve(import.meta.dir, "../node_modules/typescript"), join(root, "node_modules/typescript"));
    symlinkSync(resolve(import.meta.dir, "../src"), join(root, "node_modules/jive-abstract-connector/src"));
    writeFileSync(
      join(root, "node_modules/jive-abstract-connector/package.json"),
      JSON.stringify({ name: "jive-abstract-connector", version: "0.35.0", type: "module", sideEffects: false, exports: { ".": "./src/index.ts" } }),
    );
    writeFileSync(join(root, "src/component/convex.config.ts"), fileIn(scaffolded, "src/component/convex.config.ts"));
    writeFileSync(join(root, "src/component/_generated/component.ts"), "export type ComponentApi = {};\n");
    writeFileSync(join(root, "src/component/connector.ts"), `export const connector = { providers: [] as const };\n`);
    return root;
  };

  const runBuild = (cwd: string) =>
    Bun.spawnSync(["bun", resolve(import.meta.dir, "../src/entrypoints/jive-connector.ts"), "cicd", "build"], {
      cwd,
      env: { ...currentEnvironment(), [CI_TELEMETRY_DISABLED_ENV]: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });

  const validateAuditManifest = () =>
    Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          yield* (yield* resourceModules.ComponentPackage).validateBuiltManifest();
        }),
        Effect.provide(layerLive),
        Effect.result,
      ),
    );

  test("builds dist/worker.mjs + package.json manifest parity and enforces audit refusals for cloudflare-worker", async () => {
    const root = createFixture("worker-e2e-");
    const previousCwd = process.cwd();
    try {
      mkdirSync(join(root, "src/worker"), { recursive: true });
      writeFileSync(
        join(root, "src/client/index.ts"),
        [
          `import type { ConnectorIdentity } from "jive-abstract-connector";`,
          `export const workerSampleIdentity: ConnectorIdentity = {`,
          `  system: "worker-sample",`,
          `  name: "Worker Sample",`,
          `  signIn: { _tag: "NotOffered" },`,
          `  reach: "account",`,
          `  passkeySites: [],`,
          `  runtime: "cloudflare-worker",`,
          `  worker: ${JSON.stringify(SAMPLE_WORKER)},`,
          `  webhookIngress: ${JSON.stringify(SAMPLE_WEBHOOK_INGRESS)},`,
          `};`,
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "src/worker/index.ts"),
        [
          `export default {`,
          `  async fetch(_request: Request, env: Readonly<Record<string, unknown>>): Promise<Response> {`,
          `    if (Object.keys(env).length > 0) return new Response("forbidden", { status: 500 });`,
          `    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });`,
          `  },`,
          `};`,
          "",
        ].join("\n"),
      );

      const built = runBuild(root);
      const output = `${built.stdout.toString()}${built.stderr.toString()}`;
      expect(output).toContain("Built jive-connector-worker-sample@");
      expect(output).toContain("dist/package/dist/worker.mjs");

      const manifestPath = join(root, "dist/package/package.json");
      const bundlePath = join(root, "dist/package/dist/worker.mjs");
      expect(existsSync(manifestPath)).toBe(true);
      expect(existsSync(bundlePath)).toBe(true);

      const bundleBytes = readFileSync(bundlePath);
      expect(bundleBytes.byteLength).toBeGreaterThan(0);
      const bundleSha = computeWorkerBundleSha256(bundleBytes);
      expect(isValidBundleSha256(bundleSha)).toBe(true);
      expect(output).toContain(bundleSha);

      const builtPackageJson = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            files: Schema.Array(Schema.String),
            jive: Schema.Struct({ connector: ConnectorManifestSchema }),
          }),
        ),
      )(readFileSync(manifestPath, "utf8"));
      expect(builtPackageJson.files).toContain("dist/worker.mjs");
      expect(Option.fromUndefinedOr(builtPackageJson.jive.connector.runtime)).toEqual(Option.some("cloudflare-worker"));
      expect(Option.fromUndefinedOr(builtPackageJson.jive.connector.worker)).toEqual(Option.some(SAMPLE_WORKER));
      expect(Option.fromUndefinedOr(builtPackageJson.jive.connector.webhookIngress)).toEqual(Option.some(SAMPLE_WEBHOOK_INGRESS));

      // Valid built worker package passes audit.
      process.chdir(root);
      expect(Result.isSuccess(await validateAuditManifest())).toBe(true);

      // Audit rejects every forbidden Worker manifest field in dist/package/package.json.
      const originalRaw = readFileSync(manifestPath, "utf8");
      const parsedOriginal = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(originalRaw);
      for (const forbiddenField of FORBIDDEN_WORKER_MANIFEST_FIELDS) {
        const tampered = {
          ...parsedOriginal,
          jive: {
            connector: {
              ...builtPackageJson.jive.connector,
              worker: { ...SAMPLE_WORKER, [forbiddenField]: "forbidden" },
            },
          },
        };
        writeFileSync(manifestPath, `${Formatter.formatJson(tampered, { space: 2 })}\n`);
        const failed = await validateAuditManifest();
        expect({ forbiddenField, refused: Result.isFailure(failed) }).toEqual({ forbiddenField, refused: true });
      }

      // Audit rejects dist/package/package.json when files omits dist/worker.mjs.
      writeFileSync(manifestPath, `${Formatter.formatJson({ ...parsedOriginal, files: ["dist", "src"] }, { space: 2 })}\n`);
      const missingFromFiles = await validateAuditManifest();
      expect(Result.isFailure(missingFromFiles) && missingFromFiles.failure).toContain('"files" must include "dist/worker.mjs"');

      // Restore valid manifest, then delete dist/worker.mjs -> audit must refuse missing bundle.
      writeFileSync(manifestPath, originalRaw);
      unlinkSync(bundlePath);
      const missingBundle = await validateAuditManifest();
      expect(Result.isFailure(missingBundle) && missingBundle.failure).toContain("dist/package/dist/worker.mjs is missing");

      // Truncate dist/worker.mjs to empty -> audit must refuse empty bundle.
      writeFileSync(bundlePath, "");
      const emptyBundle = await validateAuditManifest();
      expect(Result.isFailure(emptyBundle) && emptyBundle.failure).toContain("is empty");

      // Removing src/worker/index.ts causes build to fail loudly.
      process.chdir(previousCwd);
      unlinkSync(join(root, "src/worker/index.ts"));
      const missingEntryBuild = runBuild(root);
      expect(missingEntryBuild.exitCode).not.toBe(0);
      expect(`${missingEntryBuild.stdout.toString()}${missingEntryBuild.stderr.toString()}`).toContain("Worker entrypoint is missing (src/worker/index.ts)");
    } finally {
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("keeps convex-component connectors 100% backward compatible with no worker bundle required", async () => {
    const root = createFixture("convex-compat-e2e-");
    const previousCwd = process.cwd();
    try {
      writeFileSync(
        join(root, "src/client/index.ts"),
        [
          `import type { ConnectorIdentity } from "jive-abstract-connector";`,
          `export const workerSampleIdentity: ConnectorIdentity = {`,
          `  system: "worker-sample",`,
          `  name: "Worker Sample",`,
          `  signIn: { _tag: "NotOffered" },`,
          `  reach: "account",`,
          `  passkeySites: [],`,
          `};`,
          "",
        ].join("\n"),
      );

      const built = runBuild(root);
      expect(`${built.stdout.toString()}${built.stderr.toString()}`).toContain("Built jive-connector-worker-sample@");
      const manifestPath = join(root, "dist/package/package.json");
      const bundlePath = join(root, "dist/package/dist/worker.mjs");
      expect(existsSync(manifestPath)).toBe(true);
      expect(existsSync(bundlePath)).toBe(false);

      const builtPackageJson = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            files: Schema.Array(Schema.String),
            jive: Schema.Struct({ connector: ConnectorManifestSchema }),
          }),
        ),
      )(readFileSync(manifestPath, "utf8"));
      expect(builtPackageJson.files).toEqual(["dist", "src"]);
      expect(Option.isNone(Option.fromUndefinedOr(builtPackageJson.jive.connector.runtime))).toBe(true);
      expect(Option.isNone(Option.fromUndefinedOr(builtPackageJson.jive.connector.worker))).toBe(true);

      process.chdir(root);
      expect(Result.isSuccess(await validateAuditManifest())).toBe(true);
    } finally {
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
