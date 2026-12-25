import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { conforms } from "./answers";
import type { ConnectorConnectDeclaration, ConnectorIdentity } from "./declaration";
import {
  FORBIDDEN_CLICK_TERMS,
  SAFE_TEMPLATE_VARIABLES,
  ExtensionPageFlowSchema,
  extensionPageFlow,
  extensionPageFlowStep,
  isForbiddenClickLabel,
  isValidRpIdForOrigins,
  renderFlowTemplate,
  validateExtensionPageFlow,
  validateExtensionPageFlows,
  type ExtensionPageFlow,
} from "./extension-page-flow";

/** Realistic npm organization passkey registration flow declared without raw JS. */
const npmOrgPasskeyFlow: ExtensionPageFlow = {
  id: "npm-register-org-passkey",
  title: "Register organization passkey on npm",
  allowedOrigins: ["https://www.npmjs.com"],
  requiresSecurityKey: true,
  mobilePasskeyProviderSupported: true,
  steps: [
    { kind: "open", url: "https://www.npmjs.com/settings/{{account}}/tfa" },
    {
      kind: "guide",
      title: "Confirm your npm account",
      message: "Enter your npm password or tap your personal passkey when npm prompts you.",
      highlight: { label: { match: "contains", text: "Add security key" }, role: "button" },
      waitFor: { kind: "text", matcher: { match: "contains", text: "Two-Factor Authentication" }, headingOnly: true },
    },
    { kind: "click", label: { match: "contains", text: "Add security key" }, role: "button" },
    { kind: "securityKey", ceremony: { kind: "create", rpId: "www.npmjs.com" } },
    {
      kind: "waitFor",
      condition: { kind: "control", label: { match: "contains", text: "Security key name" }, role: "textbox" },
      timeoutMs: 30_000,
    },
    { kind: "fill", label: { match: "contains", text: "Security key name" }, value: "{{passkeyLabel}}" },
    { kind: "click", label: { match: "exact", text: "Save" }, role: "button" },
    {
      kind: "done",
      condition: { kind: "text", matcher: { match: "contains", text: "{{passkeyLabel}}" } },
      signal: "passkey-registered",
    },
  ],
};

/** Realistic npm token form flow exercising `select`, `section`, `urlPath`, and `fill` templates. */
const npmScopedTokenFlow: ExtensionPageFlow = {
  id: "npm-scoped-publish-token",
  title: "Create scoped npm publish token",
  allowedOrigins: ["https://www.npmjs.com"],
  requiresSecurityKey: false,
  mobilePasskeyProviderSupported: false,
  steps: [
    { kind: "open", url: "https://www.npmjs.com/settings/{{account}}/tokens/granular-access-tokens/new" },
    {
      kind: "waitFor",
      condition: { kind: "urlPath", origin: "https://www.npmjs.com", match: "prefix", path: "/settings/" },
    },
    { kind: "fill", label: { match: "contains", text: "Token name" }, value: "{{tokenName}}" },
    {
      kind: "select",
      label: { match: "contains", text: "Permissions" },
      option: { match: "exact", text: "Read and write (publish and stage)" },
      section: { match: "exact", text: "Packages and scopes" },
    },
    {
      kind: "select",
      label: { match: "contains", text: "Permissions" },
      option: { match: "exact", text: "No access" },
      section: { match: "exact", text: "Organizations" },
    },
    { kind: "click", label: { match: "exact", text: "Generate Token" }, role: "button" },
    { kind: "done", signal: "token-generated" },
  ],
};

