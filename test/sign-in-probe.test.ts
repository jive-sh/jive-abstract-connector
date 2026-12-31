import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { v } from "convex/values";
import { Array as Arr, Effect, Layer, Option, Result, Schema, Struct, flow } from "effect";
import { ChangeImpact, ChangedFiles, Git, TestSelector, TestSelection, type IGit, type ITestSelection } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DeviceVerification,
  defineConnector,
  defineDeviceSignIn,
  defineProvider,
  defineResourceType,
  readDeviceSignInProbe,
  segmentedId,
  validateDeviceCodeGrant,
  type ConnectorIdentity,
  type ConnectorSystem,
  type DeviceCodeGrant,
} from "../src/index";
import { resourceModules } from "../tools/resource-cli/modules";
import type { IConvexCli } from "../tools/resource-cli/modules/convex-cli/interface";
import { decideExampleAppPush, isExampleAppInputFile } from "../tools/resource-cli/modules/example-app/change-scope";
import { ExampleAppImpl } from "../tools/resource-cli/modules/example-app/impl";
import type { IProcess } from "../tools/resource-cli/modules/process/interface";
import { SignInProbeImpl } from "../tools/resource-cli/modules/sign-in-probe/impl";
import {
  FORCE_SIGN_IN_PROBE_ENV,
  SIGN_IN_PROBE_CACHE_FILE,
  SKIP_SIGN_IN_PROBE_ENV,
  buildSignInProbePlan,
  computeSignInProbeDigest,
  executeSignInProbeTargets,
  formatSignInProbeFailures,
  isFreshProbeCache,
} from "../tools/resource-cli/modules/sign-in-probe/probe";
import { PackageJsonSchema } from "../tools/resource-cli/public/manifest";

const VALID_SCOPES = new Set(["account:read", "dns:edit", "pages:write", "offline_access"]);
const APPROVED_VERIFICATION_URL = "https://auth.example.test/device";

const accountPart = { name: "account", allowed: /^[a-z0-9-]+$/ };
const resourceId = segmentedId({ parts: [accountPart, { name: "name", allowed: /^[a-z0-9-]+$/ }], ignoresCase: false, reach: "account" });
const accountId = segmentedId({ parts: [accountPart], ignoresCase: false, reach: "account" });

const dnsProvider = defineProvider({
  kind: "domain-host",
  resourceTypes: {
    zone: defineResourceType({
      module: "zones",
      label: "Zones",
      description: "DNS zones",
      spec: v.object({ id: v.string() }),
      resource: v.object({ id: v.string() }),
      changes: v.object({}),
      parent: v.object({ account: v.string() }),
      id: resourceId,
      createdIn: { id: resourceId, readId: flow(Struct.get("id"), resourceId.parseId), write: (_spec, { id }) => ({ id }) },
      listedIn: { id: accountId, readId: flow(Struct.get("account"), accountId.parseId), write: (_parent, { id }) => ({ account: id }) },
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {},
    }),
  },
});

const siteProvider = defineProvider({
  kind: "static-site-host",
  resourceTypes: {
    site: defineResourceType({
      module: "sites",
      label: "Sites",
      description: "Static sites",
      spec: v.object({ id: v.string() }),
      resource: v.object({ id: v.string() }),
      changes: v.object({}),
      parent: v.object({ account: v.string() }),
      id: resourceId,
      createdIn: { id: resourceId, readId: flow(Struct.get("id"), resourceId.parseId), write: (_spec, { id }) => ({ id }) },
      listedIn: { id: accountId, readId: flow(Struct.get("account"), accountId.parseId), write: (_parent, { id }) => ({ account: id }) },
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {},
    }),
  },
});

const PROVIDERS = [dnsProvider, siteProvider] as const;

function makeConnectorWithSiteScope(siteScope: string, maybeOptionIds: Option.Option<ReadonlyArray<string>> = Option.none()) {
  const unsupported = () => Effect.fail({ _tag: "SystemFailure" as const, message: "unused", maybeCode: Option.none() });
  const system: ConnectorSystem<typeof PROVIDERS, string> = {
    system: "mock-cloud",
    refusals: {},
    setupSteps: [],
    legacyResources: [{ provider: "domain-host", resourceType: "zone" }],
    credentialFor: ({ requested }) => {
      const scopes = new Set<string>(["account:read"]);
      for (const item of requested) {
        if (item.resourceType === "zone") scopes.add("dns:edit");
        if (item.resourceType === "site") scopes.add(siteScope);
      }
      return {
        request: { scopes: [...scopes], parameters: {} },
        warning: `Access for ${requested.map((item) => item.resourceType).join(", ")}`,
      };
    },
    tokenOf: (blob) => blob,
    secretsOf: (token) => [token],
    exchange: unsupported,
    refresh: unsupported,
    end: unsupported,
    issue: unsupported,
    resources: {
      zone: { create: unsupported, get: unsupported, list: unsupported, update: unsupported, remove: unsupported },
      site: { create: unsupported, get: unsupported, list: unsupported, update: unsupported, remove: unsupported },
    },
  };
  return Option.match(maybeOptionIds, {
    onNone: () =>
      defineConnector({
        providers: PROVIDERS,
        system,
        requireAccountActivation: () => false,
      }),
    onSome: (ids) =>
      defineConnector({
        providers: PROVIDERS,
        system,
        connectionOptions: ids.map((id) => ({
          id,
          label: id,
          description: id,
          declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] as const },
        })),
        requireAccountActivation: () => false,
      }),
  });
}

