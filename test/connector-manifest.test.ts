import { afterAll, describe, expect, test } from "bun:test";
import { defineComponent } from "convex/server";
import { v } from "convex/values";
import { Effect, Formatter, Option, Record, Result, Schema, pipe } from "effect";
import { CI_TELEMETRY_DISABLED_ENV, currentEnvironment } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { WebhookIngressDescriptor } from "../src/index";
import { connectorAbstract } from "../src/internal/cli/abstract";
import { exampleConnectorIdentity } from "../src/template/src/client/index";
import { layerLive } from "../tools/resource-cli/common/layer";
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

  test("validates optional canonicalType, signInHost, deviceCodeHasUserCode, and Offered label/description metadata", () => {
    const npmLikeIdentity = {
      system: "npm",
      name: "npm",
      reach: "account" as const,
      passkeySites: ["www.npmjs.com"],
      signIn: {
        _tag: "Offered" as const,
        label: "npm account",
        description: "Sign in to your npm account",
        canonicalType: "npm-account",
        declaration: {
          signInHost: "npmjs.com",
          deviceCodeHasUserCode: false,
          inputs: [],
          steps: [{ kind: "device-code" as const }, { kind: "done" as const }],
        },
      },
    };
    expect(Schema.is(ConnectorIdentitySchema)(npmLikeIdentity)).toBe(true);
    expect(connectorManifestOf({ entry: { npmLikeIdentity }, component })).toEqual(
      Result.succeed({
        identity: "npmLikeIdentity",
        component: "github",
        environment: ["CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "GITHUB_API_URL"],
      }),
    );

    const invalidCases = [
      { ...npmLikeIdentity, signIn: { ...npmLikeIdentity.signIn, canonicalType: "Bad_Type" } },
      { ...npmLikeIdentity, signIn: { ...npmLikeIdentity.signIn, label: "  " } },
      { ...npmLikeIdentity, signIn: { ...npmLikeIdentity.signIn, description: "" } },
      {
        ...npmLikeIdentity,
        signIn: { ...npmLikeIdentity.signIn, declaration: { ...npmLikeIdentity.signIn.declaration, signInHost: "https://npmjs.com" } },
      },
      {
        ...npmLikeIdentity,
        signIn: { ...npmLikeIdentity.signIn, declaration: { ...npmLikeIdentity.signIn.declaration, signInHost: "NPMJS.COM" } },
      },
    ];
    for (const invalid of invalidCases) {
      expect(Schema.is(ConnectorIdentitySchema)(invalid)).toBe(false);
    }
  });

  test("emits validated webhookIngress when declared on identity and fails loudly on invalid webhookIngress", () => {
    const githubWebhookIngress: WebhookIngressDescriptor = {
      connector: "github",
      edgeVerify: {
        kind: "ip-allowlist-feed",
        url: "https://api.github.com/meta",
        jsonPath: ["hooks"],
        refreshIntervalSeconds: 3600,
      },
      handshake: { kind: "header-equals-ok", header: "x-github-event", value: "ping" },
      routingKey: { from: "jsonPath", path: ["installation", "id"] },
      deliveryId: { from: "header", name: "x-github-delivery" },
      maxBodyBytes: 1_048_576,
    };

    const withWebhooks = { ...githubIdentity, webhookIngress: githubWebhookIngress };
    expect(Schema.is(ConnectorIdentitySchema)(withWebhooks)).toBe(true);
    expect(connectorManifestOf({ entry: { githubIdentity: withWebhooks }, component })).toEqual(
      Result.succeed({
        identity: "githubIdentity",
        component: "github",
        environment: ["CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "GITHUB_API_URL"],
        webhookIngress: githubWebhookIngress,
      }),
    );

    for (const badWebhookIngress of [
      {
        ...githubWebhookIngress,
        edgeVerify: { kind: "ip-allowlist-feed", url: "http://api.github.com/meta", jsonPath: ["hooks"], refreshIntervalSeconds: 3600 },
      },
      { ...githubWebhookIngress, edgeVerify: { kind: "ip-allowlist-static", cidrs: [] } },
      { ...githubWebhookIngress, connector: "Bad_Slug" },
      { ...githubWebhookIngress, maxBodyBytes: 20_000_000 },
    ]) {
      const invalid = { ...githubIdentity, webhookIngress: badWebhookIngress };
      expect(Schema.is(ConnectorIdentitySchema)(invalid)).toBe(false);
      const read = connectorManifestOf({ entry: { githubIdentity: invalid }, component });
      expect(Result.isFailure(read)).toBe(true);
      expect(Result.isFailure(read) && read.failure).toStartWith("Invalid webhookIngress on githubIdentity:");
    }
  });

  test("writes polledEvents only when the identity declares them, and names a malformed or repeated entry", () => {
    const polledEvents = [{ provider: "git-host", resourceType: "pullRequest", eventType: "comment.reacted" }];
    const withPolled = { ...githubIdentity, polledEvents };
    expect(Schema.is(ConnectorIdentitySchema)(withPolled)).toBe(true);
    expect(connectorManifestOf({ entry: { githubIdentity: withPolled }, component })).toEqual(
      Result.succeed({
        identity: "githubIdentity",
        component: "github",
        environment: ["CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "GITHUB_API_URL"],
        polledEvents,
      }),
    );
    // Without the field, the block has no polledEvents key at all, exactly as before.
    expect(Result.map(connectorManifestOf({ entry: { githubIdentity }, component }), (manifest) => Object.keys(manifest))).toEqual(
      Result.succeed(["identity", "component", "environment"]),
    );

    const twice = connectorManifestOf({ entry: { githubIdentity: { ...githubIdentity, polledEvents: [...polledEvents, ...polledEvents] } }, component });
    expect(Result.isFailure(twice) && twice.failure).toStartWith("Invalid polledEvents on githubIdentity:");
    expect(Result.isFailure(twice) && twice.failure).toContain("polledEvents lists git-host.pullRequest comment.reacted twice");
    const malformed = connectorManifestOf({ entry: { githubIdentity: { ...githubIdentity, polledEvents: [{ provider: "git-host" }] } }, component });
    expect(Result.isFailure(malformed) && malformed.failure).toStartWith("Invalid polledEvents on githubIdentity:");
  });
});

describe("reading the built files", () => {
  const scratch = resolve(import.meta.dir, "../.scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "connector-manifest-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const componentConfig = join(root, "dist/component/convex.config.js");
  /** Loaded only for an identity that lists polledEvents: the first test never writes it. */
  const connector = join(root, "dist/component/connector.js");

  const read = (input: { readonly entry: string; readonly componentConfig: string; readonly connector: string }) =>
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
    expect(await read({ entry: join(root, "dist/client/index.js"), componentConfig, connector })).toEqual(
      Result.succeed({ identity: "sampleIdentity", component: "sample", environment: ["CONNECTION_KEY", "SAMPLE_API_URL"] }),
    );
  });

  test("refuses a main entry the build didn't emit", async () => {
    const missing = join(root, "dist/missing/index.js");
    const refused = await read({ entry: missing, componentConfig, connector });
    expect(Result.isFailure(refused) && refused.failure).toStartWith(`${missing} couldn't be loaded`);
  });

  describe("an identity's polledEvents", () => {
    const reacted = { provider: "git-host", resourceType: "pullRequest", eventType: "comment.reacted" };
    const connectorPolling = (pollsEvents: boolean) =>
      `export const connector = { providers: [{ kind: "git-host", resourceTypes: { pullRequest: { events: { "comment.reacted": {} } } } }], pollsEvents: ${pollsEvents} };\n`;
    /** Builds one connector's files in a folder of its own, since a module once imported is never loaded again. */
    const readBuilt = (name: string, input: { readonly polledEvents: ReadonlyArray<typeof reacted>; readonly connectorModule: string }) => {
      const dir = join(root, "polled", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "index.js"),
        `export const sampleIdentity = { system: "sample", name: "Sample", signIn: { _tag: "NotOffered" }, reach: "account", passkeySites: [], polledEvents: ${JSON.stringify(input.polledEvents)} };\n`,
      );
      writeFileSync(join(dir, "convex.config.js"), `import { defineComponent } from "convex/server";\nexport default defineComponent("sample");\n`);
      writeFileSync(join(dir, "connector.js"), input.connectorModule);
      return read({ entry: join(dir, "index.js"), componentConfig: join(dir, "convex.config.js"), connector: join(dir, "connector.js") });
    };

    test("are written into jive.connector when the connector's providers have them and its system polls", async () => {
      expect(await readBuilt("fits", { polledEvents: [reacted], connectorModule: connectorPolling(true) })).toEqual(
        Result.succeed({ identity: "sampleIdentity", component: "sample", environment: [], polledEvents: [reacted] }),
      );
    });

    test("an empty list needs no connector module", async () => {
      expect(await readBuilt("empty", { polledEvents: [], connectorModule: `throw new Error("the connector module was loaded");\n` })).toEqual(
        Result.succeed({ identity: "sampleIdentity", component: "sample", environment: [], polledEvents: [] }),
      );
    });

    test.each([
      {
        name: "an event the resource type doesn't declare",
        polledEvents: [{ ...reacted, eventType: "merged" }],
        connectorModule: connectorPolling(true),
        says: 'polledEvents names git-host.pullRequest merged, but "git-host.pullRequest" declares no event "merged"',
      },
      {
        name: "a provider the connector doesn't have",
        polledEvents: [{ ...reacted, provider: "docs" }],
        connectorModule: connectorPolling(true),
        says: 'polledEvents names docs.pullRequest comment.reacted, but the connector has no provider "docs"',
      },
      {
        name: "a connector whose system has no pollEvents",
        polledEvents: [reacted],
        connectorModule: connectorPolling(false),
        says: "polledEvents lists git-host.pullRequest comment.reacted, but the connector's system has no pollEvents to ask for it",
      },
      {
        name: "a connector module with no connector",
        polledEvents: [reacted],
        connectorModule: "export const other = 1;\n",
        says: "sampleIdentity declares polledEvents, but src/component/connector.ts exports no connector made by defineConnector to check them against",
      },
    ])("fail the build for $name, naming the entry", async ({ name, polledEvents, connectorModule, says }) => {
      expect(await readBuilt(name.replaceAll(" ", "-"), { polledEvents, connectorModule })).toEqual(Result.fail(says));
    });

    test("fail the build for an entry listed twice, naming it", async () => {
      const refused = await readBuilt("twice", { polledEvents: [reacted, reacted], connectorModule: connectorPolling(true) });
      expect(Result.isFailure(refused) && refused.failure).toStartWith("Invalid polledEvents on sampleIdentity:");
      expect(Result.isFailure(refused) && refused.failure).toContain("polledEvents lists git-host.pullRequest comment.reacted twice");
    });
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

  test("emits jive.connector.webhookIngress into the published manifest when present", () => {
    const webhookIngress: WebhookIngressDescriptor = {
      connector: "sample",
      edgeVerify: { kind: "mtls-client-cert", allowedSans: ["platform-tls-client.slack.com"] },
      handshake: { kind: "json-field-echo", matchPath: ["type"], matchValue: "url_verification", echoPath: ["challenge"] },
      routingKey: { from: "jsonPath", path: ["team_id"] },
      deliveryId: { from: "jsonPath", path: ["event_id"] },
      maxBodyBytes: 1_048_576,
    };
    const connector = { identity: "sampleIdentity", component: "sample", environment: ["CONNECTION_KEY"], webhookIngress };
    const manifest = publishedManifestOf({ packageJson, version: "0.1.0-local", rootFiles: [], hasConnect: false, connector });
    expect(manifest).toMatchObject({ jive: { connector: { identity: "sampleIdentity", webhookIngress } } });
  });

  test("emits jive.connector.polledEvents into the published manifest when present", () => {
    const polledEvents = [{ provider: "docs", resourceType: "document", eventType: "comment.created" }];
    const connector = { identity: "sampleIdentity", component: "sample", environment: ["CONNECTION_KEY"], polledEvents };
    const manifest = publishedManifestOf({ packageJson, version: "0.1.0-local", rootFiles: [], hasConnect: false, connector });
    expect(manifest).toMatchObject({ jive: { connector: { identity: "sampleIdentity", polledEvents } } });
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

  test("emits jive.connector.webhookIngress on build and rejects invalid webhookIngress during build and audit", async () => {
    const scratch = resolve(import.meta.dir, "../.scratch");
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, "webhook-build-"));
    const previousCwd = process.cwd();
    const runBuild = () =>
      Bun.spawnSync(["bun", resolve(import.meta.dir, "../src/entrypoints/jive-connector.ts"), "cicd", "build"], {
        cwd: root,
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
    try {
      const scaffolded = commonScaffoldFiles(connectorAbstract, { packageName: "jive-connector-webhook-sample", componentName: "webhookSample" });
      writeFileSync(join(root, "package.json"), fileIn(scaffolded, "package.json"));
      mkdirSync(join(root, "src/client"), { recursive: true });
      mkdirSync(join(root, "src/component/_generated"), { recursive: true });
      mkdirSync(join(root, "node_modules/jive-abstract-connector"), { recursive: true });
      symlinkSync(resolve(import.meta.dir, "../node_modules/convex"), join(root, "node_modules/convex"));
      symlinkSync(resolve(import.meta.dir, "../node_modules/effect"), join(root, "node_modules/effect"));
      symlinkSync(resolve(import.meta.dir, "../node_modules/typescript"), join(root, "node_modules/typescript"));
      symlinkSync(resolve(import.meta.dir, "../src"), join(root, "node_modules/jive-abstract-connector/src"));
      writeFileSync(
        join(root, "node_modules/jive-abstract-connector/package.json"),
        JSON.stringify({ name: "jive-abstract-connector", version: "0.29.0", type: "module", exports: { ".": "./src/index.ts" } }),
      );
      writeFileSync(join(root, "src/component/convex.config.ts"), fileIn(scaffolded, "src/component/convex.config.ts"));
      writeFileSync(join(root, "src/component/_generated/component.ts"), "export type ComponentApi = {};\n");
      writeFileSync(join(root, "src/component/connector.ts"), `export const connector = { providers: [] as const };\n`);
      const validWebhookIngress: WebhookIngressDescriptor = {
        connector: "webhook-sample",
        edgeVerify: {
          kind: "ip-allowlist-feed",
          url: "https://api.github.com/meta",
          jsonPath: ["hooks"],
          refreshIntervalSeconds: 3600,
        },
        handshake: { kind: "header-equals-ok", header: "x-github-event", value: "ping" },
        routingKey: { from: "jsonPath", path: ["installation", "id"] },
        deliveryId: { from: "header", name: "x-github-delivery" },
        maxBodyBytes: 1_048_576,
      };
      writeFileSync(
        join(root, "src/client/index.ts"),
        [
          `import type { ConnectorIdentity } from "jive-abstract-connector";`,
          `export const webhookSampleIdentity: ConnectorIdentity = {`,
          `  system: "webhook-sample",`,
          `  name: "Webhook Sample",`,
          `  signIn: { _tag: "NotOffered" },`,
          `  reach: "account",`,
          `  passkeySites: [],`,
          `  webhookIngress: ${JSON.stringify(validWebhookIngress)},`,
          `};`,
          "",
        ].join("\n"),
      );

      // Contract check runs against generated ComponentApi which has `connection` + `items`, so compile ComponentPackage.build directly via CLI
      // and verify the manifest emitted into dist/package/package.json (even before contract check or with matching connector).
      const built = runBuild();
      const manifestPath = join(root, "dist/package/package.json");
      expect(existsSync(manifestPath)).toBe(true);
      const builtManifest = Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            jive: Schema.Struct({
              connector: Schema.Struct({
                identity: Schema.String,
                component: Schema.String,
                environment: Schema.Array(Schema.String),
                webhookIngress: Schema.Unknown,
              }),
            }),
          }),
        ),
      )(readFileSync(manifestPath, "utf8"));
      expect(builtManifest.jive.connector.webhookIngress).toEqual(validWebhookIngress);
      // Note: contract check may fail for this minimal stub connector, which is fine — manifest emission ran in build:component.
      expect(`${built.stdout.toString()}${built.stderr.toString()}`).toContain("Built jive-connector-webhook-sample@");

      // Audit manifest validation passes for valid dist/package/package.json.
      process.chdir(root);
      expect(Result.isSuccess(await validateAuditManifest())).toBe(true);

      // Audit manifest validation rejects an invalid webhookIngress written into dist/package/package.json.
      const tampered = {
        ...JSON.parse(readFileSync(manifestPath, "utf8")),
        jive: {
          connector: {
            ...builtManifest.jive.connector,
            webhookIngress: {
              ...validWebhookIngress,
              edgeVerify: { kind: "ip-allowlist-feed", url: "http://insecure.example/ips.json", jsonPath: ["ips"], refreshIntervalSeconds: 60 },
            },
          },
        },
      };
      writeFileSync(manifestPath, Formatter.formatJson(tampered, { space: 2 }));
      const tamperedResult = await validateAuditManifest();
      expect(Result.isFailure(tamperedResult)).toBe(true);
      expect(Result.isFailure(tamperedResult) && tamperedResult.failure).toContain("has invalid jive.connector");

      // Build itself fails loudly when src/client/index.ts declares an invalid webhookIngress.
      process.chdir(previousCwd);
      writeFileSync(
        join(root, "src/client/index.ts"),
        [
          `import type { ConnectorIdentity } from "jive-abstract-connector";`,
          `export const webhookSampleIdentity: ConnectorIdentity = {`,
          `  system: "webhook-sample",`,
          `  name: "Webhook Sample",`,
          `  signIn: { _tag: "NotOffered" },`,
          `  reach: "account",`,
          `  passkeySites: [],`,
          `  webhookIngress: {`,
          `    connector: "webhook-sample",`,
          `    edgeVerify: { kind: "ip-allowlist-static", cidrs: [] },`,
          `    routingKey: { from: "header", name: "x-tenant" },`,
          `    deliveryId: { from: "header", name: "x-delivery" },`,
          `    maxBodyBytes: 1024,`,
          `  },`,
          `};`,
          "",
        ].join("\n"),
      );
      const invalidBuild = runBuild();
      expect(invalidBuild.exitCode).not.toBe(0);
      expect(`${invalidBuild.stdout.toString()}${invalidBuild.stderr.toString()}`).toContain("Invalid webhookIngress on webhookSampleIdentity:");
    } finally {
      process.chdir(previousCwd);
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("jive-connector create", () => {
  test("scaffolds a main entry exporting the connector's identity under its component's name", () => {
    const scaffolded = connectorAbstract.scaffold({ packageName: "jive-connector-acme", componentName: "acme" });
    expect(fileIn(scaffolded, "src/client/index.ts")).toContain("export const acmeIdentity: ConnectorIdentity = {");
    expect(fileIn(scaffolded, "src/client/index.ts")).not.toContain("exampleConnector");
  });
});