describe("valid extension page flows", () => {
  test("accepts a realistic npm organization passkey registration flow and conforms to Convex + Effect schemas", () => {
    const validated = validateExtensionPageFlow(npmOrgPasskeyFlow);
    expect(validated).toEqual(Result.succeed(npmOrgPasskeyFlow));
    expect(conforms(extensionPageFlow, npmOrgPasskeyFlow)).toBe(true);
    for (const step of npmOrgPasskeyFlow.steps) {
      expect(conforms(extensionPageFlowStep, step)).toBe(true);
    }
    const decoded = Schema.decodeUnknownSync(ExtensionPageFlowSchema)(npmOrgPasskeyFlow);
    expect(Schema.encodeSync(ExtensionPageFlowSchema)(decoded)).toEqual(npmOrgPasskeyFlow);
  });

  test("accepts a scoped token flow using select, section, urlPath, and safe templates", () => {
    expect(validateExtensionPageFlow(npmScopedTokenFlow)).toEqual(Result.succeed(npmScopedTokenFlow));
    expect(conforms(extensionPageFlow, npmScopedTokenFlow)).toBe(true);
  });

  test("accepts a parent registrable rpId for a subdomain allowedOrigin (WebAuthn boundary)", () => {
    const flow: ExtensionPageFlow = {
      id: "npm-passkey-assertion",
      title: "Approve npm security key",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [
        { kind: "open", url: "https://www.npmjs.com/login" },
        { kind: "securityKey", ceremony: { kind: "get", rpId: "npmjs.com" } },
        { kind: "done" },
      ],
    };
    expect(validateExtensionPageFlow(flow)).toEqual(Result.succeed(flow));
  });

  test("integrates optionally into ConnectorConnectDeclaration without breaking existing declarations", () => {
    const legacyConnect: ConnectorConnectDeclaration = {
      inputs: [],
      steps: [{ kind: "device-code" }, { kind: "done" }],
    };
    const legacyIdentity: ConnectorIdentity = {
      system: "github",
      name: "GitHub",
      connect: legacyConnect,
    };
    const npmIdentity: ConnectorIdentity = {
      system: "npm",
      name: "npm",
      connect: {
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        extensionFlows: [npmOrgPasskeyFlow, npmScopedTokenFlow],
      },
    };
    expect(legacyIdentity.connect?.extensionFlows).toBeUndefined();
    expect(validateExtensionPageFlows(npmIdentity.connect?.extensionFlows)).toEqual(
      Result.succeed([npmOrgPasskeyFlow, npmScopedTokenFlow]),
    );
  });
});

describe("origin and open URL validation", () => {
  test.each([
    { name: "empty allowedOrigins", allowedOrigins: [] },
    { name: "http origin", allowedOrigins: ["http://www.npmjs.com"] },
    { name: "javascript scheme", allowedOrigins: ["javascript:alert(1)"] },
    { name: "data scheme", allowedOrigins: ["data:text/html,hi"] },
    { name: "trailing slash", allowedOrigins: ["https://www.npmjs.com/"] },
    { name: "origin with path", allowedOrigins: ["https://www.npmjs.com/settings"] },
    { name: "origin with credentials", allowedOrigins: ["https://user:pass@www.npmjs.com"] },
    { name: "uppercase origin", allowedOrigins: ["https://WWW.NPMJS.COM"] },
    { name: "redundant default port", allowedOrigins: ["https://www.npmjs.com:443"] },
    { name: "wildcard origin", allowedOrigins: ["https://*.npmjs.com"] },
    { name: "duplicate origins", allowedOrigins: ["https://www.npmjs.com", "https://www.npmjs.com"] },
  ])("rejects invalid allowedOrigins: $name", ({ allowedOrigins }) => {
    const result = validateExtensionPageFlow({
      id: "bad-origin",
      title: "Bad origin",
      allowedOrigins,
      steps: [{ kind: "done" }],
    });
    expect(Result.isFailure(result)).toBe(true);
  });

  test.each([
    { name: "http URL", url: "http://www.npmjs.com/settings" },
    { name: "javascript URL", url: "javascript:alert(1)" },
    { name: "data URL", url: "data:text/html,<script>alert(1)</script>" },
    { name: "origin outside allowedOrigins", url: "https://evil.example.com/settings" },
    { name: "username and password in URL", url: "https://user:pass@www.npmjs.com/settings" },
    { name: "username only in URL", url: "https://user@www.npmjs.com/settings" },
    { name: "template variable in host", url: "https://{{organization}}.npmjs.com/settings" },
    { name: "disallowed template variable in path", url: "https://www.npmjs.com/settings/{{secret}}" },
    { name: "path traversal with ..", url: "https://www.npmjs.com/settings/../admin" },
    { name: "encoded path traversal", url: "https://www.npmjs.com/settings/%2e%2e/admin" },
    { name: "backslash smuggling", url: "https://www.npmjs.com\\@evil.com/settings" },
    { name: "whitespace in URL", url: "https://www.npmjs.com/settings /tfa" },
  ])("rejects unsafe open URL: $name", ({ url }) => {
    const result = validateExtensionPageFlow({
      id: "bad-open",
      title: "Bad open",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [{ kind: "open", url }, { kind: "done" }],
    });
    expect(Result.isFailure(result)).toBe(true);
  });
});

