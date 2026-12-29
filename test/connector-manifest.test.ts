import { afterAll, describe, expect, test } from "bun:test";
import { defineComponent } from "convex/server";
import { v } from "convex/values";
import { Effect, Option, Record, Result, Schema, pipe } from "effect";
import { CI_TELEMETRY_DISABLED_ENV, currentEnvironment } from "jive-abstract-library";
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

/** Identities as connectors write them: GitHub's with its connect hosts, DigitalOcean's with a choice. */
const githubIdentity = {
  system: "github",
  name: "GitHub",
  connectHosts: ["extension", "app"],
  reach: "repositoryOwner",
  passkeySites: [],
  signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } },
};
const digitalOceanIdentity = {
  system: "digitalocean",
  name: "DigitalOcean",
  reach: "account",
  passkeySites: [],
  signIn: {
    _tag: "Offered",
    declaration: { inputs: [{ name: "region", input: { _tag: "Choice", options: ["nyc2", "ams3"] } }], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] },
  },
};
const NO_IDENTITY =
  "The main entry exports no ConnectorIdentity: export the connector's identity (its system, name, signIn, reach and passkeySites) from src/client/index.ts";
const component = defineComponent("github", {
  env: { CONNECTION_KEY: v.optional(v.string()), REQUIRE_ACCOUNT_ACTIVATION: v.optional(v.literal("true")), GITHUB_API_URL: v.optional(v.string()) },
});

