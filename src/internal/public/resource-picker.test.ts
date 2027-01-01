import { describe, expect, test } from "bun:test";
import { Effect, Option, Result, Schema } from "effect";
import * as connectorPackage from "../../index";
import {
  canonicalPickedReach,
  decodePickedResource,
  decodeResourcePickerSessionDescriptor,
  encodePickedResource,
  encodeResourcePickerSessionDescriptor,
  MAX_PICKED_RESOURCES,
  mergePickedReach,
  PickedResourceSchema,
  removePickedReach,
  ResourcePickerAuthorizationSchema,
  ResourcePickerSessionDescriptorSchema,
  resourcePickerSetupStepDescriptor,
  resourcePickerStepAppliesToMethod,
  runResourcePickerConfirm,
  runResourcePickerStart,
  validatePickedResource,
  validateResourcePickerSessionDescriptor,
  type PickedResource,
  type ResourcePickerAuthorization,
  type ResourcePickerConfirmInput,
  type ResourcePickerSessionDescriptor,
  type ResourcePickerStartInput,
  type ResourcePickerStepDefinition,
} from "./resource-picker";
import { signInExpired, type SystemFailure } from "./system";

const MASTER_ACCESS_TOKEN = "master-oauth-access-token-secret";
const MASTER_REFRESH_TOKEN = "master-oauth-refresh-token-secret";
const TOKEN_SECRETS: ReadonlyArray<string> = [MASTER_ACCESS_TOKEN, MASTER_REFRESH_TOKEN];

const expectEqual = (actual: unknown, expected: unknown): void => {
  expect(actual).toEqual(expected);
};

const isAnything = <A>(_value: unknown): _value is A => true;

function untyped<A>(value: unknown): A {
  if (isAnything<A>(value)) return value;
  throw new Error("unreachable");
}

const failure = (message: string): SystemFailure => ({ _tag: "SystemFailure", message, maybeCode: Option.none() });

const pickedDoc = (id: string, label: string = `Document ${id}`): PickedResource => ({
  id,
  label,
  maybeUrl: Option.some(`https://docs.google.com/document/d/${id}/edit`),
  maybeKind: Option.some("application/vnd.google-apps.document"),
});

const baseStartInput: ResourcePickerStartInput<string> = {
  token: MASTER_ACCESS_TOKEN,
  connection: "account.alice",
  organization: "acme",
  account: { id: "user-1", name: "Alice" },
  currentReach: [],
};

const baseConfirmInput = (picked: ReadonlyArray<PickedResource>, currentReach: ReadonlyArray<string> = []): ResourcePickerConfirmInput<string> => ({
  ...baseStartInput,
  currentReach,
  picked,
});

const validSessionDescriptor: ResourcePickerSessionDescriptor = {
  pickerUrl: "https://docs.google.com/picker",
  maybeAccessToken: Option.some("ephemeral-picker-only-token"),
  maybeAppId: Option.some("123456789012"),
  maybeDeveloperKey: Option.some("AIzaSyBrowserPickerApiKey123"),
  allowedKinds: ["application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet"],
  maxItems: 25,
};

const makePickerStep = (
  overrides: {
    readonly startPicker: ResourcePickerStepDefinition<string>["startPicker"];
    readonly confirmPicked: ResourcePickerStepDefinition<string>["confirmPicked"];
  },
  authorization: ResourcePickerAuthorization = "connected-user-only",
): ResourcePickerStepDefinition<string> => ({
  _tag: "ResourcePicker",
  step: "pickDocuments",
  resourceType: "document",
  label: "Choose Google Docs",
  instructions: "Select the Google Docs this connection may reach.",
  authorization,
  methods: ["google-oauth"],
  startPicker: overrides.startPicker,
  confirmPicked: overrides.confirmPicked,
});

describe("public re-exports from src/index.ts", () => {
  test("exports all resource-picker runtime values and schemas", () => {
    expect(connectorPackage.MAX_PICKED_RESOURCES).toBe(MAX_PICKED_RESOURCES);
    expect(connectorPackage.PickedResourceSchema).toBe(PickedResourceSchema);
    expect(connectorPackage.ResourcePickerAuthorizationSchema).toBe(ResourcePickerAuthorizationSchema);
    expect(connectorPackage.ResourcePickerSessionDescriptorSchema).toBe(ResourcePickerSessionDescriptorSchema);
    expect(connectorPackage.canonicalPickedReach).toBe(canonicalPickedReach);
    expect(connectorPackage.mergePickedReach).toBe(mergePickedReach);
    expect(connectorPackage.removePickedReach).toBe(removePickedReach);
    expect(connectorPackage.runResourcePickerStart).toBe(runResourcePickerStart);
    expect(connectorPackage.runResourcePickerConfirm).toBe(runResourcePickerConfirm);
    expect(connectorPackage.resourcePickerSetupStepDescriptor).toBe(resourcePickerSetupStepDescriptor);
    expect(connectorPackage.resourcePickerStepAppliesToMethod).toBe(resourcePickerStepAppliesToMethod);
  });
});

