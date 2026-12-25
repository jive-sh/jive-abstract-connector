import { afterAll, describe, expect, test } from "bun:test";
import { defineComponent } from "convex/server";
import { v } from "convex/values";
import { Effect, pipe, Result, Schema } from "effect";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connectorAbstract } from "../src/internal/cli/abstract";
import { exampleConnectorIdentity } from "../src/template/src/client/index";
import { publishedManifestOf } from "../tools/resource-cli/modules/component-package/published-manifest";
import { ConnectorManifestImpl } from "../tools/resource-cli/modules/connector-manifest/impl";
import { resourceModules } from "../tools/resource-cli/modules/index";
import { ConnectorIdentitySchema, connectorManifestOf } from "../tools/resource-cli/public/connector-manifest";
import { PackageJsonSchema } from "../tools/resource-cli/public/manifest";
import { commonScaffoldFiles } from "../tools/resource-cli/public/scaffold";

/** Identities as published connectors write them: GitHub's with its connect hosts, DigitalOcean's with a choice. */
const githubIdentity = {
  system: "github", name: "GitHub", connectHosts: ["extension", "app"],
  connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
};
const digitalOceanIdentity = {
  system: "digitalocean", name: "DigitalOcean",
  connect: { inputs: [{ name: "region", input: { _tag: "Choice", options: ["nyc2", "ams3"] } }], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] },
};
const component = defineComponent("github", {
  env: { CONNECTION_KEY: v.optional(v.string()), REQUIRE_ACCOUNT_ACTIVATION: v.optional(v.literal("true")), GITHUB_API_URL: v.optional(v.string()) },
});

describe("the jive.connector block, from a built connector's modules", () => {
  test("names the one identity among the entry's exports, and the component's name and variables in order", () => {
    const entry = { githubIdentity, credentialFor: () => null, EVERY_RESOURCE_TYPE: ["repository"], githubOAuth: { authorizationEndpoint: "https://github.com/login/oauth/authorize", scopes: [] } };
    expect(connectorManifestOf({ entry, component })).toEqual(Result.succeed({
      identity: "githubIdentity", component: "github", environment: ["CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "GITHUB_API_URL"],
    }));
  });

  test("takes an identity whose name isn't its system's, and a component that declares no variables", () => {
    expect(connectorManifestOf({ entry: { digitalOceanIdentity }, component: defineComponent("computeDigitalocean") }))
      .toEqual(Result.succeed({ identity: "digitalOceanIdentity", component: "computeDigitalocean", environment: [] }));
  });

  test("includes validated extensionFlows in jive.connector when declared on connect", () => {
    const npmFlow = {
      id: "npm-register-org-passkey",
      title: "Register organization passkey on npm",
      allowedOrigins: ["https://www.npmjs.com"],
      requiresSecurityKey: true,
      mobilePasskeyProviderSupported: true,
      steps: [
        { kind: "open" as const, url: "https://www.npmjs.com/settings/{{account}}/tfa" },
        { kind: "click" as const, label: { match: "contains" as const, text: "Add security key" }, role: "button" as const },
        { kind: "securityKey" as const, ceremony: { kind: "create" as const, rpId: "www.npmjs.com" } },
        { kind: "done" as const, signal: "passkey-registered" },
      ],
    };
    const npmIdentity = {
      system: "npm",
      name: "npm",
      connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }], extensionFlows: [npmFlow] },
    };
    expect(connectorManifestOf({ entry: { npmIdentity }, component: defineComponent("npm") })).toEqual(Result.succeed({
      identity: "npmIdentity",
      component: "npm",
      environment: [],
      extensionFlows: [npmFlow],
    }));
  });

  test("fails closed when an identity declares an invalid extension flow", () => {
    const npmIdentityWithForbiddenClick = {
      system: "npm",
      name: "npm",
      connect: {
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        extensionFlows: [{
          id: "bad-flow",
          title: "Bad flow",
          allowedOrigins: ["https://www.npmjs.com"],
          steps: [
            { kind: "click", label: { match: "contains", text: "Remove security key" } },
            { kind: "done" },
          ],
        }],
      },
    };
    const read = connectorManifestOf({ entry: { npmIdentityWithForbiddenClick }, component: defineComponent("npm") });
    expect(Result.isFailure(read) && read.failure).toContain("forbidden destructive action");
  });

  test.each([
    { name: "no export", entry: {}, reason: "The main entry exports no ConnectorIdentity: export the connector's identity (its system, name and connect) from src/client/index.ts" },
    { name: "a value with no connect", entry: { almostIdentity: { system: "github", name: "GitHub" } }, reason: "The main entry exports no ConnectorIdentity: export the connector's identity (its system, name and connect) from src/client/index.ts" },
    { name: "sign-in steps out of order", entry: { almostIdentity: { ...githubIdentity, connect: { inputs: [], steps: [{ kind: "done" }, { kind: "device-code" }] } } }, reason: "The main entry exports no ConnectorIdentity: export the connector's identity (its system, name and connect) from src/client/index.ts" },
    { name: "two identities", entry: { githubIdentity, legacyIdentity: digitalOceanIdentity }, reason: "The main entry exports more than one ConnectorIdentity (githubIdentity, legacyIdentity): export only the connector's own" },
  ])("refuses an entry with $name", ({ entry, reason }) => {
    expect(connectorManifestOf({ entry, component })).toEqual(Result.fail(reason));
  });

  test("refuses a component config whose default export isn't a component definition", () => {
    for (const notComponent of [undefined, {}, { export: () => ({ nameless: true }) }, { export: () => { throw new Error("no"); } }]) {
      expect(connectorManifestOf({ entry: { githubIdentity }, component: notComponent }))
        .toEqual(Result.fail(`The default export of src/component/convex.config.ts isn't a component definition this Convex can analyze: export default defineComponent("<name>", { env })`));
    }
  });

  test("refuses a component name an organization can't import", () => {
    const read = connectorManifestOf({ entry: { githubIdentity }, component: { export: () => ({ name: "not-one" }) } });
    expect(Result.isFailure(read) && read.failure).toContain("must be names an organization can import and mount");
  });

  test("the template's identity is one", () => {
    expect(Schema.is(ConnectorIdentitySchema)(exampleConnectorIdentity)).toBe(true);
  });
});