describe("the jive.connector block, from a built connector's modules", () => {
  test("names the one identity among the entry's exports, and the component's name and variables in order", () => {
    const entry = {
      githubIdentity,
      credentialFor: () => {},
      EVERY_RESOURCE_TYPE: ["repository"],
      githubOAuth: { authorizationEndpoint: "https://github.com/login/oauth/authorize", scopes: [] },
    };
    expect(connectorManifestOf({ entry, component })).toEqual(
      Result.succeed({
        identity: "githubIdentity",
        component: "github",
        environment: ["CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "GITHUB_API_URL"],
      }),
    );
  });

  test("takes an identity whose name isn't its system's, and a component that declares no variables", () => {
    expect(connectorManifestOf({ entry: { digitalOceanIdentity }, component: defineComponent("computeDigitalocean") })).toEqual(
      Result.succeed({ identity: "digitalOceanIdentity", component: "computeDigitalocean", environment: [] }),
    );
  });

  test("takes an org-local identity with signIn None and no environment variables", () => {
    const workpoolConvexIdentity = {
      system: "workpool-convex",
      name: "Workpool (Convex)",
      signIn: { _tag: "None" as const },
      reach: "account" as const,
      passkeySites: [],
    };
    expect(connectorManifestOf({ entry: { workpoolConvexIdentity }, component: defineComponent("workpoolConvex") })).toEqual(
      Result.succeed({ identity: "workpoolConvexIdentity", component: "workpoolConvex", environment: [] }),
    );
  });

  test.each([
    { name: "no export", entry: {}, reason: NO_IDENTITY },
    { name: "a value with no signIn", entry: { almostIdentity: { system: "github", name: "GitHub" } }, reason: NO_IDENTITY },
    {
      name: "an identity as versions before 0.13.0 wrote it",
      entry: { almostIdentity: { system: "github", name: "GitHub", connect: { inputs: [], steps: [{ kind: "done" }] } } },
      reason: NO_IDENTITY,
    },
    {
      name: "an identity as version 0.13.0 wrote it",
      entry: { almostIdentity: { system: "github", name: "GitHub", signIn: { _tag: "NotOffered" } } },
      reason: NO_IDENTITY,
    },
    {
      name: "sign-in steps out of order",
      entry: {
        almostIdentity: { ...githubIdentity, signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "done" }, { kind: "device-code" }] } } },
      },
      reason: NO_IDENTITY,
    },
    {
      name: "two identities",
      entry: { githubIdentity, legacyIdentity: digitalOceanIdentity },
      reason: "The main entry exports more than one ConnectorIdentity (githubIdentity, legacyIdentity): export only the connector's own",
    },
  ])("refuses an entry with $name", ({ entry, reason }) => {
    expect(connectorManifestOf({ entry, component })).toEqual(Result.fail(reason));
  });

  test("refuses a component config whose default export isn't a component definition", () => {
    for (const notComponent of [
      JSON.parse("null"),
      {},
      { export: () => ({ nameless: true }) },
      {
        export: () => {
          throw new Error("no");
        },
      },
    ]) {
      expect(connectorManifestOf({ entry: { githubIdentity }, component: notComponent })).toEqual(
        Result.fail(
          `The default export of src/component/convex.config.ts isn't a component definition this Convex can analyze: export default defineComponent("<name>", { env })`,
        ),
      );
    }
  });

  test("refuses a component name an organization can't import", () => {
    const read = connectorManifestOf({ entry: { githubIdentity }, component: { export: () => ({ name: "not-one" }) } });
    expect(Result.isFailure(read) && read.failure).toContain("must be names an organization can import and mount");
  });

  test("takes a multi-option identity with signIn Options and validates option IDs, uniqueness, and labels", () => {
    const personalOption = {
      id: "personal-account",
      label: "Personal account",
      description: "Sign in with OAuth device authorization",
      declaration: { inputs: [], steps: [{ kind: "device-code" as const }, { kind: "done" as const }] },
    };
    const appOption = {
      id: "jive-app",
      label: "Jive GitHub App",
      description: "Install the jive.sh GitHub App",
      declaration: {
        inputs: [{ name: "organization", input: { _tag: "FreeText" as const } }],
        steps: [{ kind: "device-code" as const }, { kind: "done" as const }],
      },
    };
    const dualOptionGithub = {
      ...githubIdentity,
      signIn: {
        _tag: "Options" as const,
        options: [personalOption, appOption],
      },
    };
    expect(connectorManifestOf({ entry: { dualOptionGithub }, component })).toEqual(
      Result.succeed({
        identity: "dualOptionGithub",
        component: "github",
        environment: ["CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "GITHUB_API_URL"],
      }),
    );
    for (const badOptions of [
      [],
      [personalOption, personalOption],
      [{ ...personalOption, id: "PersonalAccount" }],
      [{ ...personalOption, id: "bad_slug" }],
      [{ ...personalOption, id: "-leading-hyphen" }],
      [{ ...personalOption, label: "   " }],
      [{ ...personalOption, description: "" }],
    ]) {
      const invalid = { ...githubIdentity, signIn: { _tag: "Options" as const, options: badOptions } };
      expect(Schema.is(ConnectorIdentitySchema)(invalid)).toBe(false);
    }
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

  const read = (input: { readonly entry: string; readonly componentConfig: string }) =>
    Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          return yield* (yield* resourceModules.ConnectorManifest).read(input);
        }),
        Effect.provide(ConnectorManifestImpl.Layer),
        Effect.result,
      ),
    );

  test("loads the built main entry and component config as an installing app imports them", async () => {
    mkdirSync(join(root, "dist/client"), { recursive: true });
    mkdirSync(join(root, "dist/component"), { recursive: true });
    writeFileSync(
      join(root, "dist/identity.js"),
      `export const sampleIdentity = { system: "sample", name: "Sample", signIn: { _tag: "NotOffered" }, reach: "account", passkeySites: [] };\n`,
    );
    // Extensionless, as tsc emits a connector's relative imports.
    writeFileSync(join(root, "dist/client/index.js"), `export { sampleIdentity } from "../identity";\nexport const sampleScopes = ["read"];\n`);
    writeFileSync(
      join(root, "dist/component/convex.config.js"),
      [
        `import { defineComponent } from "convex/server";`,
        `import { v } from "convex/values";`,
        `export default defineComponent("sample", { env: { CONNECTION_KEY: v.optional(v.string()), SAMPLE_API_URL: v.optional(v.string()) } });`,
        "",
      ].join("\n"),
    );
    expect(await read({ entry: join(root, "dist/client/index.js"), componentConfig: join(root, "dist/component/convex.config.js") })).toEqual(
      Result.succeed({ identity: "sampleIdentity", component: "sample", environment: ["CONNECTION_KEY", "SAMPLE_API_URL"] }),
    );
  });

  test("refuses a main entry the build didn't emit", async () => {
    const missing = join(root, "dist/missing/index.js");
    const refused = await read({ entry: missing, componentConfig: join(root, "dist/component/convex.config.js") });
    expect(Result.isFailure(refused) && refused.failure).toStartWith(`${missing} couldn't be loaded`);
  });
});