const OAuthSuccess = Schema.Struct({
  device_code: Schema.NonEmptyString,
  user_code: Schema.NonEmptyString,
  verification_uri: Schema.NonEmptyString,
  verification_uri_complete: Schema.OptionFromOptionalKey(Schema.String),
  expires_in: Schema.Number,
  interval: Schema.Number,
});

const OAuthError = Schema.Struct({
  error: Schema.NonEmptyString,
  error_description: Schema.OptionFromOptionalKey(Schema.String),
});

let mockCalls = 0;
let inFlight = 0;
let maxInFlight = 0;
let mockDelayMs = 0;
let mockVerificationUri = APPROVED_VERIFICATION_URL;

const mockOAuthServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/oauth2/device/code") {
      return new Response("Not found", { status: 404 });
    }
    mockCalls += 1;
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      if (mockDelayMs > 0) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, mockDelayMs));
      }
      const body = await request.text();
      const params = new URLSearchParams(body);
      const rawScope = Option.getOrElse(Option.fromNullOr(params.get("scope")), () => "");
      const scopes = rawScope.split(/\s+/).filter((scope) => scope.length > 0);
      const badScopes = scopes.filter((scope) => !VALID_SCOPES.has(scope));
      if (badScopes.length > 0) {
        return Response.json(
          {
            error: "invalid_scope",
            error_description: `Unknown scope: ${badScopes.join(", ")}`,
          },
          { status: 400 },
        );
      }
      return Response.json({
        device_code: "mock-device-code-1234",
        user_code: "ABCD-EFGH",
        verification_uri: mockVerificationUri,
        verification_uri_complete: `${mockVerificationUri}?user_code=ABCD-EFGH`,
        expires_in: 600,
        interval: 5,
      });
    } finally {
      inFlight -= 1;
    }
  },
});

const scratchParent = resolve(import.meta.dir, "../.scratch");
mkdirSync(scratchParent, { recursive: true });
const scratch = mkdtempSync(join(scratchParent, "sign-in-probe-"));

beforeEach(() => {
  mockCalls = 0;
  inFlight = 0;
  maxInFlight = 0;
  mockDelayMs = 0;
  mockVerificationUri = APPROVED_VERIFICATION_URL;
});

afterAll(() => {
  mockOAuthServer.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

function makeDeviceSignInAgainstMock(connector: ReturnType<typeof makeConnectorWithSiteScope>) {
  return defineDeviceSignIn({
    system: "mock-cloud",
    name: "Mock Cloud",
    verification: DeviceVerification.Page({ url: APPROVED_VERIFICATION_URL }),
    maybeSealingKey: () => Option.none(),
    begin: async ({ requested }) => {
      const asked = connector.request(requested);
      if (asked.status === "refused") return asked;
      const response = await fetch(`${mockOAuthServer.url.origin}/oauth2/device/code`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: "public-cli-client",
          scope: [...asked.request.scopes, "offline_access"].join(" "),
        }),
      });
      const json: unknown = await response.json();
      if (!response.ok) {
        const maybeErr = Schema.decodeUnknownOption(OAuthError)(json);
        if (Option.isSome(maybeErr)) {
          const detail = Option.match(maybeErr.value.error_description, {
            onNone: () => maybeErr.value.error,
            onSome: (desc) => `${maybeErr.value.error}: ${desc}`,
          });
          return { status: "refused", reason: detail };
        }
        return { status: "failed" };
      }
      const parsed = Schema.decodeUnknownSync(OAuthSuccess)(json);
      return {
        status: "granted",
        grant: {
          deviceCode: parsed.device_code,
          userCode: parsed.user_code,
          expiresAt: Date.now() + parsed.expires_in * 1000,
          intervalMs: parsed.interval * 1000,
          maybeVerificationUrl: Option.some(parsed.verification_uri),
          maybeVerificationUrlComplete: parsed.verification_uri_complete,
        },
      };
    },
    approve: async () => ({ status: "expired" }),
  });
}

describe("defineDeviceSignIn probe metadata and grant validation", () => {
  test("attaches non-enumerable probe metadata to start without affecting Object.keys/entries", () => {
    const connector = makeConnectorWithSiteScope("pages:write");
    const device = makeDeviceSignInAgainstMock(connector);
    expect(Object.keys(device.start)).not.toContain("deviceSignInProbe");
    const maybeDescriptor = readDeviceSignInProbe(device);
    expect(Option.isSome(maybeDescriptor)).toBe(true);
    if (Option.isSome(maybeDescriptor)) {
      expect(maybeDescriptor.value.system).toBe("mock-cloud");
      expect(maybeDescriptor.value.methods).toHaveLength(1);
    }
  });

  test("validateDeviceCodeGrant enforces HTTPS, approved origin, and grant bounds with clear reasons", () => {
    const verification = DeviceVerification.Page({ url: APPROVED_VERIFICATION_URL });
    const goodGrant: DeviceCodeGrant = {
      userCode: "ABCD-1234",
      deviceCode: "code-1",
      expiresAt: Date.now() + 60_000,
      intervalMs: 5_000,
      maybeVerificationUrl: Option.some(APPROVED_VERIFICATION_URL),
      maybeVerificationUrlComplete: Option.none(),
    };
    expect(validateDeviceCodeGrant(goodGrant, verification)).toEqual({
      valid: true,
      verificationUrl: APPROVED_VERIFICATION_URL,
      maybeVerificationUrlComplete: Option.none(),
    });

    const badOrigin = validateDeviceCodeGrant({ ...goodGrant, maybeVerificationUrl: Option.some("https://evil.example/device") }, verification);
    expect(badOrigin.valid).toBe(false);
    if (!badOrigin.valid) expect(badOrigin.reason).toContain("approved origin");

    const httpUrl = validateDeviceCodeGrant({ ...goodGrant, maybeVerificationUrl: Option.some("http://auth.example.test/device") }, verification);
    expect(httpUrl.valid).toBe(false);
    if (!httpUrl.valid) expect(httpUrl.reason).toContain("HTTPS");
  });
});