describe("PickedResourceSchema", () => {
  test("accepts and round-trips minimal and full picked resources without emitting null", () => {
    const minimalWire = { id: "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms", label: "Q1 Roadmap" };
    const minimalDecoded: PickedResource = {
      id: "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms",
      label: "Q1 Roadmap",
      maybeUrl: Option.none(),
      maybeKind: Option.none(),
    };
    expect(validatePickedResource(minimalWire)).toEqual(Result.succeed(minimalDecoded));
    expect(decodePickedResource(minimalWire)).toEqual(minimalDecoded);
    expect(Schema.is(PickedResourceSchema)(minimalDecoded)).toBe(true);
    const minimalEncoded = encodePickedResource(minimalDecoded);
    expectEqual(minimalEncoded, minimalWire);
    expect(JSON.stringify(minimalEncoded)).not.toContain("null");

    const fullWire = {
      id: "doc-42",
      label: "Architecture Spec",
      url: "https://docs.google.com/document/d/doc-42/edit",
      kind: "application/vnd.google-apps.document",
    };
    const fullDecoded: PickedResource = {
      id: "doc-42",
      label: "Architecture Spec",
      maybeUrl: Option.some("https://docs.google.com/document/d/doc-42/edit"),
      maybeKind: Option.some("application/vnd.google-apps.document"),
    };
    expect(validatePickedResource(fullWire)).toEqual(Result.succeed(fullDecoded));
    expect(Schema.is(PickedResourceSchema)(fullDecoded)).toBe(true);
    expectEqual(encodePickedResource(fullDecoded), fullWire);
  });

  test.each([
    { name: "empty id", candidate: { id: "", label: "Doc" } },
    { name: "whitespace-only id", candidate: { id: "   ", label: "Doc" } },
    { name: "leading whitespace in id", candidate: { id: " doc-1", label: "Doc" } },
    { name: "trailing whitespace in id", candidate: { id: "doc-1 ", label: "Doc" } },
    { name: "wildcard *", candidate: { id: "*", label: "All docs" } },
    { name: "embedded wildcard *", candidate: { id: "docs/*", label: "All docs" } },
    { name: "bare dot .", candidate: { id: ".", label: "Current" } },
    { name: "path traversal ..", candidate: { id: "..", label: "Parent" } },
    { name: "embedded path traversal ../", candidate: { id: "../secret", label: "Parent" } },
    { name: "nested path traversal /../", candidate: { id: "folder/../secret", label: "Parent" } },
    { name: "newline control char in id", candidate: { id: "doc\n1", label: "Doc" } },
    { name: "NUL control char in id", candidate: { id: "doc\x001", label: "Doc" } },
    { name: "empty label", candidate: { id: "doc-1", label: "" } },
    { name: "untrimmed label", candidate: { id: "doc-1", label: " Doc " } },
    { name: "control char in label", candidate: { id: "doc-1", label: "Doc\r\n" } },
    { name: "http:// url", candidate: { id: "doc-1", label: "Doc", url: "http://docs.google.com/d/1" } },
    { name: "javascript: url", candidate: { id: "doc-1", label: "Doc", url: "javascript:alert(1)" } },
    { name: "data: url", candidate: { id: "doc-1", label: "Doc", url: "data:text/html,<h1>x</h1>" } },
    { name: "https url with embedded user:pass", candidate: { id: "doc-1", label: "Doc", url: "https://user:pass@docs.google.com/d/1" } },
    { name: "https url with embedded username", candidate: { id: "doc-1", label: "Doc", url: "https://secret@docs.google.com/d/1" } },
    { name: "https url with control character", candidate: { id: "doc-1", label: "Doc", url: "https://docs.google.com/d/1\nfoo" } },
    { name: "malformed url", candidate: { id: "doc-1", label: "Doc", url: "not-a-url" } },
    { name: "empty kind", candidate: { id: "doc-1", label: "Doc", kind: "" } },
    { name: "control char in kind", candidate: { id: "doc-1", label: "Doc", kind: "doc\tfile" } },
  ])("rejects $name", ({ candidate }) => {
    expect(Result.isFailure(validatePickedResource(candidate))).toBe(true);
    expect(() => decodePickedResource(candidate)).toThrow();
  });
});