describe("forbidden destructive click validation", () => {
  test.each(FORBIDDEN_CLICK_TERMS.map((term) => ({ term })))("rejects click label containing forbidden term '$term'", ({ term }) => {
    expect(isForbiddenClickLabel(`Please ${term} security key`)).toBe(true);
    const result = validateExtensionPageFlow({
      id: "destructive-click",
      title: "Destructive click",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [
        { kind: "click", label: { match: "contains", text: `Confirm ${term.toUpperCase()} now` } },
        { kind: "done" },
      ],
    });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toContain("forbidden destructive action");
    }
  });

  test.each([
    { name: "hyphenated turn-off", text: "Turn-off 2FA" },
    { name: "extra spaces in turn off", text: "Turn   off 2FA" },
    { name: "hyphenated sign-out", text: "Sign-out" },
    { name: "single-word signout", text: "Signout" },
    { name: "underscored log_out", text: "Log_out" },
    { name: "single-word logout", text: "Logout" },
    { name: "template-split remove smuggling", text: "rem{{organization}}ove" },
    { name: "template-split turn off smuggling", text: "turn {{organization}} off" },
    { name: "zero-width remove smuggling", text: "re\u200bmove" },
  ])("rejects obfuscated forbidden click label: $name", ({ text }) => {
    const result = validateExtensionPageFlow({
      id: "obfuscated-click",
      title: "Obfuscated click",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [{ kind: "click", label: { match: "contains", text } }, { kind: "done" }],
    });
    expect(Result.isFailure(result)).toBe(true);
  });

  test.each([
    "Add security key",
    "Generate Token",
    "Save",
    "Continue",
    "Register passkey",
    "Preset configuration",
    "Package catalog",
  ])("allows non-destructive click label '%s'", (text) => {
    expect(isForbiddenClickLabel(text)).toBe(false);
    const result = validateExtensionPageFlow({
      id: "safe-click",
      title: "Safe click",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [{ kind: "click", label: { match: "exact", text } }, { kind: "done" }],
    });
    expect(Result.isSuccess(result)).toBe(true);
  });
});

describe("fill template variable safety", () => {
  test.each(SAFE_TEMPLATE_VARIABLES.map((name) => ({ name })))("allows safe template variable {{$name}}", ({ name }) => {
    const result = validateExtensionPageFlow({
      id: "safe-fill",
      title: "Safe fill",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [
        { kind: "fill", label: { match: "contains", text: "Label" }, value: `Jive - {{${name}}}` },
        { kind: "done" },
      ],
    });
    expect(Result.isSuccess(result)).toBe(true);
  });

  test.each([
    { name: "password variable", value: "{{password}}" },
    { name: "token variable", value: "{{token}}" },
    { name: "secret variable", value: "{{secret}}" },
    { name: "NPM_TOKEN variable", value: "{{NPM_TOKEN}}" },
    { name: "unclosed template brace", value: "Jive - {{organization" },
    { name: "stray closing brace", value: "Jive - organization}}" },
    { name: "empty value", value: "" },
  ])("rejects unsafe fill value: $name", ({ value }) => {
    const result = validateExtensionPageFlow({
      id: "unsafe-fill",
      title: "Unsafe fill",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [
        { kind: "fill", label: { match: "contains", text: "Name" }, value },
        { kind: "done" },
      ],
    });
    expect(Result.isFailure(result)).toBe(true);
  });

  test("renderFlowTemplate substitutes allow-listed variables and fails closed on missing or disallowed ones", () => {
    expect(renderFlowTemplate("Jive - {{organization}} ({{passkeyLabel}})", {
      organization: "acme",
      passkeyLabel: "org-key",
    })).toEqual(Result.succeed("Jive - acme (org-key)"));
    expect(Result.isFailure(renderFlowTemplate("Jive - {{organization}}", {}))).toBe(true);
    expect(Result.isFailure(renderFlowTemplate("{{secret}}", {}))).toBe(true);
    expect(Result.isFailure(renderFlowTemplate("{{organization", { organization: "acme" }))).toBe(true);
  });
});