describe("sign-in initiation probe against mock OAuth server", () => {
  test("passes every declared resource type individually and combined concurrently in milliseconds when scopes are valid", async () => {
    mockDelayMs = 25;
    const connector = makeConnectorWithSiteScope("pages:write");
    const device = makeDeviceSignInAgainstMock(connector);
    const descriptor = Option.getOrThrow(readDeviceSignInProbe(device));

    const planResult = buildSignInProbePlan({ connector, descriptor, maybeIdentity: Option.none() });
    expect(Result.isSuccess(planResult)).toBe(true);
    if (Result.isFailure(planResult)) return;
    expect(planResult.success.targets.map((target) => target.label)).toEqual([
      "domain-host:zone",
      "static-site-host:site",
      "all (domain-host:zone, static-site-host:site)",
    ]);

    const report = await Effect.runPromise(
      executeSignInProbeTargets({ targets: planResult.success.targets, maybeConcurrency: Option.some(4), maybeTimeoutMs: Option.none() }),
    );
    expect(report.failed).toEqual([]);
    expect(report.passed).toHaveLength(3);
    expect(mockCalls).toBe(3);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(report.totalDurationMs).toBeLessThan(1_000);
  });

  test("fails with clear diagnostic naming the exact resource type and refusal reason on bad scope like pages.write", async () => {
    const connector = makeConnectorWithSiteScope("pages.write");
    const device = makeDeviceSignInAgainstMock(connector);
    const descriptor = Option.getOrThrow(readDeviceSignInProbe(device));

    const plan = Result.getOrThrow(buildSignInProbePlan({ connector, descriptor, maybeIdentity: Option.none() }));
    const report = await Effect.runPromise(
      executeSignInProbeTargets({ targets: plan.targets, maybeConcurrency: Option.none(), maybeTimeoutMs: Option.none() }),
    );

    expect(report.passed.map((item) => item.label)).toEqual(["domain-host:zone"]);
    expect(report.failed.map((item) => item.label)).toEqual(["static-site-host:site", "all (domain-host:zone, static-site-host:site)"]);

    const message = formatSignInProbeFailures({
      system: descriptor.system,
      failed: report.failed,
      totalTargets: plan.targets.length,
    });
    expect(message).toContain("static-site-host:site");
    expect(message).toContain("pages.write");
    expect(message).toContain("invalid_scope: Unknown scope: pages.write");
    expect(message).toContain(SKIP_SIGN_IN_PROBE_ENV);
  });

  test("fails when mock OAuth server returns an unapproved verification URL", async () => {
    mockVerificationUri = "https://phishing.example/device";
    const connector = makeConnectorWithSiteScope("pages:write");
    const device = makeDeviceSignInAgainstMock(connector);
    const descriptor = Option.getOrThrow(readDeviceSignInProbe(device));

    const plan = Result.getOrThrow(buildSignInProbePlan({ connector, descriptor, maybeIdentity: Option.none() }));
    const report = await Effect.runPromise(
      executeSignInProbeTargets({ targets: plan.targets, maybeConcurrency: Option.none(), maybeTimeoutMs: Option.none() }),
    );
    expect(report.passed).toEqual([]);
    expect(report.failed).toHaveLength(3);
    expect(Option.getOrThrow(Arr.head(report.failed)).reason).toContain("approved origin");
  });

  test("enforces bounded per-probe timeout when provider hangs", async () => {
    mockDelayMs = 300;
    const connector = makeConnectorWithSiteScope("pages:write");
    const device = makeDeviceSignInAgainstMock(connector);
    const descriptor = Option.getOrThrow(readDeviceSignInProbe(device));

    const plan = Result.getOrThrow(buildSignInProbePlan({ connector, descriptor, maybeIdentity: Option.none() }));
    const report = await Effect.runPromise(
      executeSignInProbeTargets({ targets: plan.targets, maybeConcurrency: Option.none(), maybeTimeoutMs: Option.some(40) }),
    );
    expect(report.passed).toEqual([]);
    expect(report.failed).toHaveLength(3);
    expect(Option.getOrThrow(Arr.head(report.failed)).reason).toContain("timed out after 40ms");
  });

  test("supports multi-option defineDeviceSignIn with auditProbe skip and choice defaults from ConnectorIdentity", async () => {
    const connector = makeConnectorWithSiteScope("pages:write", Option.some(["oauth-device", "secret-app"]));
    const seenInputs: Array<Readonly<Record<string, string>>> = [];
    const device = defineDeviceSignIn({
      system: "mock-cloud",
      name: "Mock Cloud",
      maybeSealingKey: () => Option.none(),
      methods: {
        "oauth-device": {
          verification: DeviceVerification.Page({ url: APPROVED_VERIFICATION_URL }),
          begin: async ({ inputs }) => {
            seenInputs.push(inputs);
            return {
              status: "granted",
              grant: {
                deviceCode: "code-1",
                userCode: "USER-1",
                expiresAt: Date.now() + 60_000,
                intervalMs: 5_000,
                maybeVerificationUrl: Option.some(APPROVED_VERIFICATION_URL),
                maybeVerificationUrlComplete: Option.none(),
              },
            };
          },
          approve: async () => ({ status: "expired" }),
        },
        "secret-app": {
          verification: DeviceVerification.Page({ url: APPROVED_VERIFICATION_URL }),
          auditProbe: { skip: "Requires deployment private key secret" },
          begin: async () => ({ status: "refused", reason: "must not be called" }),
          approve: async () => ({ status: "expired" }),
        },
      },
    });
    const identity: ConnectorIdentity = {
      system: "mock-cloud",
      name: "Mock Cloud",
      signIn: {
        _tag: "Options",
        options: [
          {
            id: "oauth-device",
            label: "OAuth",
            description: "OAuth device sign-in",
            declaration: {
              inputs: [{ name: "region", input: { _tag: "Choice", options: ["us", "eu"] } }],
              steps: [{ kind: "device-code" }, { kind: "done" }],
            },
          },
          {
            id: "secret-app",
            label: "Secret App",
            description: "App requiring deployment secret",
            declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
          },
        ],
      },
      reach: "account",
      passkeySites: [],
    };
    const descriptor = Option.getOrThrow(readDeviceSignInProbe(device));
    const plan = Result.getOrThrow(buildSignInProbePlan({ connector, descriptor, maybeIdentity: Option.some(identity) }));
    expect(plan.skippedMethods).toEqual([{ methodLabel: "secret-app", reason: "Requires deployment private key secret" }]);
    expect(plan.targets).toHaveLength(3);

    const report = await Effect.runPromise(
      executeSignInProbeTargets({ targets: plan.targets, maybeConcurrency: Option.none(), maybeTimeoutMs: Option.none() }),
    );
    expect(report.failed).toEqual([]);
    expect(seenInputs).toEqual([{ region: "us" }, { region: "us" }, { region: "us" }]);
  });

  test("digest cache invalidates on scope, built JS, or non-secret env change while ignoring secret env vars", () => {
    const validConnector = makeConnectorWithSiteScope("pages:write");
    const badConnector = makeConnectorWithSiteScope("pages.write");
    const validPlan = Result.getOrThrow(
      buildSignInProbePlan({
        connector: validConnector,
        descriptor: Option.getOrThrow(readDeviceSignInProbe(makeDeviceSignInAgainstMock(validConnector))),
        maybeIdentity: Option.none(),
      }),
    );
    const badPlan = Result.getOrThrow(
      buildSignInProbePlan({
        connector: badConnector,
        descriptor: Option.getOrThrow(readDeviceSignInProbe(makeDeviceSignInAgainstMock(badConnector))),
        maybeIdentity: Option.none(),
      }),
    );

    const baseDigest = computeSignInProbeDigest({
      targets: validPlan.targets,
      builtFileDigests: [{ path: "component/deviceSignIn.js", sha256: "aaa" }],
      declaredEnvNames: ["CONNECTION_KEY", "MOCK_AUTH_URL"],
      env: { CONNECTION_KEY: "1:first", MOCK_AUTH_URL: "https://a.example" },
    });
    const rotatedSecretDigest = computeSignInProbeDigest({
      targets: validPlan.targets,
      builtFileDigests: [{ path: "component/deviceSignIn.js", sha256: "aaa" }],
      declaredEnvNames: ["CONNECTION_KEY", "MOCK_AUTH_URL"],
      env: { CONNECTION_KEY: "1:second", MOCK_AUTH_URL: "https://a.example" },
    });
    const changedScopeDigest = computeSignInProbeDigest({
      targets: badPlan.targets,
      builtFileDigests: [{ path: "component/deviceSignIn.js", sha256: "aaa" }],
      declaredEnvNames: ["CONNECTION_KEY", "MOCK_AUTH_URL"],
      env: { CONNECTION_KEY: "1:first", MOCK_AUTH_URL: "https://a.example" },
    });
    const changedUrlDigest = computeSignInProbeDigest({
      targets: validPlan.targets,
      builtFileDigests: [{ path: "component/deviceSignIn.js", sha256: "aaa" }],
      declaredEnvNames: ["CONNECTION_KEY", "MOCK_AUTH_URL"],
      env: { CONNECTION_KEY: "1:first", MOCK_AUTH_URL: "https://b.example" },
    });
    const changedJsDigest = computeSignInProbeDigest({
      targets: validPlan.targets,
      builtFileDigests: [{ path: "component/deviceSignIn.js", sha256: "bbb" }],
      declaredEnvNames: ["CONNECTION_KEY", "MOCK_AUTH_URL"],
      env: { CONNECTION_KEY: "1:first", MOCK_AUTH_URL: "https://a.example" },
    });

    expect(rotatedSecretDigest).toBe(baseDigest);
    expect(changedScopeDigest).not.toBe(baseDigest);
    expect(changedUrlDigest).not.toBe(baseDigest);
    expect(changedJsDigest).not.toBe(baseDigest);

    expect(
      isFreshProbeCache({ cache: { version: "v1", digest: baseDigest, verifiedAt: 1000, targetCount: 3 }, digest: baseDigest, nowMs: 2000, ttlMs: 5000 }),
    ).toBe(true);
    expect(
      isFreshProbeCache({ cache: { version: "v1", digest: baseDigest, verifiedAt: 1000, targetCount: 3 }, digest: baseDigest, nowMs: 7000, ttlMs: 5000 }),
    ).toBe(false);
    expect(
      isFreshProbeCache({
        cache: { version: "v1", digest: baseDigest, verifiedAt: 1000, targetCount: 3 },
        digest: changedScopeDigest,
        nowMs: 2000,
        ttlMs: 5000,
      }),
    ).toBe(false);
  });
});