describe("ResourcePickerSessionDescriptorSchema", () => {
  test("accepts and round-trips minimal and full session descriptors including developerKey", () => {
    const minimalWire = { pickerUrl: "https://docs.google.com/picker", allowedKinds: [], maxItems: 1 };
    const minimalDecoded: ResourcePickerSessionDescriptor = {
      pickerUrl: "https://docs.google.com/picker",
      maybeAccessToken: Option.none(),
      maybeAppId: Option.none(),
      maybeDeveloperKey: Option.none(),
      allowedKinds: [],
      maxItems: 1,
    };
    expect(validateResourcePickerSessionDescriptor(minimalWire)).toEqual(Result.succeed(minimalDecoded));
    expect(decodeResourcePickerSessionDescriptor(minimalWire)).toEqual(minimalDecoded);
    expect(Schema.is(ResourcePickerSessionDescriptorSchema)(minimalDecoded)).toBe(true);
    const minimalEncoded = encodeResourcePickerSessionDescriptor(minimalDecoded);
    expectEqual(minimalEncoded, minimalWire);
    expect(JSON.stringify(minimalEncoded)).not.toContain("null");

    const fullWire = {
      pickerUrl: "https://docs.google.com/picker",
      accessToken: "ephemeral-picker-only-token",
      appId: "123456789012",
      developerKey: "AIzaSyBrowserPickerApiKey123",
      allowedKinds: ["application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet"],
      maxItems: MAX_PICKED_RESOURCES,
    };
    const fullDecoded: ResourcePickerSessionDescriptor = {
      pickerUrl: "https://docs.google.com/picker",
      maybeAccessToken: Option.some("ephemeral-picker-only-token"),
      maybeAppId: Option.some("123456789012"),
      maybeDeveloperKey: Option.some("AIzaSyBrowserPickerApiKey123"),
      allowedKinds: ["application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet"],
      maxItems: MAX_PICKED_RESOURCES,
    };
    expect(validateResourcePickerSessionDescriptor(fullWire)).toEqual(Result.succeed(fullDecoded));
    expect(Schema.is(ResourcePickerSessionDescriptorSchema)(fullDecoded)).toBe(true);
    expectEqual(encodeResourcePickerSessionDescriptor(fullDecoded), fullWire);
  });

  test.each([
    { name: "http:// pickerUrl", candidate: { pickerUrl: "http://docs.google.com/picker", allowedKinds: [], maxItems: 10 } },
    { name: "javascript: pickerUrl", candidate: { pickerUrl: "javascript:alert(1)", allowedKinds: [], maxItems: 10 } },
    { name: "pickerUrl with embedded creds", candidate: { pickerUrl: "https://user:secret@docs.google.com/picker", allowedKinds: [], maxItems: 10 } },
    { name: "pickerUrl with control chars", candidate: { pickerUrl: "https://docs.google.com/picker\r\n", allowedKinds: [], maxItems: 10 } },
    { name: "maxItems = 0", candidate: { pickerUrl: "https://docs.google.com/picker", allowedKinds: [], maxItems: 0 } },
    { name: "negative maxItems", candidate: { pickerUrl: "https://docs.google.com/picker", allowedKinds: [], maxItems: -3 } },
    { name: "maxItems > 500", candidate: { pickerUrl: "https://docs.google.com/picker", allowedKinds: [], maxItems: MAX_PICKED_RESOURCES + 1 } },
    { name: "fractional maxItems", candidate: { pickerUrl: "https://docs.google.com/picker", allowedKinds: [], maxItems: 10.5 } },
    { name: "NaN maxItems", candidate: { pickerUrl: "https://docs.google.com/picker", allowedKinds: [], maxItems: Number.NaN } },
    { name: "blank accessToken", candidate: { pickerUrl: "https://docs.google.com/picker", accessToken: "   ", allowedKinds: [], maxItems: 10 } },
    { name: "control char in accessToken", candidate: { pickerUrl: "https://docs.google.com/picker", accessToken: "tok\nen", allowedKinds: [], maxItems: 10 } },
    { name: "blank appId", candidate: { pickerUrl: "https://docs.google.com/picker", appId: "", allowedKinds: [], maxItems: 10 } },
    { name: "blank developerKey", candidate: { pickerUrl: "https://docs.google.com/picker", developerKey: "   ", allowedKinds: [], maxItems: 10 } },
    { name: "control char in developerKey", candidate: { pickerUrl: "https://docs.google.com/picker", developerKey: "key\n1", allowedKinds: [], maxItems: 10 } },
    { name: "blank allowedKinds item", candidate: { pickerUrl: "https://docs.google.com/picker", allowedKinds: [""], maxItems: 10 } },
    { name: "control char in allowedKinds item", candidate: { pickerUrl: "https://docs.google.com/picker", allowedKinds: ["doc\x00"], maxItems: 10 } },
  ])("rejects $name", ({ candidate }) => {
    expect(Result.isFailure(validateResourcePickerSessionDescriptor(candidate))).toBe(true);
    expect(() => decodeResourcePickerSessionDescriptor(candidate)).toThrow();
  });
});

