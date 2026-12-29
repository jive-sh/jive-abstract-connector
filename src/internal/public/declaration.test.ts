import { describe, expect, test } from "bun:test";
import { Option, Schema } from "effect";
import {
  connectionOptionsOf,
  ConnectorSignInResultSchema,
  DEFAULT_CONNECTION_OPTION_ID,
  isValidConnectionOptionId,
  validateConnectionOptions,
  type ConnectorConnectionOption,
  type ConnectorSignInResult,
} from "./declaration";

const Reply = Schema.fromJsonString(ConnectorSignInResultSchema);
const step = { kind: "device-code" as const, verificationUrl: "https://example.test/device", userCode: "ABCD-1234", expiresAt: 5, pollAfterMs: 1000 };

const replies: ReadonlyArray<{ readonly name: string; readonly reply: ConnectorSignInResult; readonly json: string }> = [
  {
    name: "a code to enter on a page",
    reply: { status: "waiting", requestId: "r", step: { ...step, maybeVerificationUrlComplete: Option.none() } },
    json: '{"status":"waiting","requestId":"r","step":{"kind":"device-code","verificationUrl":"https://example.test/device","userCode":"ABCD-1234","expiresAt":5,"pollAfterMs":1000}}',
  },
  {
    name: "a page with the code in it",
    reply: { status: "waiting", requestId: "r", step: { ...step, maybeVerificationUrlComplete: Option.some("https://example.test/device?code=1") } },
    json: '{"status":"waiting","requestId":"r","step":{"kind":"device-code","verificationUrl":"https://example.test/device","verificationUrlComplete":"https://example.test/device?code=1","userCode":"ABCD-1234","expiresAt":5,"pollAfterMs":1000}}',
  },
  {
    name: "a redirect",
    reply: {
      status: "waiting",
      requestId: "r",
      step: { kind: "oauth-pkce", authorizationUrl: "https://example.test/authorize", expiresAt: 5, pollAfterMs: 1000 },
    },
    json: '{"status":"waiting","requestId":"r","step":{"kind":"oauth-pkce","authorizationUrl":"https://example.test/authorize","expiresAt":5,"pollAfterMs":1000}}',
  },
  {
    name: "a finished sign-in",
    reply: { status: "completed", step: { kind: "done", connectionId: "c" } },
    json: '{"status":"completed","step":{"kind":"done","connectionId":"c"}}',
  },
  { name: "a refusal", reply: { status: "refused", reason: "no" }, json: '{"status":"refused","reason":"no"}' },
];

test.each(replies)("a sign-in's reply holds $name in the fields an app already reads", ({ reply, json }) => {
  // An app reads fields by name, whatever their order.
  expect(JSON.parse(Schema.encodeSync(Reply)(reply))).toEqual(JSON.parse(json));
  expect(Schema.encodeSync(Reply)(reply)).not.toContain("null");
  expect(Schema.decodeUnknownSync(Reply)(json)).toEqual(reply);
});

describe("multi-option ConnectorSignIn helpers", () => {
  const declaration = { inputs: [], steps: [{ kind: "device-code" as const }, { kind: "done" as const }] } as const;
  const personal: ConnectorConnectionOption = {
    id: "personal-account",
    label: "Personal account",
    description: "Sign in with OAuth device authorization",
    declaration,
  };
  const jiveApp: ConnectorConnectionOption = {
    id: "jive-app",
    label: "Jive GitHub App",
    description: "Install the jive.sh GitHub App",
    declaration: {
      inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
      steps: [{ kind: "device-code" }, { kind: "done" }],
    },
  };

  test("validates lowercase slug option IDs", () => {
    for (const valid of ["default", "personal-account", "jive-app", "oauth2", "a"]) {
      expect(isValidConnectionOptionId(valid)).toBe(true);
    }
    for (const invalid of ["", "Personal", "jive_app", "-leading", "trailing-", "double--hyphen", "has space"]) {
      expect(isValidConnectionOptionId(invalid)).toBe(false);
    }
  });

  test("validateConnectionOptions checks non-empty, unique slugs, and non-empty label/description", () => {
    expect(validateConnectionOptions([personal, jiveApp])).toEqual({ valid: true });
    expect(validateConnectionOptions([])).toEqual({ valid: false, reason: "connection options must include at least one option" });
    expect(validateConnectionOptions([personal, personal])).toEqual({ valid: false, reason: 'duplicate connection option id "personal-account"' });
    expect(validateConnectionOptions([{ ...personal, id: "BadId" }])).toMatchObject({ valid: false, reason: expect.stringContaining('"BadId"') });
    expect(validateConnectionOptions([{ ...personal, label: "  " }])).toEqual({
      valid: false,
      reason: 'connection option "personal-account" must have a non-empty label',
    });
    expect(validateConnectionOptions([{ ...personal, description: "" }])).toEqual({
      valid: false,
      reason: 'connection option "personal-account" must have a non-empty description',
    });
  });

  test("connectionOptionsOf normalizes NotOffered, None, Offered, and Options uniformly", () => {
    expect(connectionOptionsOf({ _tag: "NotOffered" })).toEqual([]);
    expect(connectionOptionsOf({ _tag: "None" })).toEqual([]);
    expect(connectionOptionsOf({ _tag: "Offered", declaration })).toEqual([
      {
        id: DEFAULT_CONNECTION_OPTION_ID,
        label: "Default",
        description: "Connect with the default sign-in method.",
        declaration,
      },
    ]);
    expect(connectionOptionsOf({ _tag: "Options", options: [personal, jiveApp] })).toEqual([personal, jiveApp]);
  });
});