describe("SignInProbeImpl module integration (cache, CI bypass, change-scoping, offline opt-out)", () => {
  function writeBuiltConnectorFixture(dir: string, siteScope: string): void {
    const srcRoot = resolve(import.meta.dir, "../src/index.ts");
    const distDir = join(dir, "dist/package/dist");
    mkdirSync(join(distDir, "component"), { recursive: true });
    mkdirSync(join(distDir, "client"), { recursive: true });
    writeFileSync(
      join(dir, "dist/package/package.json"),
      JSON.stringify({
        name: "jive-connector-mock",
        version: "0.1.0",
        jive: { connector: { identity: "mockIdentity", component: "mock", environment: ["MOCK_AUTH_URL", "CONNECTION_KEY"] } },
      }),
    );
    writeFileSync(
      join(distDir, "client/index.js"),
      `export const mockIdentity = {
        system: "mock-cloud",
        name: "Mock Cloud",
        signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } },
        reach: "account",
        passkeySites: [],
      };\n`,
    );
    writeFileSync(
      join(distDir, "component/connector.js"),
      `import { v } from "convex/values";
      import { Effect, Option, Struct, flow } from "effect";
      import { defineConnector, defineProvider, defineResourceType, segmentedId } from ${JSON.stringify(srcRoot)};
      const accountPart = { name: "account", allowed: /^[a-z0-9-]+$/ };
      const rid = segmentedId({ parts: [accountPart, { name: "name", allowed: /^[a-z0-9-]+$/ }], ignoresCase: false, reach: "account" });
      const aid = segmentedId({ parts: [accountPart], ignoresCase: false, reach: "account" });
      const dns = defineProvider({
        kind: "domain-host",
        resourceTypes: {
          zone: defineResourceType({
            module: "zones", label: "Zones", description: "DNS zones",
            spec: v.object({ id: v.string() }), resource: v.object({ id: v.string() }), changes: v.object({}),
            parent: v.object({ account: v.string() }), id: rid,
            createdIn: { id: rid, readId: flow(Struct.get("id"), rid.parseId), write: (_s, { id }) => ({ id }) },
            listedIn: { id: aid, readId: flow(Struct.get("account"), aid.parseId), write: (_p, { id }) => ({ account: id }) },
            idAfterChanges: () => "unchanged", permissions: ["read"],
            requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" }, operations: {},
          }),
        },
      });
      const site = defineProvider({
        kind: "static-site-host",
        resourceTypes: {
          site: defineResourceType({
            module: "sites", label: "Sites", description: "Static sites",
            spec: v.object({ id: v.string() }), resource: v.object({ id: v.string() }), changes: v.object({}),
            parent: v.object({ account: v.string() }), id: rid,
            createdIn: { id: rid, readId: flow(Struct.get("id"), rid.parseId), write: (_s, { id }) => ({ id }) },
            listedIn: { id: aid, readId: flow(Struct.get("account"), aid.parseId), write: (_p, { id }) => ({ account: id }) },
            idAfterChanges: () => "unchanged", permissions: ["read"],
            requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" }, operations: {},
          }),
        },
      });
      const fail = () => Effect.fail({ _tag: "SystemFailure", message: "unused", maybeCode: Option.none() });
      export const connector = defineConnector({
        providers: [dns, site],
        requireAccountActivation: () => false,
        system: {
          system: "mock-cloud", refusals: {}, setupSteps: [],
          legacyResources: [{ provider: "domain-host", resourceType: "zone" }],
          credentialFor: ({ requested }) => ({
            request: {
              scopes: ["account:read", ...requested.map((r) => (r.resourceType === "zone" ? "dns:edit" : ${JSON.stringify(siteScope)}))],
              parameters: {},
            },
            warning: "Access",
          }),
          tokenOf: (b) => b, secretsOf: (t) => [t],
          exchange: fail, refresh: fail, end: fail, issue: fail,
          resources: {
            zone: { create: fail, get: fail, list: fail, update: fail, remove: fail },
            site: { create: fail, get: fail, list: fail, update: fail, remove: fail },
          },
        },
      });\n`,
    );
    writeFileSync(
      join(distDir, "component/deviceSignIn.js"),
      `import { Option } from "effect";
      import { DeviceVerification, defineDeviceSignIn } from ${JSON.stringify(srcRoot)};
      import { connector } from "./connector.js";
      export const { start, poll, present, reserve, cancelStart, activate, claim, finishPoll } = defineDeviceSignIn({
        system: "mock-cloud",
        name: "Mock Cloud",
        verification: DeviceVerification.Page({ url: ${JSON.stringify(APPROVED_VERIFICATION_URL)} }),
        maybeSealingKey: () => Option.none(),
        begin: async ({ requested }) => {
          const asked = connector.request(requested);
          if (asked.status === "refused") return asked;
          const res = await fetch(process.env.MOCK_AUTH_URL + "/oauth2/device/code", {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: "public-cli", scope: asked.request.scopes.join(" ") }),
          });
          const body = await res.json();
          if (!res.ok) return { status: "refused", reason: body.error + ": " + body.error_description };
          return {
            status: "granted",
            grant: {
              deviceCode: body.device_code,
              userCode: body.user_code,
              expiresAt: Date.now() + body.expires_in * 1000,
              intervalMs: body.interval * 1000,
              maybeVerificationUrl: Option.some(body.verification_uri),
              maybeVerificationUrlComplete: Option.some(body.verification_uri_complete),
            },
          };
        },
        approve: async () => ({ status: "expired" }),
      });\n`,
    );
  }

  function makeProbeLayer(input: { readonly trackedFiles: ReadonlyArray<string>; readonly selection: TestSelection }) {
    const fakeGit: IGit = {
      *getRemoteOrigin() {
        return Option.none();
      },
      *listTrackedFiles() {
        return input.trackedFiles;
      },
      *listFiles() {
        return input.trackedFiles;
      },
      *listFilesChangedSince() {
        return { _tag: "Listed", files: [] } as const;
      },
      *findLocalBaseCommit() {
        return { _tag: "NotFound", reason: "fake git" } as const;
      },
      *listWorkingTreeChangesSince() {
        return { _tag: "Listed", files: [] } as const;
      },
      *readFileAtCommit() {
        return Option.none();
      },
    };
    const fakeTestSelection: ITestSelection = {
      *analyzeChanges() {
        return ChangeImpact.Scoped({ dirtyFiles: [], dirtyPackages: [], notes: [] });
      },
      *selectTestsAffectedBy() {
        return input.selection;
      },
      *selectFilesAffectedBy() {
        return input.selection;
      },
    };
    return SignInProbeImpl.Layer.pipe(
      Layer.provide(Layer.succeed(Git, fakeGit)),
      Layer.provide(Layer.succeed(TestSelector, fakeTestSelection)),
      Layer.provide(BunFileSystem.layer),
    );
  }

  async function withCwdAndEnv<A>(cwd: string, overrides: Readonly<Record<string, Option.Option<string>>>, run: () => Promise<A>): Promise<A> {
    const previousCwd = process.cwd();
    const previousEnv = new Map<string, Option.Option<string>>();
    for (const [key, maybeNext] of Object.entries(overrides)) {
      previousEnv.set(key, Option.fromUndefinedOr(process.env[key]));
      if (Option.isSome(maybeNext)) {
        process.env[key] = maybeNext.value;
      } else {
        delete process.env[key];
      }
    }
    process.chdir(cwd);
    try {
      return await run();
    } finally {
      process.chdir(previousCwd);
      for (const [key, maybeOld] of previousEnv) {
        if (Option.isSome(maybeOld)) {
          process.env[key] = maybeOld.value;
        } else {
          delete process.env[key];
        }
      }
    }
  }

  test("fails on bad scope, passes on valid scope with local digest cache hit, bypasses cache on CI/force, and honors offline opt-out", async () => {
    const badDir = join(scratch, "fixture-bad-scope");
    writeBuiltConnectorFixture(badDir, "pages.write");

    const layer = makeProbeLayer({
      trackedFiles: ["src/component/deviceSignIn.ts", "src/component/connector.ts", "src/client/index.ts"],
      selection: TestSelection.Everything({ reason: "no baseline" }),
    });

    const badOutcome = await withCwdAndEnv(
      badDir,
      {
        MOCK_AUTH_URL: Option.some(mockOAuthServer.url.origin),
        CI: Option.none(),
        GITHUB_ACTIONS: Option.none(),
        [SKIP_SIGN_IN_PROBE_ENV]: Option.none(),
        [FORCE_SIGN_IN_PROBE_ENV]: Option.none(),
      },
      () =>
        Effect.runPromise(
          Effect.result(
            Effect.gen(function* () {
              const probe = yield* resourceModules.SignInProbe;
              yield* probe.probeBuiltConnector({ changed: ChangedFiles.Unavailable({ reason: "local" }) });
            }).pipe(Effect.provide(layer)),
          ),
        ),
    );
    expect(Result.isFailure(badOutcome)).toBe(true);
    if (Result.isFailure(badOutcome)) {
      expect(badOutcome.failure).toContain("static-site-host:site");
      expect(badOutcome.failure).toContain("pages.write");
      expect(badOutcome.failure).toContain("invalid_scope: Unknown scope: pages.write");
    }

    const goodDir = join(scratch, "fixture-good-scope");
    writeBuiltConnectorFixture(goodDir, "pages:write");
    mockCalls = 0;

    // 1. First local run hits mock OAuth server (3 probes) and writes local cache.
    await withCwdAndEnv(
      goodDir,
      {
        MOCK_AUTH_URL: Option.some(mockOAuthServer.url.origin),
        CI: Option.none(),
        GITHUB_ACTIONS: Option.none(),
        [SKIP_SIGN_IN_PROBE_ENV]: Option.none(),
        [FORCE_SIGN_IN_PROBE_ENV]: Option.none(),
      },
      () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const probe = yield* resourceModules.SignInProbe;
            yield* probe.probeBuiltConnector({ changed: ChangedFiles.Unavailable({ reason: "local" }) });
          }).pipe(Effect.provide(layer)),
        ),
    );
    expect(mockCalls).toBe(3);
    expect(existsSync(join(goodDir, SIGN_IN_PROBE_CACHE_FILE))).toBe(true);

    // 2. Second local run hits digest cache (0 new HTTP calls).
    await withCwdAndEnv(
      goodDir,
      {
        MOCK_AUTH_URL: Option.some(mockOAuthServer.url.origin),
        CI: Option.none(),
        GITHUB_ACTIONS: Option.none(),
        [SKIP_SIGN_IN_PROBE_ENV]: Option.none(),
        [FORCE_SIGN_IN_PROBE_ENV]: Option.none(),
      },
      () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const probe = yield* resourceModules.SignInProbe;
            yield* probe.probeBuiltConnector({ changed: ChangedFiles.Unavailable({ reason: "local" }) });
          }).pipe(Effect.provide(layer)),
        ),
    );
    expect(mockCalls).toBe(3);

    // 3. CI mode bypasses local cache and does not write cache into dist/.
    rmSync(join(goodDir, SIGN_IN_PROBE_CACHE_FILE), { force: true });
    await withCwdAndEnv(
      goodDir,
      {
        MOCK_AUTH_URL: Option.some(mockOAuthServer.url.origin),
        CI: Option.some("true"),
        GITHUB_ACTIONS: Option.none(),
        [SKIP_SIGN_IN_PROBE_ENV]: Option.none(),
        [FORCE_SIGN_IN_PROBE_ENV]: Option.none(),
      },
      () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const probe = yield* resourceModules.SignInProbe;
            yield* probe.probeBuiltConnector({ changed: ChangedFiles.Unavailable({ reason: "first ci run" }) });
          }).pipe(Effect.provide(layer)),
        ),
    );
    expect(mockCalls).toBe(6);
    expect(existsSync(join(goodDir, SIGN_IN_PROBE_CACHE_FILE))).toBe(false);

    // 4. Explicit offline opt-out skips with 0 HTTP calls.
    await withCwdAndEnv(
      goodDir,
      {
        MOCK_AUTH_URL: Option.some(mockOAuthServer.url.origin),
        CI: Option.some("true"),
        [SKIP_SIGN_IN_PROBE_ENV]: Option.some("1"),
        [FORCE_SIGN_IN_PROBE_ENV]: Option.none(),
      },
      () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const probe = yield* resourceModules.SignInProbe;
            yield* probe.probeBuiltConnector({ changed: ChangedFiles.Unavailable({ reason: "offline" }) });
          }).pipe(Effect.provide(layer)),
        ),
    );
    expect(mockCalls).toBe(6);

    // 5. Change-scoping skips when Compared reports zero affected sign-in/connector files.
    const unaffectedLayer = makeProbeLayer({
      trackedFiles: ["src/component/deviceSignIn.ts", "src/component/connector.ts", "src/client/index.ts"],
      selection: TestSelection.Affected({ testFiles: [], total: 3 }),
    });
    await withCwdAndEnv(
      goodDir,
      {
        MOCK_AUTH_URL: Option.some(mockOAuthServer.url.origin),
        CI: Option.some("true"),
        [SKIP_SIGN_IN_PROBE_ENV]: Option.none(),
        [FORCE_SIGN_IN_PROBE_ENV]: Option.none(),
      },
      () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const probe = yield* resourceModules.SignInProbe;
            yield* probe.probeBuiltConnector({
              changed: ChangedFiles.Compared({ commitSha: "abc1234", runUrl: "https://example.test/run/1", files: ["README.md"] }),
            });
          }).pipe(Effect.provide(unaffectedLayer)),
        ),
    );
    expect(mockCalls).toBe(6);
  });
});