describe("canonicalPickedReach, mergePickedReach, and removePickedReach", () => {
  test("canonicalPickedReach preserves exact case by default (Google Drive IDs) and supports ignoresCase: true", () => {
    const driveIdA = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
    const driveIdALower = driveIdA.toLowerCase();
    expect(canonicalPickedReach([pickedDoc(driveIdA), pickedDoc(driveIdA), pickedDoc(driveIdALower)])).toEqual(Result.succeed([driveIdA, driveIdALower]));
    expect(canonicalPickedReach([pickedDoc("abc"), pickedDoc("ABC")])).toEqual(Result.succeed(["abc", "ABC"]));

    expect(
      canonicalPickedReach([pickedDoc("Doc-A"), pickedDoc("doc-a"), pickedDoc("Doc-B"), pickedDoc("DOC-B"), pickedDoc("doc-c")], { ignoresCase: true }),
    ).toEqual(Result.succeed(["doc-a", "doc-b", "doc-c"]));
  });

  test("canonicalPickedReach rejects empty picks, wildcards, control chars, traversal, and oversized picks", () => {
    expect(Result.isFailure(canonicalPickedReach([]))).toBe(true);
    expect(Result.isFailure(canonicalPickedReach([pickedDoc("*")]))).toBe(true);
    expect(Result.isFailure(canonicalPickedReach([pickedDoc("folder/*")]))).toBe(true);
    expect(Result.isFailure(canonicalPickedReach([pickedDoc("doc\n1")]))).toBe(true);
    expect(Result.isFailure(canonicalPickedReach([pickedDoc("../secret")]))).toBe(true);
    expect(Result.isFailure(canonicalPickedReach([pickedDoc(" doc-1 ")]))).toBe(true);
    expect(Result.isFailure(canonicalPickedReach([pickedDoc("a"), pickedDoc("b"), pickedDoc("c")], { maxItems: 2 }))).toBe(true);
    expect(Result.isFailure(canonicalPickedReach([pickedDoc("a")], 0))).toBe(true);
    expect(Result.isFailure(canonicalPickedReach([pickedDoc("a")], MAX_PICKED_RESOURCES + 1))).toBe(true);

    const oversize = Array.from({ length: MAX_PICKED_RESOURCES + 1 }, (_, index) => pickedDoc(`doc-${index}`));
    expect(Result.isFailure(canonicalPickedReach(oversize))).toBe(true);
  });

  test("mergePickedReach replaces reach cleanly and respects ignoresCase", () => {
    expect(mergePickedReach(["Doc-1", "Doc-2"], [pickedDoc("Doc-2"), pickedDoc("Doc-3")], "replace")).toEqual(Result.succeed(["Doc-2", "Doc-3"]));
    expect(mergePickedReach(["doc-1", "doc-2"], [pickedDoc("Doc-2"), pickedDoc("Doc-3")], "replace", { ignoresCase: true })).toEqual(
      Result.succeed(["doc-2", "doc-3"]),
    );
    expect(mergePickedReach(["*"], [pickedDoc("Doc-1")], "replace")).toEqual(Result.succeed(["Doc-1"]));
    expect(Result.isFailure(mergePickedReach(["doc-1"], [], "replace"))).toBe(true);
    expect(Result.isFailure(mergePickedReach(["doc-1"], [pickedDoc("*")], "replace"))).toBe(true);
  });

  test("mergePickedReach adds new resources starting from [] or prior picks without removing prior picks", () => {
    expect(mergePickedReach([], [pickedDoc("1BxiMVs0")], "add")).toEqual(Result.succeed(["1BxiMVs0"]));
    expect(mergePickedReach(["Doc-1", "doc-2"], [pickedDoc("doc-2"), pickedDoc("Doc-3")], "add")).toEqual(Result.succeed(["Doc-1", "doc-2", "Doc-3"]));
    expect(mergePickedReach(["Doc-1", "doc-2"], [pickedDoc("doc-1"), pickedDoc("Doc-3")], "add", { ignoresCase: true })).toEqual(
      Result.succeed(["doc-1", "doc-2", "doc-3"]),
    );
    expect(Result.isFailure(mergePickedReach(["*"], [pickedDoc("doc-1")], "add"))).toBe(true);
    expect(Result.isFailure(mergePickedReach(["doc-1"], [pickedDoc("*")], "add"))).toBe(true);
    expect(Result.isFailure(mergePickedReach(["doc-1"], [], "add"))).toBe(true);
    expect(Result.isFailure(mergePickedReach(["../bad"], [pickedDoc("doc-1")], "add"))).toBe(true);
    expect(Result.isFailure(mergePickedReach(["doc-1", "doc-2"], [pickedDoc("doc-3")], "add", { maxItems: 2 }))).toBe(true);
    expect(mergePickedReach(["doc-1", "doc-2"], [pickedDoc("DOC-2")], "add", { maxItems: 2, ignoresCase: true })).toEqual(Result.succeed(["doc-1", "doc-2"]));
  });

  test("removePickedReach explicitly removes IDs, preserves order, respects case sensitivity, and allows []", () => {
    expect(removePickedReach(["Doc-1", "Doc-2", "Doc-3"], ["Doc-2"])).toEqual(Result.succeed(["Doc-1", "Doc-3"]));
    expect(removePickedReach(["Doc-1", "doc-1"], ["doc-1"])).toEqual(Result.succeed(["Doc-1"]));
    expect(removePickedReach(["Doc-1", "Doc-2"], ["doc-1"], { ignoresCase: true })).toEqual(Result.succeed(["doc-2"]));
    expect(removePickedReach(["Doc-1"], ["Doc-1"])).toEqual(Result.succeed([]));
    expect(removePickedReach([], ["Doc-1"])).toEqual(Result.succeed([]));
    expect(removePickedReach(["Doc-1"], ["Doc-2"])).toEqual(Result.succeed(["Doc-1"]));

    expect(Result.isFailure(removePickedReach(["Doc-1"], []))).toBe(true);
    expect(Result.isFailure(removePickedReach(["Doc-1"], ["*"]))).toBe(true);
    expect(Result.isFailure(removePickedReach(["*"], ["Doc-1"]))).toBe(true);
    expect(Result.isFailure(removePickedReach(["Doc-1"], [""]))).toBe(true);
    expect(Result.isFailure(removePickedReach(["Doc-1"], ["../bad"]))).toBe(true);
    expect(Result.isFailure(removePickedReach(["../bad"], ["Doc-1"]))).toBe(true);
  });
});

