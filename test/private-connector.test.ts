import { afterAll, expect, test } from "bun:test";
import { Option, Record, Schema } from "effect";
import { CI_STEP_TIMINGS_ENV, CI_TELEMETRY_ACTIVE_ENV, CI_TELEMETRY_DISABLED_ENV, currentEnvironment } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectorAbstract } from "../src/internal/cli/abstract";
import { commonScaffoldFiles } from "../tools/resource-cli/public/scaffold";

/** The hooks of a connector marked private, run as its pipeline runs them, with no npm token and a registry on this machine. */

const TIMEOUT_MS = 60_000;
const CLI = resolve(import.meta.dir, "../src/entrypoints/jive-connector.ts");
const scratch = mkdtempSync(join(tmpdir(), "private-connector-"));
let asked = 0;
const registry = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => {
    asked += 1;
    return new Response("{}", { status: 404 });
  },
});
afterAll(() => {
  registry.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

const CONTEXT = {
  provider: "Github",
  repository: { owner: "acme", name: "jive-connector-acme" },
  sourceBranch: "main",
  sourceCommitSha: "0123456789abcdef0123456789abcdef01234567",
  event: { type: "COMMIT" },
};

const ManifestFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/** A connector as `jive-connector create` writes it, but for `fields`, and built, as far as a deploy reads the build. */
function newConnector(input: { readonly name: string; readonly fields: object }): string {
  const connector = join(scratch, input.name);
  mkdirSync(join(connector, "dist/package"), { recursive: true });
  const files = commonScaffoldFiles(connectorAbstract, { packageName: "jive-connector-acme", componentName: "acme" });
  const source = Schema.decodeUnknownSync(ManifestFile)(Option.getOrThrow(Record.get(files, "package.json")));
  const manifest = { ...source, publishConfig: { registry: registry.url.href }, ...input.fields };
  for (const path of ["package.json", "dist/package/package.json"]) writeFileSync(join(connector, path), JSON.stringify(manifest));
  return connector;
}

const ISOLATED_CI_ENV_VARS = new Set([
  "NPM_TOKEN",
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
]);

async function runHook(input: { readonly connector: string; readonly hook: string }) {
  // Async spawn: the registry is served from this process, so a synchronous spawn would block it.
  const child = Bun.spawn(["bun", CLI, "cicd", input.hook], {
    cwd: input.connector,
    env: {
      ...Record.filter(currentEnvironment(), (_, name) => !ISOLATED_CI_ENV_VARS.has(name)),
      [CI_TELEMETRY_DISABLED_ENV]: "1",
      // npm keeps a compile cache in the temporary folder.
      TMPDIR: scratch,
      JIVE_DEPLOY_ENVIRONMENT: "latest",
      JIVE_PIPELINE_CONTEXT: JSON.stringify(CONTEXT),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

test(
  "a private connector that lists no npm token is never published: its plan says why, and deploy refuses, without asking npm",
  async () => {
    const jive = {
      cicd: {
        deploy: { verb: "Publish Tag", branches: { main: ["latest"] }, previews: false, sequentially: true },
        runsOnPullRequests: true,
        runsOn: "ubuntu-latest",
        requiredSecrets: [],
      },
    };
    const connector = newConnector({ name: "private", fields: { private: true, jive } });
    const config = await runHook({ connector, hook: "get-config" });
    expect({ ...config, stdout: Schema.decodeUnknownSync(ManifestFile)(config.stdout) }).toEqual({ exitCode: 0, stdout: jive, stderr: "" });
    expect(await runHook({ connector, hook: "deploy-plan" })).toEqual({
      exitCode: 0,
      stdout: '{"deploy":false}\n',
      stderr: "jive-connector-acme is marked private in its package.json, so it is never published\n",
    });
    expect(await runHook({ connector, hook: "deploy" })).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "✗ jive-connector-acme is marked private in its package.json, so it is never published\n",
    });
    expect(asked).toBe(0);
  },
  TIMEOUT_MS,
);

test(
  "a connector that isn't private is planned as before",
  async () => {
    const plan = await runHook({ connector: newConnector({ name: "public", fields: {} }), hook: "deploy-plan" });
    expect({ exitCode: plan.exitCode, stdout: plan.stdout }).toEqual({
      exitCode: 0,
      stdout: '{"deploy":true,"url":"https://www.npmjs.com/package/jive-connector-acme/v/0.1.0"}\n',
    });
    expect(asked).toBeGreaterThan(0);
  },
  TIMEOUT_MS,
);