describe("audit:example-app change-scoping and ephemeral temp directory hygiene", () => {
  test("isExampleAppInputFile identifies src/, example/, and convex.json only", () => {
    expect(isExampleAppInputFile("src/component/connector.ts")).toBe(true);
    expect(isExampleAppInputFile("src/client/index.ts")).toBe(true);
    expect(isExampleAppInputFile("example/convex/convex.config.ts")).toBe(true);
    expect(isExampleAppInputFile("convex.json")).toBe(true);
    expect(isExampleAppInputFile("README.md")).toBe(false);
    expect(isExampleAppInputFile("test/component.test.ts")).toBe(false);
    expect(isExampleAppInputFile("renovate.json")).toBe(false);
    expect(isExampleAppInputFile("package.schema.json")).toBe(false);
  });

  test("decideExampleAppPush skips only when Compared + Scoped with no component/example/config/dependency changes", async () => {
    const compared = ChangedFiles.Compared({ commitSha: "deadbeef", runUrl: "https://example.test/run/1", files: ["README.md", "test/unit.test.ts"] });

    const skipped = await Effect.runPromise(
      Effect.gen(() =>
        decideExampleAppPush({
          changed: compared,
          analyzeChanges: function* () {
            return ChangeImpact.Scoped({ dirtyFiles: ["README.md", "test/unit.test.ts"], dirtyPackages: [], notes: [] });
          },
        }),
      ),
    );
    expect(skipped.run).toBe(false);

    const ranForSrc = await Effect.runPromise(
      Effect.gen(() =>
        decideExampleAppPush({
          changed: compared,
          analyzeChanges: function* () {
            return ChangeImpact.Scoped({ dirtyFiles: ["src/component/connector.ts"], dirtyPackages: [], notes: [] });
          },
        }),
      ),
    );
    expect(ranForSrc).toEqual({ run: true });

    const ranForDep = await Effect.runPromise(
      Effect.gen(() =>
        decideExampleAppPush({
          changed: compared,
          analyzeChanges: function* () {
            return ChangeImpact.Scoped({ dirtyFiles: [], dirtyPackages: ["convex"], notes: [] });
          },
        }),
      ),
    );
    expect(ranForDep).toEqual({ run: true });

    const ranForUnavailable = await Effect.runPromise(
      Effect.gen(() =>
        decideExampleAppPush({
          changed: ChangedFiles.Unavailable({ reason: "local" }),
          analyzeChanges: function* () {
            return ChangeImpact.Scoped({ dirtyFiles: [], dirtyPackages: [], notes: [] });
          },
        }),
      ),
    );
    expect(ranForUnavailable).toEqual({ run: true });
  });

  test("ExampleAppImpl.pushWithBuiltPackage runs outside dist/ and leaves zero dist/audit-app artifacts on success or failure", async () => {
    const dir = join(scratch, "example-app-hygiene");
    mkdirSync(join(dir, "dist/package"), { recursive: true });
    mkdirSync(join(dir, "dist/audit-app"), { recursive: true });
    mkdirSync(join(dir, "example/convex"), { recursive: true });
    writeFileSync(join(dir, "dist/package/package.json"), JSON.stringify({ name: "jive-connector-hygiene", version: "0.1.0" }));
    writeFileSync(join(dir, "dist/audit-app/stale.txt"), "legacy leftover");
    writeFileSync(join(dir, "dist/audit-package.tgz"), "legacy tarball");
    writeFileSync(join(dir, "example/convex/convex.config.ts"), "export default {};\n");

    const pushedDirs: Array<string> = [];
    const seenTempDirs: Array<string> = [];
    let shouldFailPush = false;

    const fakeProcess: IProcess = {
      *run(input) {
        if (input.command === "bun" && Option.contains(Arr.get(input.args, 0), "pm") && Option.contains(Arr.get(input.args, 1), "pack")) {
          const maybeFilename = Arr.get(input.args, 4);
          if (Option.isSome(maybeFilename)) {
            writeFileSync(maybeFilename.value, "tarball-bytes");
          }
        }
      },
    };
    const fakeConvexCli: IConvexCli = {
      *codegenComponent() {
        return;
      },
      *pushApp(appDir: string) {
        pushedDirs.push(appDir);
        seenTempDirs.push(resolve(appDir, ".."));
        if (shouldFailPush) return yield* Effect.fail("simulated convex push failure");
      },
    };
    const layer = ExampleAppImpl.Layer.pipe(
      Layer.provide(Layer.succeed(resourceModules.Process, fakeProcess)),
      Layer.provide(Layer.succeed(resourceModules.ConvexCli, fakeConvexCli)),
      Layer.provide(BunFileSystem.layer),
    );
    const packageJson = Schema.decodeUnknownSync(PackageJsonSchema)({
      $schema: "./package.schema.json",
      name: "jive-connector-hygiene",
      version: "0.1.0",
      description: "Hygiene test connector",
      license: "MIT",
      type: "module",
      peerDependencies: { convex: "^1.48.0" },
      devDependencies: { convex: "^1.48.0", typescript: "^5.9.3" },
      scripts: {
        "jive:cicd:build:plan": "jive-connector cicd build-plan",
        "jive:cicd:build": "jive-connector cicd build",
        "jive:cicd:audit": "jive-connector cicd audit",
        "jive:cicd:deploy:plan": "jive-connector cicd deploy-plan",
        "jive:cicd:upload-artifacts": "jive-connector cicd upload-artifacts",
        "jive:cicd:deploy": "jive-connector cicd deploy",
      },
      jive: {},
    });

    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
      // 1. Success path: runs outside dist/, cleans up temp dir, removes legacy dist/audit-app.
      await Effect.runPromise(
        Effect.gen(function* () {
          const exampleApp = yield* resourceModules.ExampleApp;
          yield* exampleApp.pushWithBuiltPackage(packageJson);
        }).pipe(Effect.provide(layer)),
      );
      expect(pushedDirs).toHaveLength(1);
      expect(Option.getOrThrow(Arr.head(pushedDirs))).not.toContain(join(dir, "dist"));
      expect(existsSync(join(dir, "dist/audit-app"))).toBe(false);
      expect(existsSync(join(dir, "dist/audit-package.tgz"))).toBe(false);
      expect(existsSync(Option.getOrThrow(Arr.get(seenTempDirs, 0)))).toBe(false);

      // 2. Failure path: still cleans up temp dir and leaves zero artifacts inside dist/.
      shouldFailPush = true;
      const failed = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const exampleApp = yield* resourceModules.ExampleApp;
            yield* exampleApp.pushWithBuiltPackage(packageJson);
          }).pipe(Effect.provide(layer)),
        ),
      );
      expect(Result.isFailure(failed)).toBe(true);
      expect(existsSync(join(dir, "dist/audit-app"))).toBe(false);
      expect(existsSync(join(dir, "dist/audit-package.tgz"))).toBe(false);
      expect(existsSync(Option.getOrThrow(Arr.get(seenTempDirs, 1)))).toBe(false);
    } finally {
      process.chdir(previousCwd);
    }
  });
});