describe("reading the built files", () => {
  const scratch = resolve(import.meta.dir, "../.scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "connector-manifest-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const read = (input: { readonly entry: string; readonly componentConfig: string }) => Effect.runPromise(pipe(
    Effect.gen(function* () {
      return yield* (yield* resourceModules.ConnectorManifest).read(input);
    }),
    Effect.provide(ConnectorManifestImpl.Layer),
    Effect.result,
  ));

  test("loads the built main entry and component config as an installing app imports them", async () => {
    mkdirSync(join(root, "dist/client"), { recursive: true });
    mkdirSync(join(root, "dist/component"), { recursive: true });
    writeFileSync(join(root, "dist/identity.js"), `export const sampleIdentity = { system: "sample", name: "Sample", connect: null };\n`);
    // Extensionless, as tsc emits a connector's relative imports.
    writeFileSync(join(root, "dist/client/index.js"), `export { sampleIdentity } from "../identity";\nexport const sampleScopes = ["read"];\n`);
    writeFileSync(join(root, "dist/component/convex.config.js"), [
      `import { defineComponent } from "convex/server";`,
      `import { v } from "convex/values";`,
      `export default defineComponent("sample", { env: { CONNECTION_KEY: v.optional(v.string()), SAMPLE_API_URL: v.optional(v.string()) } });`,
      "",
    ].join("\n"));
    expect(await read({ entry: join(root, "dist/client/index.js"), componentConfig: join(root, "dist/component/convex.config.js") }))
      .toEqual(Result.succeed({ identity: "sampleIdentity", component: "sample", environment: ["CONNECTION_KEY", "SAMPLE_API_URL"] }));
  });

  test("refuses a main entry the build didn't emit", async () => {
    const missing = join(root, "dist/missing/index.js");
    const refused = await read({ entry: missing, componentConfig: join(root, "dist/component/convex.config.js") });
    expect(Result.isFailure(refused) && refused.failure).toStartWith(`${missing} couldn't be loaded`);
  });
});

describe("the published manifest", () => {
  const files = commonScaffoldFiles(connectorAbstract, { packageName: "jive-connector-sample", componentName: "sample" });
  const packageJson = Schema.decodeUnknownSync(PackageJsonSchema)(JSON.parse(files["package.json"]!));

  test("carries jive.connector, the main entry and sideEffects false", () => {
    const connector = { identity: "sampleIdentity", component: "sample", environment: ["CONNECTION_KEY"] };
    const manifest = publishedManifestOf({ packageJson, version: "0.1.0-local", rootFiles: [], hasConnect: false, connector });
    expect(manifest).toMatchObject({ main: "./dist/client/index.js", sideEffects: false, jive: { connector } });
    expect(manifest["exports"]).toMatchObject({ ".": { default: "./dist/client/index.js" } });
  });

  test("a source package.json may not set jive.connector, which the build writes", () => {
    const source = JSON.parse(files["package.json"]!);
    expect(() => Schema.decodeUnknownSync(PackageJsonSchema)({ ...source, jive: { ...source.jive, connector: { identity: "x", component: "x", environment: [] } } })).toThrow();
  });
});

describe("the build", () => {
  test("refuses a connector with no main entry, before it emits anything", () => {
    const scratch = resolve(import.meta.dir, "../.scratch");
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, "no-main-entry-"));
    try {
      const scaffolded = commonScaffoldFiles(connectorAbstract, { packageName: "jive-connector-sample", componentName: "sample" });
      writeFileSync(join(root, "package.json"), scaffolded["package.json"]!);
      mkdirSync(join(root, "src/component/_generated"), { recursive: true });
      writeFileSync(join(root, "src/component/convex.config.ts"), scaffolded["src/component/convex.config.ts"]!);
      writeFileSync(join(root, "src/component/_generated/component.ts"), "export type ComponentApi = {};\n");
      const built = Bun.spawnSync(["bun", resolve(import.meta.dir, "../src/entrypoints/jive-connector.ts"), "cicd", "build"], { cwd: root, stdout: "pipe", stderr: "pipe" });
      expect(built.exitCode).not.toBe(0);
      expect(`${built.stdout.toString()}${built.stderr.toString()}`).toContain("src/client/index.ts is missing: a connector's main entry exports its identity, which its published manifest names");
      expect(existsSync(join(root, "dist"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("jive-connector create", () => {
  test("scaffolds a main entry exporting the connector's identity under its component's name", () => {
    const scaffolded = connectorAbstract.scaffold({ packageName: "jive-connector-acme", componentName: "acme" });
    expect(scaffolded["src/client/index.ts"]).toContain("export const acmeIdentity = {");
    expect(scaffolded["src/client/index.ts"]).not.toContain("exampleConnector");
  });
});
