import { describe, expect, test } from "bun:test";
import { Array as Arr, Option } from "effect";
import { conforms } from "./answers";
import {
  assertValidSetupStepMethods,
  buildFlatSetupSteps,
  flatSetupStepDescriptor,
  setupStepAppliesToMethod,
  setupStepDescriptor,
  type SetupStepDescriptor,
} from "./setup-flow";

describe("setupStepAppliesToMethod and assertValidSetupStepMethods", () => {
  test("applies to all methods when methods is omitted, and only matching methods when specified", () => {
    const globalStep: SetupStepDescriptor = { _tag: "OrganizationPasskey", step: "passkey", rpId: "www.npmjs.com" };
    const scopedStep: SetupStepDescriptor = {
      _tag: "OrganizationSshKey",
      step: "sshKey",
      host: "github.com",
      canAutomate: true,
      methods: ["personal-account"],
    };
    const pickerStep: SetupStepDescriptor = {
      _tag: "ResourcePicker",
      step: "pickDocuments",
      resourceType: "document",
      label: "Choose Google Docs",
      instructions: "Pick the Google Docs this connection may reach.",
      authorization: "connected-user-only",
      methods: ["google-oauth"],
    };

    expect(setupStepAppliesToMethod(globalStep, Option.none())).toBe(true);
    expect(setupStepAppliesToMethod(globalStep, Option.some("personal-account"))).toBe(true);
    expect(setupStepAppliesToMethod(globalStep, Option.some("jive-app"))).toBe(true);

    expect(setupStepAppliesToMethod(scopedStep, Option.some("personal-account"))).toBe(true);
    expect(setupStepAppliesToMethod(scopedStep, Option.some("jive-app"))).toBe(false);
    expect(setupStepAppliesToMethod(scopedStep, Option.none())).toBe(false);

    expect(setupStepAppliesToMethod(pickerStep, Option.some("google-oauth"))).toBe(true);
    expect(setupStepAppliesToMethod(pickerStep, Option.some("service-account"))).toBe(false);
    expect(setupStepAppliesToMethod(pickerStep, Option.none())).toBe(false);

    expect(conforms(setupStepDescriptor, globalStep)).toBe(true);
    expect(conforms(setupStepDescriptor, scopedStep)).toBe(true);
    expect(conforms(setupStepDescriptor, pickerStep)).toBe(true);
  });

  test("rejects empty, invalid-slug, and duplicate setup step methods", () => {
    expect(() => assertValidSetupStepMethods("sshKey", ["personal-account", "jive-app"])).not.toThrow();
    expect(() => assertValidSetupStepMethods("sshKey", [])).toThrow("non-empty array");
    expect(() => assertValidSetupStepMethods("sshKey", ["Personal_Account"])).toThrow('invalid connection option id "Personal_Account"');
    expect(() => assertValidSetupStepMethods("sshKey", ["personal-account", "personal-account"])).toThrow('duplicate connection option id "personal-account"');
  });
});