describe("resourcePickerSetupStepDescriptor and resourcePickerStepAppliesToMethod", () => {
  test("produces a flat setup step descriptor compatible with setup-flow.ts including authorization", () => {
    const step = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });
    expect(resourcePickerSetupStepDescriptor(step)).toEqual({
      id: "pickDocuments",
      kind: "resource-picker",
      title: "Choose Google Docs",
      doneTitle: "Google Docs selected",
      description: "Select the Google Docs this connection may reach.",
      setupStep: "pickDocuments",
      resourceType: "document",
      authorization: "connected-user-only",
    });

    expect(
      resourcePickerSetupStepDescriptor({
        _tag: "ResourcePicker",
        step: "pickFiles",
        resourceType: "file",
        label: "Choose files",
        instructions: "  Pick one or more files.  ",
        authorization: "organization-admin",
      }),
    ).toEqual({
      id: "pickFiles",
      kind: "resource-picker",
      title: "Choose files",
      doneTitle: "Files selected",
      description: "Pick one or more files.",
      setupStep: "pickFiles",
      resourceType: "file",
      authorization: "organization-admin",
    });

    expect(
      resourcePickerSetupStepDescriptor({
        _tag: "ResourcePicker",
        step: "pickFolders",
        resourceType: "folder",
        label: "Drive folders",
        instructions: "Select folders to sync.",
        authorization: "connected-user-only",
      }).doneTitle,
    ).toBe("Drive folders selected");
  });

  test("evaluates method scoping via resourcePickerStepAppliesToMethod", () => {
    const globalStep = {};
    const scopedStep = { methods: ["google-oauth"] };

    expect(resourcePickerStepAppliesToMethod(globalStep, Option.none())).toBe(true);
    expect(resourcePickerStepAppliesToMethod(globalStep, Option.some("google-oauth"))).toBe(true);
    expect(resourcePickerStepAppliesToMethod(scopedStep, Option.some("google-oauth"))).toBe(true);
    expect(resourcePickerStepAppliesToMethod(scopedStep, Option.some("service-account"))).toBe(false);
    expect(resourcePickerStepAppliesToMethod(scopedStep, Option.none())).toBe(false);
  });

  test("throws when step metadata, authorization, or methods are invalid", () => {
    const baseMeta: Pick<ResourcePickerStepDefinition<string>, "_tag" | "step" | "resourceType" | "label" | "instructions" | "authorization"> = {
      _tag: "ResourcePicker",
      step: "pickDocuments",
      resourceType: "document",
      label: "Choose Google Docs",
      instructions: "Pick documents.",
      authorization: "connected-user-only",
    };

    expect(() => resourcePickerSetupStepDescriptor({ ...baseMeta, step: "" })).toThrow();
    expect(() => resourcePickerSetupStepDescriptor({ ...baseMeta, resourceType: "doc\n" })).toThrow();
    expect(() => resourcePickerSetupStepDescriptor({ ...baseMeta, label: "   " })).toThrow();
    expect(() => resourcePickerSetupStepDescriptor({ ...baseMeta, instructions: "   " })).toThrow();
    expect(() => resourcePickerSetupStepDescriptor({ ...baseMeta, authorization: untyped<ResourcePickerAuthorization>("anyone") })).toThrow(
      "invalid authorization",
    );
    expect(() => resourcePickerSetupStepDescriptor({ ...baseMeta, methods: [] })).toThrow("non-empty array");
    expect(() => resourcePickerSetupStepDescriptor({ ...baseMeta, methods: ["Bad_Slug"] })).toThrow("invalid connection option id");
    expect(() => resourcePickerSetupStepDescriptor({ ...baseMeta, methods: ["google-oauth", "google-oauth"] })).toThrow("duplicate connection option id");
  });
});

