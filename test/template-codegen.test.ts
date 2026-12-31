import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Formatter, Option, Record, Result, Schema, pipe } from "effect";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import rootPackageJson from "../package.json";
import {
  ABSTRACT_PACKAGE_NAME,
  TEMPLATE_GENERATED_DIR,
  cleanConvexEnvironment,
  diffGeneratedFiles,
  formatTemplateCodegenFailure,
  stageTemplateWorkspace,
  verifyTemplateCodegen,
} from "../tools/template-codegen";

const encoder = new TextEncoder();
const bytes = (text: string): Uint8Array => encoder.encode(text);

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "template-codegen-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relPath, text] of Object.entries(files)) {
    const fullPath = join(root, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, text);
  }
}

function makeFakeRepo(input: {
  readonly name: string;
  readonly version: string;
  readonly committedGenerated: Readonly<Record<string, string>>;
  readonly includeNodeModules: boolean;
  readonly extraTemplateFiles: Readonly<Record<string, string>>;
}): string {
  const repoRoot = join(scratch, input.name);
  mkdirSync(repoRoot, { recursive: true });
  writeFiles(repoRoot, {
    "package.json": `${Formatter.formatJson({ name: ABSTRACT_PACKAGE_NAME, version: input.version }, { space: 2 })}\n`,
    "src/index.ts": "export const connectorMarker = true;\n",
    "tsconfig.package.json": '{"extends":"jive-abstract-library/tsconfig.json"}\n',
    "src/template/package.json": `${JSON.stringify({ name: "jive-connector-example", dependencies: { [ABSTRACT_PACKAGE_NAME]: input.version } })}\n`,
    "src/template/src/component/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("exampleConnector");\n',
    ...Object.fromEntries(Object.entries(input.committedGenerated).map(([file, text]) => [`${TEMPLATE_GENERATED_DIR}/${file}`, text])),
    ...Object.fromEntries(Object.entries(input.extraTemplateFiles).map(([file, text]) => [`src/template/${file}`, text])),
  });
  if (input.includeNodeModules) {
    writeFiles(repoRoot, {
      "node_modules/effect/package.json": '{"name":"effect"}\n',
      "node_modules/.bin/convex": "#!/bin/sh\n",
      "node_modules/jive-abstract-connector/package.json": '{"name":"jive-abstract-connector","version":"0.0.1-stale"}\n',
    });
  }
  return repoRoot;
}

describe("diffGeneratedFiles", () => {
  test("reports empty diff when committed and generated files match byte-for-byte", () => {
    const files = {
      "api.ts": bytes("export const api = {};\n"),
      "component.ts": bytes("export type ComponentApi = { ok: true };\n"),
    };
    expect(diffGeneratedFiles({ committed: files, generated: { ...files } })).toEqual({
      changed: [],
      missing: [],
      extra: [],
      modified: [],
    });
  });

  test("detects modified, missing, and extra files in deterministic sorted order", () => {
    const diff = diffGeneratedFiles({
      committed: {
        "api.ts": bytes("export const api = {};\n"),
        "component.ts": bytes('input:\n  | { _tag: "FreeText" }\n  | { _tag: "Choice"; options: Array<string> };\n'),
        "stale.ts": bytes("// leftover\n"),
      },
      generated: {
        "api.ts": bytes("export const api = {};\n"),
        "component.ts": bytes('input: { _tag: "FreeText" } | { _tag: "Choice"; options: Array<string> };\n'),
        "server.ts": bytes("export const query = 1;\n"),
      },
    });
    expect(diff).toEqual({
      changed: ["component.ts", "server.ts", "stale.ts"],
      missing: ["server.ts"],
      extra: ["stale.ts"],
      modified: ["component.ts"],
    });
  });
});