describe("buildFlatSetupSteps", () => {
  test("builds npm browser-link-only device-code flow with flattened passkey steps", () => {
    const steps = buildFlatSetupSteps({
      connectorName: "npm",
      option: {
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        maybeSignInHost: Option.some("npmjs.com"),
        maybeDeviceCodeHasUserCode: Option.some(false),
      },
      hasPermissions: true,
      setupSteps: [{ _tag: "OrganizationPasskey", step: "passkey", rpId: "www.npmjs.com" }],
    });

    expect(steps).toEqual([
      { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
      { id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" },
      { id: "sign-in-approve", kind: "sign-in-approve", title: "Sign in at npmjs.com", doneTitle: "Signed in at npmjs.com" },
      {
        id: "passkey:provider",
        kind: "passkey-provider",
        title: "Enable Jive as passkey provider",
        doneTitle: "Jive passkey provider enabled",
        setupStep: "passkey",
        rpId: "www.npmjs.com",
      },
      {
        id: "passkey:register",
        kind: "passkey-register",
        title: "Add passkey in npm 2FA settings",
        doneTitle: "Passkey added in npm 2FA settings",
        setupStep: "passkey",
        rpId: "www.npmjs.com",
      },
      {
        id: "passkey:verify",
        kind: "passkey-verify",
        title: "Verify passkey",
        doneTitle: "Passkey verified",
        description: "Confirm the passkey is registered on npm.",
        setupStep: "passkey",
        rpId: "www.npmjs.com",
      },
    ]);
    for (const step of steps) {
      expect(conforms(flatSetupStepDescriptor, step)).toBe(true);
    }
  });

  test("builds GitHub personal device-code flow with user code and automated SSH key step", () => {
    const steps = buildFlatSetupSteps({
      connectorName: "GitHub",
      option: {
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        maybeSignInHost: Option.some("github.com"),
        maybeDeviceCodeHasUserCode: Option.none(),
      },
      hasPermissions: true,
      setupSteps: [{ _tag: "OrganizationSshKey", step: "sshKey", host: "github.com", canAutomate: true, methods: ["personal-account"] }],
    });

    expect(steps).toEqual([
      { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
      { id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" },
      { id: "sign-in-code", kind: "sign-in-code", title: "Copy sign-in code", doneTitle: "Copied sign-in code" },
      { id: "sign-in-approve", kind: "sign-in-approve", title: "Approve at github.com", doneTitle: "Signed in at github.com" },
      {
        id: "sshKey",
        kind: "ssh-key",
        title: "Set up SSH keys (1-click)",
        doneTitle: "SSH keys configured",
        setupStep: "sshKey",
        canAutomate: true,
      },
    ]);
  });

  test("builds GitHub App flow with inputs and oauth-pkce and no SSH key step", () => {
    const steps = buildFlatSetupSteps({
      connectorName: "GitHub",
      option: {
        inputs: [{ name: "organization", input: { _tag: "FreeText" } }],
        steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
        maybeSignInHost: Option.some("github.com"),
        maybeDeviceCodeHasUserCode: Option.none(),
      },
      hasPermissions: true,
      setupSteps: [],
    });

    expect(steps).toEqual([
      { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
      { id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" },
      { id: "inputs", kind: "inputs", title: "Enter connection details", doneTitle: "Connection details" },
      { id: "sign-in-approve", kind: "sign-in-approve", title: "Sign in at github.com", doneTitle: "Signed in at github.com" },
    ]);
  });

  test("builds Cloudflare / API-token flow with inputs and done step", () => {
    const steps = buildFlatSetupSteps({
      connectorName: "Cloudflare",
      option: {
        inputs: [{ name: "apiToken", input: { _tag: "FreeText" } }],
        steps: [{ kind: "done" }],
        maybeSignInHost: Option.none(),
        maybeDeviceCodeHasUserCode: Option.none(),
      },
      hasPermissions: true,
      setupSteps: [],
    });

    expect(steps).toEqual([
      { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
      { id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" },
      { id: "inputs", kind: "inputs", title: "Connect Cloudflare", doneTitle: "Connection details" },
    ]);
  });

  test("builds direct connect flow when done has no inputs and no permissions", () => {
    const steps = buildFlatSetupSteps({
      connectorName: "Workpool",
      option: {
        inputs: [],
        steps: [{ kind: "done" }],
        maybeSignInHost: Option.none(),
        maybeDeviceCodeHasUserCode: Option.none(),
      },
      hasPermissions: false,
      setupSteps: [],
    });

    expect(steps).toEqual([
      { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
      { id: "sign-in-direct", kind: "sign-in-direct", title: "Connect Workpool", doneTitle: "Connected Workpool" },
    ]);
  });

  test("falls back to connectorName when signInHost is absent and uses manual SSH title when canAutomate is absent", () => {
    const deviceSteps = buildFlatSetupSteps({
      connectorName: "Example",
      option: {
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        maybeSignInHost: Option.none(),
        maybeDeviceCodeHasUserCode: Option.some(true),
      },
      hasPermissions: false,
      setupSteps: [{ _tag: "OrganizationSshKey", step: "sshKey" }],
    });

    expect(deviceSteps).toEqual([
      { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
      { id: "sign-in-code", kind: "sign-in-code", title: "Copy sign-in code", doneTitle: "Copied sign-in code" },
      { id: "sign-in-approve", kind: "sign-in-approve", title: "Approve in Example", doneTitle: "Signed in to Example" },
      { id: "sshKey", kind: "ssh-key", title: "Add SSH keys", doneTitle: "SSH keys configured", setupStep: "sshKey" },
    ]);
    expect("canAutomate" in Option.getOrThrow(Arr.get(deviceSteps, 3))).toBe(false);

    const oauthSteps = buildFlatSetupSteps({
      connectorName: "Example",
      option: {
        inputs: [],
        steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
        maybeSignInHost: Option.some("   "),
        maybeDeviceCodeHasUserCode: Option.none(),
      },
      hasPermissions: false,
      setupSteps: [],
    });

    expect(oauthSteps).toEqual([
      { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
      { id: "sign-in-approve", kind: "sign-in-approve", title: "Sign in to Example", doneTitle: "Signed in to Example" },
    ]);
  });

  test("builds Google Drive OAuth flow with flattened resource-picker step", () => {
    const steps = buildFlatSetupSteps({
      connectorName: "Google Drive",
      option: {
        inputs: [],
        steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
        maybeSignInHost: Option.some("accounts.google.com"),
        maybeDeviceCodeHasUserCode: Option.none(),
      },
      hasPermissions: true,
      setupSteps: [
        {
          _tag: "ResourcePicker",
          step: "pickDocuments",
          resourceType: "document",
          label: "Choose Google Docs",
          instructions: "  Select the Google Docs this connection may reach.  ",
          authorization: "connected-user-only",
          methods: ["google-oauth"],
        },
      ],
    });

    expect(steps).toEqual([
      { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
      { id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" },
      { id: "sign-in-approve", kind: "sign-in-approve", title: "Sign in at accounts.google.com", doneTitle: "Signed in at accounts.google.com" },
      {
        id: "pickDocuments",
        kind: "resource-picker",
        title: "Choose Google Docs",
        doneTitle: "Google Docs selected",
        description: "Select the Google Docs this connection may reach.",
        setupStep: "pickDocuments",
        resourceType: "document",
        authorization: "connected-user-only",
      },
    ]);
    for (const step of steps) {
      expect(conforms(flatSetupStepDescriptor, step)).toBe(true);
    }
  });
});