describe("runResourcePickerStart", () => {
  test("returns a validated, clean session descriptor on success and strips extra fields", async () => {
    const step = makePickerStep({
      startPicker: () => Effect.succeed(untyped<ResourcePickerSessionDescriptor>({ ...validSessionDescriptor, extraDebug: "benign" })),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });

    const result = await runResourcePickerStart({ step, input: baseStartInput, tokenSecrets: TOKEN_SECRETS });
    expect(result).toEqual({ ok: true, value: validSessionDescriptor });
  });

  test("fails closed when a browser access token is returned without connected-user-only authorization", async () => {
    const orgAdminWithToken = makePickerStep(
      {
        startPicker: () => Effect.succeed(validSessionDescriptor),
        confirmPicked: ({ picked }) => Effect.succeed(picked),
      },
      "organization-admin",
    );
    const refusedResult = await runResourcePickerStart({ step: orgAdminWithToken, input: baseStartInput, tokenSecrets: TOKEN_SECRETS });
    expect(refusedResult).toEqual({
      ok: false,
      refusal: {
        status: "refused",
        reason: "a resource picker that returns a browser access token must require connected-user-only authorization",
      },
      signInExpired: false,
    });

    const tokenlessDescriptor: ResourcePickerSessionDescriptor = { ...validSessionDescriptor, maybeAccessToken: Option.none() };
    const orgAdminWithoutToken = makePickerStep(
      {
        startPicker: () => Effect.succeed(tokenlessDescriptor),
        confirmPicked: ({ picked }) => Effect.succeed(picked),
      },
      "organization-admin",
    );
    expect(await runResourcePickerStart({ step: orgAdminWithoutToken, input: baseStartInput, tokenSecrets: TOKEN_SECRETS })).toEqual({
      ok: true,
      value: tokenlessDescriptor,
    });
  });

  test.each([
    {
      name: "pickerUrl leaks master access token",
      descriptor: { ...validSessionDescriptor, pickerUrl: `https://docs.google.com/picker?token=${MASTER_ACCESS_TOKEN}` },
    },
    {
      name: "maybeAccessToken leaks master access token",
      descriptor: { ...validSessionDescriptor, maybeAccessToken: Option.some(MASTER_ACCESS_TOKEN) },
    },
    {
      name: "maybeAccessToken leaks master refresh token",
      descriptor: { ...validSessionDescriptor, maybeAccessToken: Option.some(`bearer-${MASTER_REFRESH_TOKEN}`) },
    },
    {
      name: "maybeAppId leaks master secret",
      descriptor: { ...validSessionDescriptor, maybeAppId: Option.some(MASTER_REFRESH_TOKEN) },
    },
    {
      name: "maybeDeveloperKey leaks master secret",
      descriptor: { ...validSessionDescriptor, maybeDeveloperKey: Option.some(MASTER_ACCESS_TOKEN) },
    },
    {
      name: "allowedKinds leaks master secret",
      descriptor: { ...validSessionDescriptor, allowedKinds: [MASTER_ACCESS_TOKEN] },
    },
    {
      name: "undeclared property leaks master secret",
      descriptor: untyped<ResourcePickerSessionDescriptor>({ ...validSessionDescriptor, leaked: MASTER_REFRESH_TOKEN }),
    },
  ])("refuses when $name", async ({ descriptor }) => {
    const step = makePickerStep({
      startPicker: () => Effect.succeed(descriptor),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });

    const result = await runResourcePickerStart({ step, input: baseStartInput, tokenSecrets: TOKEN_SECRETS });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.signInExpired).toBe(false);
      expect(result.refusal.reason).not.toContain(MASTER_ACCESS_TOKEN);
      expect(result.refusal.reason).not.toContain(MASTER_REFRESH_TOKEN);
    }
  });

  test("refuses invalid descriptors, scrubs secrets from failure messages, and propagates SignInExpired", async () => {
    const invalidStep = makePickerStep({
      startPicker: () => Effect.succeed({ ...validSessionDescriptor, pickerUrl: "http://insecure.example.test/picker" }),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });
    const invalidResult = await runResourcePickerStart({ step: invalidStep, input: baseStartInput, tokenSecrets: TOKEN_SECRETS });
    expect(invalidResult.ok).toBe(false);

    const leakyFailureStep = makePickerStep({
      startPicker: () => Effect.fail(failure(`vendor rejected ${MASTER_ACCESS_TOKEN}`)),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });
    const leakyFailureResult = await runResourcePickerStart({ step: leakyFailureStep, input: baseStartInput, tokenSecrets: TOKEN_SECRETS });
    expect(leakyFailureResult).toEqual({
      ok: false,
      refusal: { status: "refused", reason: 'starting resource picker "pickDocuments" failed' },
      signInExpired: false,
    });

    const safeFailureStep = makePickerStep({
      startPicker: () => Effect.fail(failure("picker quota exceeded")),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });
    const safeFailureResult = await runResourcePickerStart({ step: safeFailureStep, input: baseStartInput, tokenSecrets: TOKEN_SECRETS });
    expect(safeFailureResult).toEqual({
      ok: false,
      refusal: { status: "refused", reason: "picker quota exceeded" },
      signInExpired: false,
    });

    const expiredStep = makePickerStep({
      startPicker: () => Effect.fail(signInExpired),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });
    const expiredResult = await runResourcePickerStart({ step: expiredStep, input: baseStartInput, tokenSecrets: TOKEN_SECRETS });
    expect(expiredResult.ok).toBe(false);
    if (!expiredResult.ok) {
      expect(expiredResult.signInExpired).toBe(true);
    }

    const throwingStep = makePickerStep({
      startPicker: () => {
        throw new Error(`boom ${MASTER_REFRESH_TOKEN}`);
      },
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });
    const throwingResult = await runResourcePickerStart({ step: throwingStep, input: baseStartInput, tokenSecrets: TOKEN_SECRETS });
    expect(throwingResult).toEqual({
      ok: false,
      refusal: { status: "refused", reason: 'starting resource picker "pickDocuments" failed' },
      signInExpired: false,
    });
  });
});