describe("securityKey rpId boundary checks", () => {
  test("accepts exact host and parent registrable domain, rejects out-of-boundary rpIds", () => {
    expect(isValidRpIdForOrigins("www.npmjs.com", ["https://www.npmjs.com"])).toBe(true);
    expect(isValidRpIdForOrigins("npmjs.com", ["https://www.npmjs.com"])).toBe(true);
    expect(isValidRpIdForOrigins("github.com", ["https://www.npmjs.com"])).toBe(false);
    expect(isValidRpIdForOrigins("fake-npmjs.com", ["https://www.npmjs.com"])).toBe(false);
    expect(isValidRpIdForOrigins("sub.www.npmjs.com", ["https://www.npmjs.com"])).toBe(false);
    expect(isValidRpIdForOrigins("com", ["https://www.npmjs.com"])).toBe(false);
    expect(isValidRpIdForOrigins("NPMJS.COM", ["https://www.npmjs.com"])).toBe(false);
    expect(isValidRpIdForOrigins("https://www.npmjs.com", ["https://www.npmjs.com"])).toBe(false);
    expect(isValidRpIdForOrigins("127.0.0.1", ["https://127.0.0.1"])).toBe(false);
  });

  test.each([
    { name: "unrelated domain", rpId: "github.com" },
    { name: "suffix spoof", rpId: "evil-npmjs.com" },
    { name: "child subdomain of origin", rpId: "api.www.npmjs.com" },
    { name: "single-label TLD", rpId: "com" },
    { name: "uppercase rpId", rpId: "WWW.NPMJS.COM" },
    { name: "rpId with scheme", rpId: "https://www.npmjs.com" },
    { name: "rpId with port", rpId: "www.npmjs.com:443" },
  ])("rejects mismatched securityKey rpId: $name", ({ rpId }) => {
    const result = validateExtensionPageFlow({
      id: "bad-rpid",
      title: "Bad rpId",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [
        { kind: "securityKey", ceremony: { kind: "create", rpId } },
        { kind: "done" },
      ],
    });
    expect(Result.isFailure(result)).toBe(true);
  });

  test("rejects requiresSecurityKey: false when flow contains a securityKey step", () => {
    const result = validateExtensionPageFlow({
      id: "contradictory-security-key",
      title: "Contradictory metadata",
      allowedOrigins: ["https://www.npmjs.com"],
      requiresSecurityKey: false,
      steps: [
        { kind: "securityKey", ceremony: { kind: "create", rpId: "www.npmjs.com" } },
        { kind: "done" },
      ],
    });
    expect(Result.isFailure(result)).toBe(true);
  });
});

describe("structural and fail-closed checks", () => {
  test("rejects empty steps", () => {
    const result = validateExtensionPageFlow({
      id: "empty-steps",
      title: "Empty",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [],
    });
    expect(Result.isFailure(result)).toBe(true);
  });

  test("rejects flows that do not end with done or place done before the end", () => {
    expect(Result.isFailure(validateExtensionPageFlow({
      id: "missing-done",
      title: "Missing done",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [{ kind: "open", url: "https://www.npmjs.com/settings" }],
    }))).toBe(true);

    expect(Result.isFailure(validateExtensionPageFlow({
      id: "early-done",
      title: "Early done",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [
        { kind: "done" },
        { kind: "open", url: "https://www.npmjs.com/settings" },
        { kind: "done" },
      ],
    }))).toBe(true);
  });

  test("rejects unknown excess properties (e.g. raw script/eval smuggling)", () => {
    const result = validateExtensionPageFlow({
      id: "smuggled-js",
      title: "Smuggled JS",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [
        { kind: "open", url: "https://www.npmjs.com/settings", script: "alert(1)" },
        { kind: "done" },
      ],
    });
    expect(Result.isFailure(result)).toBe(true);
  });

  test("rejects waitFor urlPath with origin outside allowedOrigins or bad timeoutMs", () => {
    expect(Result.isFailure(validateExtensionPageFlow({
      id: "bad-wait-origin",
      title: "Bad wait origin",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [
        { kind: "waitFor", condition: { kind: "urlPath", origin: "https://evil.com", match: "prefix", path: "/" } },
        { kind: "done" },
      ],
    }))).toBe(true);

    expect(Result.isFailure(validateExtensionPageFlow({
      id: "bad-timeout",
      title: "Bad timeout",
      allowedOrigins: ["https://www.npmjs.com"],
      steps: [
        { kind: "waitFor", condition: { kind: "text", matcher: { match: "contains", text: "Ready" } }, timeoutMs: 100 },
        { kind: "done" },
      ],
    }))).toBe(true);
  });

  test("validateExtensionPageFlows rejects duplicate flow IDs", () => {
    const result = validateExtensionPageFlows([
      npmOrgPasskeyFlow,
      { ...npmScopedTokenFlow, id: npmOrgPasskeyFlow.id },
    ]);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toContain("duplicate extension page flow id");
    }
  });
});