/** A scaffolded file's text; throws for one that isn't there. */
const fileIn = (files: Readonly<Record<string, string>>, path: string): string => Option.getOrThrow(Record.get(files, path));

describe("the published manifest", () => {
  const Source = Schema.StructWithRest(Schema.Struct({ jive: Schema.Record(Schema.String, Schema.Unknown) }), [Schema.Record(Schema.String, Schema.Unknown)]);
  const files = commonScaffoldFiles(connectorAbstract, { packageName: "jive-connector-sample", componentName: "sample" });
  const source = Schema.decodeUnknownSync(Schema.fromJsonString(Source))(fileIn(files, "package.json"));
  const packageJson = Schema.decodeUnknownSync(PackageJsonSchema)(source);

  test("carries jive.connector, the main entry and sideEffects false", () => {
    const connector = { identity: "sampleIdentity", component: "sample", environment: ["CONNECTION_KEY"] };
    const manifest = publishedManifestOf({ packageJson, version: "0.1.0-local", rootFiles: [], hasConnect: false, connector });
    expect(manifest).toMatchObject({ main: "./dist/client/index.js", sideEffects: false, jive: { connector } });
    expect(manifest["exports"]).toMatchObject({ ".": { default: "./dist/client/index.js" } });
  });

  test.each([
    { fields: { private: true }, says: { private: true } },
    { fields: { private: false }, says: {} },
    { fields: {}, says: {} },
  ])("says $says of a connector whose package.json has $fields", ({ fields, says }) => {
    const connector = { identity: "sampleIdentity", component: "sample", environment: [] };
    const manifest = publishedManifestOf({
      packageJson: Schema.decodeUnknownSync(PackageJsonSchema)({ ...source, ...fields }),
      version: "0.1.0-local",
      rootFiles: [],
      hasConnect: false,
      connector,
    });
    expect(Record.filter(manifest, (_, field) => field === "private")).toEqual(says);
  });

  test("a source package.json may not set jive.connector, which the build writes", () => {
    expect(() =>
      Schema.decodeUnknownSync(PackageJsonSchema)({ ...source, jive: { ...source.jive, connector: { identity: "x", component: "x", environment: [] } } }),
    ).toThrow();
  });
});

describe("the build", () => {
  test("refuses a connector with no main entry, before it emits anything", () => {
    const scratch = resolve(import.meta.dir, "../.scratch");
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, "no-main-entry-"));
    try {
      const scaffolded = commonScaffoldFiles(connectorAbstract, { packageName: "jive-connector-sample", componentName: "sample" });
      writeFileSync(join(root, "package.json"), fileIn(scaffolded, "package.json"));
      mkdirSync(join(root, "src/component/_generated"), { recursive: true });
      writeFileSync(join(root, "src/component/convex.config.ts"), fileIn(scaffolded, "src/component/convex.config.ts"));
      writeFileSync(join(root, "src/component/_generated/component.ts"), "export type ComponentApi = {};\n");
      const built = Bun.spawnSync(["bun", resolve(import.meta.dir, "../src/entrypoints/jive-connector.ts"), "cicd", "build"], {
        cwd: root,
        env: { ...currentEnvironment(), [CI_TELEMETRY_DISABLED_ENV]: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(built.exitCode).not.toBe(0);
      expect(`${built.stdout.toString()}${built.stderr.toString()}`).toContain(
        "src/client/index.ts is missing: a connector's main entry exports its identity, which its published manifest names",
      );
      expect(existsSync(join(root, "dist"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("jive-connector create", () => {
  test("scaffolds a main entry exporting the connector's identity under its component's name", () => {
    const scaffolded = connectorAbstract.scaffold({ packageName: "jive-connector-acme", componentName: "acme" });
    expect(fileIn(scaffolded, "src/client/index.ts")).toContain("export const acmeIdentity: ConnectorIdentity = {");
    expect(fileIn(scaffolded, "src/client/index.ts")).not.toContain("exampleConnector");
  });
});