describe("formatTemplateCodegenFailure", () => {
  test("names every differing file, categorizes changes, and gives the refresh command", () => {
    const message = formatTemplateCodegenFailure({
      changed: ["component.ts", "server.ts", "stale.ts"],
      missing: ["server.ts"],
      extra: ["stale.ts"],
      modified: ["component.ts"],
    });
    expect(message).toContain(TEMPLATE_GENERATED_DIR);
    expect(message).toContain("component.ts, server.ts, stale.ts");
    expect(message).toContain("modified: component.ts");
    expect(message).toContain("missing: server.ts");
    expect(message).toContain("extra: stale.ts");
    expect(message).toContain("bun tools/check-template-codegen.ts --write");
  });
});

describe("cleanConvexEnvironment", () => {
  test("strips outer CONVEX_* variables while preserving non-Convex vars and setting anonymous mode", () => {
    const cleaned = cleanConvexEnvironment({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      CONVEX_DEPLOYMENT: "prod:real-deployment",
      CONVEX_DEPLOY_KEY: "secret-key",
      CONVEX_URL: "https://example.convex.cloud",
    });
    expect(cleaned).toEqual({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      CONVEX_AGENT_MODE: "anonymous",
    });
  });
});

describe("stageTemplateWorkspace", () => {
  test("links jive-abstract-connector to local source with unpublished version and excludes untracked template artifacts", async () => {
    const repoRoot = makeFakeRepo({
      name: "stage-workspace",
      version: "99.0.0-unpublished",
      committedGenerated: { "component.ts": "export type ComponentApi = { old: true };\n" },
      includeNodeModules: true,
      extraTemplateFiles: {
        "node_modules/stale/index.js": "stale",
        "dist/stale.js": "stale",
        ".convex/local.db": "stale",
        ".env.local": "CONVEX_DEPLOYMENT=stale\n",
      },
    });
    const workDir = join(scratch, "staged-output");

    await Effect.runPromise(pipe(stageTemplateWorkspace({ repoRoot, workDir }), Effect.provide(BunFileSystem.layer)));

    // Untracked local template artifacts and committed _generated are excluded from the staged copy.
    expect(existsSync(join(workDir, "src/component/_generated"))).toBe(false);
    expect(existsSync(join(workDir, "dist"))).toBe(false);
    expect(existsSync(join(workDir, ".convex"))).toBe(false);
    expect(existsSync(join(workDir, ".env.local"))).toBe(false);
    expect(existsSync(join(workDir, "node_modules/stale"))).toBe(false);

    // Existing node_modules entries (except jive-abstract-connector) are symlinked from the repo.
    expect(lstatSync(join(workDir, "node_modules/effect")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(workDir, "node_modules/.bin")).isSymbolicLink()).toBe(true);

    // jive-abstract-connector points at this checkout's src/index.ts and unpublished version, not stale node_modules or npm.
    const linkedManifest = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          name: Schema.String,
          version: Schema.String,
          main: Schema.String,
          exports: Schema.Record(Schema.String, Schema.String),
        }),
      ),
    )(readFileSync(join(workDir, "node_modules/jive-abstract-connector/package.json"), "utf8"));
    expect(linkedManifest.name).toBe(ABSTRACT_PACKAGE_NAME);
    expect(linkedManifest.version).toBe("99.0.0-unpublished");
    expect(linkedManifest.main).toBe("./src/index.ts");
    expect(Record.get(linkedManifest.exports, ".")).toEqual(Option.some("./src/index.ts"));
    expect(Record.get(linkedManifest.exports, "./tsconfig.package.json")).toEqual(Option.some("./tsconfig.package.json"));
    expect(lstatSync(join(workDir, "node_modules/jive-abstract-connector/src")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(workDir, "node_modules/jive-abstract-connector/src/index.ts"), "utf8")).toContain("connectorMarker");
  });

  test("fails cleanly when repo node_modules is missing", async () => {
    const repoRoot = makeFakeRepo({
      name: "stage-no-node-modules",
      version: "0.34.1",
      committedGenerated: {},
      includeNodeModules: false,
      extraTemplateFiles: {},
    });
    const workDir = join(scratch, "staged-missing-nm");
    const result = await Effect.runPromise(pipe(stageTemplateWorkspace({ repoRoot, workDir }), Effect.provide(BunFileSystem.layer), Effect.result));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toContain("node_modules is missing");
    }
  });
});