describe("runResourcePickerConfirm", () => {
  test("always adds newly confirmed picks to currentReach (preserving case by default and never removing prior picks)", async () => {
    const firstBatch: ReadonlyArray<PickedResource> = [pickedDoc("1BxiMVs0", "Budget")];
    const secondBatch: ReadonlyArray<PickedResource> = [pickedDoc("2CykNWt1", "Roadmap"), pickedDoc("1BxiMVs0", "Budget duplicate")];
    const step = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });

    const firstResult = await runResourcePickerConfirm({
      step,
      input: baseConfirmInput(firstBatch, []),
      tokenSecrets: TOKEN_SECRETS,
    });
    expect(firstResult).toEqual({
      ok: true,
      value: {
        picked: firstBatch,
        addedReach: ["1BxiMVs0"],
        reach: ["1BxiMVs0"],
      },
    });

    const secondResult = await runResourcePickerConfirm({
      step,
      input: baseConfirmInput(secondBatch, ["1BxiMVs0"]),
      tokenSecrets: TOKEN_SECRETS,
    });
    expect(secondResult).toEqual({
      ok: true,
      value: {
        picked: secondBatch,
        addedReach: ["2CykNWt1", "1BxiMVs0"],
        reach: ["1BxiMVs0", "2CykNWt1"],
      },
    });

    const caseInsensitive = await runResourcePickerConfirm(
      {
        step,
        input: baseConfirmInput([pickedDoc("doc-1"), pickedDoc("Doc-2")], ["Doc-1"]),
        tokenSecrets: TOKEN_SECRETS,
      },
      { ignoresCase: true },
    );
    expect(caseInsensitive).toEqual({
      ok: true,
      value: {
        picked: [pickedDoc("doc-1"), pickedDoc("Doc-2")],
        addedReach: ["doc-1", "doc-2"],
        reach: ["doc-1", "doc-2"],
      },
    });
  });

  test("refuses adding to wildcard currentReach", async () => {
    const step = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: ({ picked }) => Effect.succeed(picked),
    });
    const result = await runResourcePickerConfirm({
      step,
      input: baseConfirmInput([pickedDoc("doc-1")], ["*"]),
      tokenSecrets: TOKEN_SECRETS,
    });
    expect(result.ok).toBe(false);
  });

  test.each([
    {
      name: "picked label leaks master access token",
      confirmed: [pickedDoc("doc-1", `Secret ${MASTER_ACCESS_TOKEN}`)],
    },
    {
      name: "picked id leaks master refresh token",
      confirmed: [pickedDoc(`doc-${MASTER_REFRESH_TOKEN}`, "Notes")],
    },
    {
      name: "picked maybeUrl leaks master access token",
      confirmed: [{ id: "doc-1", label: "Notes", maybeUrl: Option.some(`https://docs.google.com/d/1?t=${MASTER_ACCESS_TOKEN}`), maybeKind: Option.none() }],
    },
    {
      name: "picked maybeKind leaks master refresh token",
      confirmed: [{ id: "doc-1", label: "Notes", maybeUrl: Option.none(), maybeKind: Option.some(MASTER_REFRESH_TOKEN) }],
    },
  ])("refuses when $name", async ({ confirmed }) => {
    const step = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: () => Effect.succeed(confirmed),
    });

    const result = await runResourcePickerConfirm({
      step,
      input: baseConfirmInput([pickedDoc("doc-1")]),
      tokenSecrets: TOKEN_SECRETS,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.signInExpired).toBe(false);
      expect(result.refusal.reason).not.toContain(MASTER_ACCESS_TOKEN);
      expect(result.refusal.reason).not.toContain(MASTER_REFRESH_TOKEN);
    }
  });

  test("refuses empty selections, invalid resources, maxItems overflow, secret failures, and propagates SignInExpired", async () => {
    const emptyStep = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: () => Effect.succeed([]),
    });
    const emptyResult = await runResourcePickerConfirm({ step: emptyStep, input: baseConfirmInput([]), tokenSecrets: TOKEN_SECRETS });
    expect(emptyResult.ok).toBe(false);

    const wildcardStep = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: () => Effect.succeed([pickedDoc("*")]),
    });
    const wildcardResult = await runResourcePickerConfirm({ step: wildcardStep, input: baseConfirmInput([pickedDoc("doc-1")]), tokenSecrets: TOKEN_SECRETS });
    expect(wildcardResult.ok).toBe(false);

    const insecureUrlStep = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: () => Effect.succeed([{ id: "doc-1", label: "Doc", maybeUrl: Option.some("http://evil.test/doc"), maybeKind: Option.none() }]),
    });
    const insecureUrlResult = await runResourcePickerConfirm({
      step: insecureUrlStep,
      input: baseConfirmInput([pickedDoc("doc-1")]),
      tokenSecrets: TOKEN_SECRETS,
    });
    expect(insecureUrlResult.ok).toBe(false);

    const overflowStep = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: () => Effect.succeed([pickedDoc("doc-2"), pickedDoc("doc-3")]),
    });
    const overflowResult = await runResourcePickerConfirm(
      { step: overflowStep, input: baseConfirmInput([pickedDoc("doc-2")], ["doc-1"]), tokenSecrets: TOKEN_SECRETS },
      { maxItems: 2 },
    );
    expect(overflowResult.ok).toBe(false);

    const leakyFailureStep = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: () => Effect.fail(failure(`failed with ${MASTER_REFRESH_TOKEN}`)),
    });
    const leakyFailureResult = await runResourcePickerConfirm({
      step: leakyFailureStep,
      input: baseConfirmInput([pickedDoc("doc-1")]),
      tokenSecrets: TOKEN_SECRETS,
    });
    expect(leakyFailureResult).toEqual({
      ok: false,
      refusal: { status: "refused", reason: 'confirming resource picker "pickDocuments" failed' },
      signInExpired: false,
    });

    const expiredStep = makePickerStep({
      startPicker: () => Effect.succeed(validSessionDescriptor),
      confirmPicked: () => Effect.fail(signInExpired),
    });
    const expiredResult = await runResourcePickerConfirm({ step: expiredStep, input: baseConfirmInput([pickedDoc("doc-1")]), tokenSecrets: TOKEN_SECRETS });
    expect(expiredResult.ok).toBe(false);
    if (!expiredResult.ok) {
      expect(expiredResult.signInExpired).toBe(true);
    }
  });
});