describe("verifyTemplateCodegen", () => {
  test("passes when regenerated files match committed files byte-for-byte and cleans up temp workspace", async () => {
    const generated = {
      "api.ts": "export const api = {};\n",
      "component.ts": "export type ComponentApi = { current: true };\n",
    };
    const repoRoot = makeFakeRepo({
      name: "verify-pass",
      version: "0.34.1",
      committedGenerated: generated,
      includeNodeModules: true,
      extraTemplateFiles: {},
    });
    let maybeSeenWorkDir: Option.Option<string> = Option.none();

    const outcome = await Effect.runPromise(
      pipe(
        verifyTemplateCodegen({
          repoRoot,
          write: false,
          runCodegen: (workDir) =>
            Effect.sync(() => {
              maybeSeenWorkDir = Option.some(workDir);
              writeFiles(join(workDir, "src/component/_generated"), generated);
            }),
        }),
        Effect.provide(BunFileSystem.layer),
      ),
    );

    expect(outcome).toEqual({
      diff: { changed: [], missing: [], extra: [], modified: [] },
      wrote: false,
    });
    expect(Option.isSome(maybeSeenWorkDir)).toBe(true);
    if (Option.isSome(maybeSeenWorkDir)) {
      expect(existsSync(maybeSeenWorkDir.value)).toBe(false);
    }
  });

  test("fails loudly naming every modified, missing, and extra file without modifying committed files", async () => {
    const repoRoot = makeFakeRepo({
      name: "verify-stale",
      version: "0.34.1",
      committedGenerated: {
        "api.ts": "export const api = {};\n",
        "component.ts": "export type ComponentApi = { stale: true };\n",
        "obsolete.ts": "// should not exist\n",
      },
      includeNodeModules: true,
      extraTemplateFiles: {},
    });

    const outcome = await Effect.runPromise(
      pipe(
        verifyTemplateCodegen({
          repoRoot,
          write: false,
          runCodegen: (workDir) =>
            Effect.sync(() => {
              writeFiles(join(workDir, "src/component/_generated"), {
                "api.ts": "export const api = {};\n",
                "component.ts": "export type ComponentApi = { fresh: true };\n",
                "server.ts": "export const query = 1;\n",
              });
            }),
        }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );

    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      expect(outcome.failure).toContain("component.ts");
      expect(outcome.failure).toContain("server.ts");
      expect(outcome.failure).toContain("obsolete.ts");
      expect(outcome.failure).not.toContain("api.ts");
    }
    // Check mode never mutates committed files.
    expect(readFileSync(join(repoRoot, TEMPLATE_GENERATED_DIR, "component.ts"), "utf8")).toContain("stale: true");
    expect(existsSync(join(repoRoot, TEMPLATE_GENERATED_DIR, "obsolete.ts"))).toBe(true);
    expect(existsSync(join(repoRoot, TEMPLATE_GENERATED_DIR, "server.ts"))).toBe(false);
  });

  test("fails loudly when committed _generated directory is missing or when codegen produces zero files", async () => {
    const missingCommittedRepo = makeFakeRepo({
      name: "verify-missing-committed",
      version: "0.34.1",
      committedGenerated: {},
      includeNodeModules: true,
      extraTemplateFiles: {},
    });
    const missingResult = await Effect.runPromise(
      pipe(
        verifyTemplateCodegen({
          repoRoot: missingCommittedRepo,
          write: false,
          runCodegen: (workDir) =>
            Effect.sync(() => {
              writeFiles(join(workDir, "src/component/_generated"), { "component.ts": "export type ComponentApi = {};\n" });
            }),
        }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(Result.isFailure(missingResult)).toBe(true);
    if (Result.isFailure(missingResult)) {
      expect(missingResult.failure).toContain("missing: component.ts");
    }

    const emptyOutputResult = await Effect.runPromise(
      pipe(
        verifyTemplateCodegen({
          repoRoot: missingCommittedRepo,
          write: false,
          runCodegen: () => Effect.void,
        }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );
    expect(Result.isFailure(emptyOutputResult)).toBe(true);
    if (Result.isFailure(emptyOutputResult)) {
      expect(emptyOutputResult.failure).toContain("Codegen produced no files");
    }
  });

  test("cleans up temp workspace when codegen fails", async () => {
    const repoRoot = makeFakeRepo({
      name: "verify-codegen-error",
      version: "0.34.1",
      committedGenerated: { "component.ts": "export type ComponentApi = {};\n" },
      includeNodeModules: true,
      extraTemplateFiles: {},
    });
    let maybeSeenWorkDir: Option.Option<string> = Option.none();

    const outcome = await Effect.runPromise(
      pipe(
        verifyTemplateCodegen({
          repoRoot,
          write: false,
          runCodegen: (workDir) => {
            maybeSeenWorkDir = Option.some(workDir);
            return Effect.fail("simulated convex failure");
          },
        }),
        Effect.provide(BunFileSystem.layer),
        Effect.result,
      ),
    );

    expect(outcome).toEqual(Result.fail("simulated convex failure"));
    expect(Option.isSome(maybeSeenWorkDir)).toBe(true);
    if (Option.isSome(maybeSeenWorkDir)) {
      expect(existsSync(maybeSeenWorkDir.value)).toBe(false);
    }
  });

  test("write mode refreshes committed files so a subsequent check passes", async () => {
    const repoRoot = makeFakeRepo({
      name: "verify-write",
      version: "0.34.1",
      committedGenerated: {
        "component.ts": "export type ComponentApi = { stale: true };\n",
        "obsolete.ts": "// remove me\n",
      },
      includeNodeModules: true,
      extraTemplateFiles: {},
    });
    const regenerated = {
      "component.ts": "export type ComponentApi = { fresh: true };\n",
      "server.ts": "export const query = 1;\n",
    };
    const runCodegen = (workDir: string) =>
      Effect.sync(() => {
        writeFiles(join(workDir, "src/component/_generated"), regenerated);
      });

    const written = await Effect.runPromise(pipe(verifyTemplateCodegen({ repoRoot, write: true, runCodegen }), Effect.provide(BunFileSystem.layer)));
    expect(written).toEqual({
      diff: {
        changed: ["component.ts", "obsolete.ts", "server.ts"],
        missing: ["server.ts"],
        extra: ["obsolete.ts"],
        modified: ["component.ts"],
      },
      wrote: true,
    });
    expect(readFileSync(join(repoRoot, TEMPLATE_GENERATED_DIR, "component.ts"), "utf8")).toBe(regenerated["component.ts"]);
    expect(readFileSync(join(repoRoot, TEMPLATE_GENERATED_DIR, "server.ts"), "utf8")).toBe(regenerated["server.ts"]);
    expect(existsSync(join(repoRoot, TEMPLATE_GENERATED_DIR, "obsolete.ts"))).toBe(false);

    const verified = await Effect.runPromise(pipe(verifyTemplateCodegen({ repoRoot, write: false, runCodegen }), Effect.provide(BunFileSystem.layer)));
    expect(verified).toEqual({
      diff: { changed: [], missing: [], extra: [], modified: [] },
      wrote: false,
    });
  });
});

describe("package.json audit hook", () => {
  test("wires template codegen verification into jive:cicd:audit", () => {
    expect(rootPackageJson.scripts["jive:cicd:audit"]).toContain("bun tools/check-template-codegen.ts");
  });
});
